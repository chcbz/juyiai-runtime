"""Host-only, systemd socket-activated video handoff. No HTTP listener on the network."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import signal
import stat
import struct
import subprocess
import sys
import time
import threading
from concurrent.futures import ThreadPoolExecutor
import shutil
from http.server import BaseHTTPRequestHandler


def require(ok):
    if not ok:
        raise ValueError('unconfirmed video operation')


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sha(value):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value)


def now():
    return time.time_ns() // 1000000


def store(path, obj):
    # Exclusive append-only receipts. A crash or partial file never grants a retry.
    with path.open('xb') as stream:
        stream.write(encode(obj))
        stream.flush()
        os.fsync(stream.fileno())
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private(path, directory=False):
    require(path.is_absolute() and path.resolve(strict=True) == path)
    info = path.stat()
    require(info.st_uid == os.geteuid() and not info.st_mode & 0o077)
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
    return path


def driver(config, name, payload):
    # Only fixed, operator-provisioned executables. No commands, flags or paths from the brief.
    path = Path(config[name])
    require(path.is_absolute() and path.resolve(strict=True) == path and path.is_file())
    require(path.stat().st_uid == 0 and not path.stat().st_mode & 0o022)
    timeout = min(125 if payload['verb']=='lookup' else 880, (payload['deadline'] - now()) / 1000)
    require(timeout > 0)
    command = [str(path)]
    if path == Path(__file__).resolve().with_name('preparation'):
        # The isolated service venv contains PyAV, unlike the system interpreter.
        command = [sys.executable, '-I', str(path), sys.argv[1]]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE if name=='publisher' else subprocess.DEVNULL, start_new_session=True, cwd='/',
                          env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}) as child:
        try:
            output, errors = child.communicate(encode(payload), timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGTERM)
            raise
        if child.returncode and name == 'publisher':
            reason = re.search(rb'^publisher (timeout|error) line=[0-9]{1,6}$', errors, re.M)
            detail = reason[0].decode() if reason else 'driver exit '+str(child.returncode)
            print(payload['operation'][:12], payload['verb'], detail, file=sys.stderr, flush=True)
        require(child.returncode == 0 and len(output) <= 65536)
        return json.loads(output)


def produce(config, request, invoke):
    request = {**request, 'deadline':min(request['deadline'],now()+870000)}
    plan = invoke(config, 'prepare', request)
    if plan.get('status') == 'REJECTED':
        return plan
    op = request['operation']
    require(plan['operation'] == op and plan['sourceSha'] == request['sourceSha'])
    require(plan['rightsCleared'] is True and plan['aiDeclared'] is True)
    require(sha(plan['metadataSha']) and sha(plan['sourcesSha']))
    folder = private(Path(config['exports']), True)/op
    args = dict(plan=plan, input=str(Path(config['inputs'])/op), output=str(folder),
                font=config['font'], ffmpeg=config['ffmpeg'])
    subprocess.run([config['node'], str(Path(__file__).resolve().with_name('render.mjs'))],
                   input=encode(args), cwd='/', check=True, timeout=min(800, (request['deadline']-now())/1000),
                   env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','NODE_PATH':config['modules']},
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    files = {}
    for name in ('video.mp4','cover.jpg','cover-4x3.jpg','subtitles.srt','timeline.json','media.json'):
        with (folder/name).open('rb') as stream:
            files[name] = hashlib.file_digest(stream, 'sha256').hexdigest()
    proof = {k:plan[k] for k in ('operation','sourceSha','metadataSha','sourcesSha','rightsCleared','aiDeclared')}
    proof['files'] = files
    decision = invoke(config, 'review', {'verb':'review', 'deadline':request['deadline'], 'proof':proof})
    require(decision['proofSha'] == digest(encode(proof)))
    if decision['reviewed'] is not True:
        return {'status':'REJECTED'}
    return {**proof, 'reviewed':True}


def handle(config, verb, data, inspect, invoke=driver):
    fields = {'operation', 'sourceSha', 'publicationSha', 'mid', 'deadline'}
    require(verb in ('render', 'submit', 'lookup'))
    require(verb != 'submit' or config.get('allowPublicSubmission') is True)
    require(set(data) == fields | ({'content'} if verb == 'render' else {'materialSha'}))
    require(all(sha(data[k]) for k in ('operation', 'sourceSha', 'publicationSha')))
    require(data['mid'] == config['mid'] and data['publicationSha'] == config['publicationSha'])
    require(type(data['deadline']) is int and now() < data['deadline'] <= config['until'])
    root = private(Path(config['state']), True)
    job = root / data['operation']
    binding = {k: data[k] for k in fields}
    reply = {k: data[k] for k in ('operation', 'sourceSha', 'mid')}
    if verb == 'render':
        require(digest(data['content'].encode()) == data['sourceSha'])
        job.mkdir(mode=0o700)
        store(job/'intent.json', binding)
        proof = produce(config, {'verb':'render', 'operation':data['operation'],
                       'sourceSha':data['sourceSha'], 'deadline':data['deadline'], 'content':data['content']}, invoke)
        if proof.get('status') == 'REJECTED':
            return {**reply, 'status':'REJECTED'}
        require(proof['operation'] == data['operation'] and proof['sourceSha'] == data['sourceSha'])
        require(proof['rightsCleared'] is True and proof['aiDeclared'] is True and proof['reviewed'] is True)
        require(sha(proof['metadataSha']) and sha(proof['sourcesSha']))
        store(job/'proof.json', proof)
    else:
        private(job, True)
        require(json.loads((job/'intent.json').read_bytes()) == binding)
        proof = json.loads((job/'proof.json').read_bytes())
    material = digest(encode([binding, proof]))
    reply['materialSha'] = material
    if verb != 'render':
        require(data['materialSha'] == material)
    if verb != 'lookup':
        # Fixed, immutable producer export (do not execute a script from the export).
        folder = Path(config['exports']) / data['operation']
        require(folder.is_absolute() and folder.resolve(strict=True) == folder)
        require(inspect(folder, data['mid'], proof['files'])['status'] == 'LOCAL_MEDIA_ONLY')
        require(type(data['deadline']) is int and now() < data['deadline'])
    if verb == 'render':
        return {**reply, 'status':'READY', 'preflight':True, 'rightsCleared':True, 'aiDeclared':True}
    intent = {**binding, 'materialSha':material}
    marker = job/'submit.json'
    if verb == 'submit':
        if invoke is driver:
            require(load_config() == config)
            if 'editorial' in config:
                from editorial import check_sources
                check_sources(config,proof,Path(config['inputs'])/data['operation'])
        store(marker, intent)
    elif not marker.exists():
        return {**reply, 'status':'UNKNOWN'}
    require(json.loads(marker.read_bytes()) == intent)
    click = job/'click.json'
    if verb == 'lookup' and not click.exists() and (job/'preclick-failed.json').exists():
        require(json.loads((job/'preclick-failed.json').read_bytes()) == intent)
        return {**reply, 'status':'REJECTED'}
    try:
        receipt = invoke(config, 'publisher', {**intent, 'verb':verb, 'proof':proof})
    except Exception:
        # The publisher fsyncs click.json before any final click. Never re-enter submit.
        if verb == 'submit' and not click.exists():
            store(job/'preclick-failed.json', intent)
        raise
    require(all(receipt[k] == v for k, v in intent.items()))
    if verb == 'submit':
        store(job/'receipt.json', {key:receipt.get(key) for key in ('aid','bvid')})
        return {**reply, 'status':'CHECK'}
    status = receipt['status']
    if status != 'PUBLIC':
        return {**reply, 'status':'REJECTED' if status == 'REJECTED' else 'CHECK'}
    require(receipt['bound'] is True and receipt['playable'] is True)
    if (job/'receipt.json').exists():
        original = json.loads((job/'receipt.json').read_bytes())
        for key in ('aid', 'bvid'):
            if original.get(key):
                require(original[key] == receipt[key])
    return {**reply, **{k:receipt[k] for k in ('status','bound','playable','aid','bvid','title')}}


def load_config():
    path = Path(sys.argv[1])
    require(path.is_absolute() and path.resolve(strict=True) == path and path.is_file())
    require(all(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 for p in [path, *path.parents]))
    raw = path.read_bytes()
    config = json.loads(raw)
    if 'program' in config.get('editorial', {}):
        config['_configSha'] = digest(raw)
    return config


# The listener serializes admission, not rendering. A single background producer
# shares the legacy host lock; status reads never wait for the producer.
_active = set()


def render_job(config, verb, data, inspect):
    require(config.get('allowDirectRender') is True and config.get('allowPublicSubmission', False) is False)
    require(verb in ('submit','lookup','output') and data['operation'] == 'media.render')
    require(set(data) == {'providerRequestId','operation','destinationSha256'} | ({'text'} if verb == 'submit' else set()))
    key = data['providerRequestId']
    require(sha(key) and sha(data['destinationSha256']) and data['destinationSha256'] == config['publicationSha'])
    require(now() < config['until'])
    root = private(Path(config['state']), True)
    intent = root/('render-'+key+'.json')
    done = root/('render-'+key+'.result')
    binding = digest(encode(config))
    reply = {'providerRequestId':key}
    if verb == 'submit':
        text = data['text']
        require(isinstance(text,str) and text.strip())
        source = digest(text.encode())
        if not intent.exists():
            lock = (root/'lock').open('ab')
            try:
                require(not (root/key).exists() and not done.exists())
                store(intent, {'binding':binding,'source':source})
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    # No queue, no ambiguous submit: persist the refusal before replying.
                    declined = {**reply,'status':'FAILED'}
                    store(done,declined)
                    lock.close()
                    return declined
                args = dict(operation=key, sourceSha=source, mid=config['mid'], publicationSha=config['publicationSha'],
                            deadline=min(config['until'],now()+900000), content=text)
                def run():
                    result = {**reply, 'status':'FAILED'}
                    try:
                        require(load_config() == config)
                        made = handle(config,'render',args,inspect)
                        if made['status'] == 'READY':
                            proof = json.loads(private(root/key/'proof.json').read_bytes())
                            movie = Path(config['exports'])/key/'video.mp4'
                            require(load_config() == config and now() < args['deadline'])
                            result = {**reply,'status':'SUCCEEDED','sha256':proof['files']['video.mp4'],
                                      'byteLength':str(movie.stat().st_size),'mime':'application/octet-stream'}
                    except Exception as error:
                        print('render job', type(error).__name__, file=sys.stderr, flush=True)
                    finally:
                        try:
                            store(done,result)
                        finally:
                            _active.discard(key)
                            lock.close()
                _active.add(key)
                threading.Thread(target=run, daemon=True).start()
            except BaseException:
                _active.discard(key)
                lock.close()
                raise
            return {**reply,'status':'PENDING','resumeAfterSeconds':15}
    saved = json.loads(private(intent).read_bytes())
    require(saved['binding'] == binding and (verb != 'submit' or saved['source'] == source))
    if key in _active:
        require(verb != 'output')
        return {**reply,'status':'PENDING','resumeAfterSeconds':15}
    # Interrupted local-only computation is not replayed, even after restart.
    if not done.exists():
        require(verb != 'output')
        return {**reply,'status':'FAILED'}
    result = json.loads(private(done).read_bytes())
    require(result['providerRequestId'] == key)
    if verb != 'output':
        return result
    require(result['status'] == 'SUCCEEDED')
    path = Path(config['exports'])/key/'video.mp4'
    require(path.resolve(strict=True) == path and path.is_file() and str(path.stat().st_size) == result['byteLength'])
    return path


# One serialized private producer/browser. The socket listener only persists
# admission and reads receipts. Queue loss never grants another write attempt.
_owner_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix='owner-job')
_owner_active = {}


def owner_job(config, verb, data, inspect, invoke=driver):
    require(config.get('allowOwnerJobs') is True and not config.get('allowDirectRender'))
    require(verb in ('submit','lookup') and set(data)=={'providerRequestId','operation','destinationSha256','input'})
    step, args, key = data['operation'],data['input'],data['providerRequestId']
    require(step in ('owner.render','owner.publish'))
    render = step=='owner.render'
    fields = {'operation','sourceSha','publicationSha','mid','deadline'}
    require(set(args)==fields | (({'content'} if verb=='submit' else set()) if render else {'materialSha'}))
    op = args['operation']
    require(sha(op) and sha(args['sourceSha']) and sha(args['publicationSha']))
    require(key==digest((step+':'+op).encode()) and args['mid']==config['mid'])
    require(args['publicationSha']==data['destinationSha256']==config['publicationSha'])
    require(type(args['deadline']) is int and now()<args['deadline']<=config['until'])
    if not render:
        require(sha(args['materialSha']))
    elif verb=='submit':
        require(digest(args['content'].encode())==args['sourceSha'])
    root=private(Path(config['state']),True)
    intent=root/(key+'.intent')
    done=root/(key+'.done')
    binding={'config':digest(encode(config)), 'input':{k:v for k,v in args.items() if k!='content'}}
    reply={'providerRequestId':key}
    pending={**reply,'status':'PENDING','resumeAfterSeconds':15 if render else 60}
    # Bound transient state to the single worker and its waiting requests.
    for old,future in list(_owner_active.items()):
        if future.done():
            del _owner_active[old]
    if intent.exists():
        require(json.loads(private(intent).read_bytes())==binding)
        # Repeated submissions are reads. An unfinished publication is reconciled
        # only via the original publisher's submit/click evidence, never by retry.
        verb='lookup'
    elif verb=='submit':
        require(not done.exists())
        if render:
            require(not (root/op).exists())
        else:
            require(config.get('allowPublicSubmission') is True)
            render_key=digest(('owner.render:'+op).encode())
            original=json.loads(private(root/(render_key+'.intent')).read_bytes())
            require(original=={'config':binding['config'],'input':{k:args[k] for k in fields}})
            made=json.loads(private(root/(render_key+'.done')).read_bytes())
            require(made['providerRequestId']==render_key and made['status']=='SUCCEEDED'
                    and made['result']['status']=='READY' and made['result']['materialSha']==args['materialSha'])
        require(len(_owner_active)<16)
        store(intent,binding)
    else:
        # An older sealed job can only be reconciled, never resubmitted.
        require(not render and (root/op/'submit.json').is_file())
    active=_owner_active.get(key)
    if active is not None and not active.done():
        return pending
    if done.exists():
        result=json.loads(private(done).read_bytes())
        require(result['providerRequestId']==key)
        return result
    if render and verb=='lookup':
        return {**reply,'status':'FAILED'}
    require(len(_owner_active)<16)
    action='render' if render else verb
    def run():
        try:
            with (root/'lock').open('ab') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
                require(load_config()==config)
                result=handle(config,action,args,inspect,invoke)
                if result['status'] in ('READY','PUBLIC','REJECTED'):
                    store(done,{**reply,'status':'SUCCEEDED','result':result})
        except Exception as error:
            # Render has no external write. A publish timeout is NEVER a rejection.
            print('owner job',type(error).__name__,file=sys.stderr,flush=True)
            if render and not done.exists():
                store(done,{**reply,'status':'FAILED'})
    _owner_active[key]=_owner_worker.submit(run)
    return pending


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        streaming = False
        try:
            size = int(self.headers['Content-Length'])
            require(0 < size <= 400000)
            data = json.loads(self.rfile.read(size))
            config = load_config()
            if self.path.startswith('/v1/jobs/'):
                handler = owner_job if data.get('operation') in ('owner.render','owner.publish') else render_job
                result = handler(config,self.path[9:],data,inspect)
                if isinstance(result, Path):
                    with result.open('rb') as stream:
                        streaming = True
                        self.send_response(200)
                        self.send_header('Content-Type','application/octet-stream')
                        self.send_header('Content-Length',str(os.fstat(stream.fileno()).st_size))
                        self.end_headers()
                        shutil.copyfileobj(stream,self.wfile)
                    return
                reply = encode(result)
            else:
                require(not config.get('allowOwnerJobs') and not config.get('allowDirectRender'))
                require(self.path in ('/v1/render','/v1/submit','/v1/lookup'))
                with (private(Path(config['state']), True)/'lock').open('ab') as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    reply = encode(handle(config, self.path[4:], data, inspect))
            self.send_response(200)
        except Exception as error:
            if streaming:
                self.close_connection = True
                return
            print('video adapter', type(error).__name__, file=sys.stderr, flush=True)
            reply = b'{}'
            self.send_response(409)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)


if __name__ == '__main__':
    os.umask(0o077)
    # Co-installed trusted preflight.py, never loaded from a job directory.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'conf/skills/bilibili-publish/scripts'))
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from preflight import inspect
    require(os.environ.get('LISTEN_PID') == str(os.getpid()) and os.environ.get('LISTEN_FDS') == '1')
    listener = socket.socket(fileno=3)
    require(listener.family == socket.AF_UNIX)
    while True:
        client, _ = listener.accept()
        with client:
            _, uid, _ = struct.unpack('3i', client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid == 0:
                client.settimeout(10)
                try:
                    Handler(client, ('local',0), None)
                except OSError:
                    pass
