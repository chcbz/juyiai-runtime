"""Structured brief -> local inputs and technical review. No remote asset fetch."""
from datetime import date
import hashlib
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

from adapter import digest, encode, now, private, require, sha, store

VOICE = 'zh-CN-XiaoxiaoNeural'
RANK = ('onsite-video', 'onsite-photo', 'archive-video', 'archive-photo')


def text(value, limit):
    require(isinstance(value, str) and value.strip() == value and 0 < len(value) <= limit
            and all(c.isprintable() for c in value))
    return value


def trusted(path):
    # Editorial approval and the executable must not be writable by the adapter/model.
    require(path.is_absolute() and path.resolve(strict=True) == path and path.is_file())
    require(all(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 for p in [path, *path.parents]))
    return path


def approval_path(config, body):
    require(sha(body['operation']) and sha(body['sourceSha']))
    key = 'issue-'+body['sourceSha'] if config['editorial'].get('preapprovedIssues') is True else body['operation']
    return Path(config['editorial']['approvals'])/(key+'.json')


def approval(config, body, *, claim=False):
    require(sha(body['operation']) and sha(body['sourceSha']))
    raw = trusted(approval_path(config,body)).read_bytes()
    record = json.loads(raw)
    verify_record(config,body,record)
    if config['editorial'].get('preapprovedIssues') is True:
        bind_issue(config,body,dict(approvalSha=digest(raw)),claim)
    return record, digest(raw)


def bind_issue(config, body, pin, claim):
    require(sha(body['operation']) and sha(body['sourceSha']))
    receipt = private(Path(config['state']),True)/('issue-'+body['sourceSha']+'.json')
    binding = dict(operation=body['operation'], **pin)
    if claim:
        try:
            store(receipt,binding)
        except FileExistsError:
            raise ValueError('issue already claimed') from None
    require(private(receipt).read_bytes()==encode(binding))


def program_pin(config):
    # The host owns the series settings. An issue never supplies publication flags or files.
    settings = config['editorial']
    require(not any(k in settings for k in ('approvals','preapprovedIssues','approvalWaitMs')))
    program = settings['program']
    require(type(program) is dict and all(program[k] is True for k in ('publicNarration','original','noReprint')))
    require(now() < config['until'] and sha(config['_configSha']))
    return dict(configSha=config['_configSha'])


def program_issue(config, doc):
    program = config['editorial']['program']
    library = program.get('licensedMedia', {})
    require(type(library) is dict)
    items = []
    for row in doc['items']:
        url = row['url']
        choices = library.get(url, [])
        require(type(choices) is list)
        item = dict(url=url,assets=choices)
        if not choices:
            item['fallbackReason'] = '无匹配的已授权素材，使用原创示意图'
        items.append(item)
    return dict(tags=program['tags'],category=program['category'],tid=program['tid'],items=items)


def verify_record(config,body,record):
    require(record['sourceSha']==body['sourceSha'])
    if config['editorial'].get('preapprovedIssues') is True:
        require(record['scope']=='single-issue' and 'operation' not in record)
    else:
        require(sha(body['operation']) and record['operation']==body['operation'] and 'scope' not in record)
    require(all(record[k] == config[k] for k in ('mid', 'publicationSha')))
    require(now() < record['until'] <= config['until'])
    require(all(record[k] is True for k in ('factChecked','rightsCleared','publicNarration','original','noReprint')))


def synthesize(config, line, deadline):
    # Only the public spoken sentence goes to the provisioned CLI, on stdin, never shell arguments.
    cli = trusted(Path(config['editorial']['edgeTts']))
    timeout = min(65, (deadline-now())/1000)
    require(timeout > 0)
    result = subprocess.run([str(cli), '--no-progress', '--write-subtitles', '/dev/stderr',
                             '-v', VOICE, '--pitch=+4Hz', '--rate=+35%', '-f', '/dev/stdin'],
                            input=line.encode(), capture_output=True, check=True, timeout=timeout,
                            cwd='/', env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'})
    return result.stdout, result.stderr


def asset(folder, ext, raw):
    key = digest(raw)
    path = folder/(key+'.'+ext)
    if path.exists():
        require(private(path).read_bytes() == raw)
    else:
        with path.open('xb') as stream:
            stream.write(raw)
        path.chmod(0o600)
    return key


def visual(config, folder, item):
    # Only the host can identify licensed local files. URLs from a story are citations only.
    if not item['assets']:
        return {'fallbackReason': text(item['fallbackReason'],160)}
    choice = min(item['assets'], key=lambda a: RANK.index(a['type']))
    kind = choice['type'].split('-')[1]
    key, ext = choice['sha'], choice['ext']
    require(sha(key) and ext in (('mp4',) if kind=='video' else ('jpg','png')))
    text(choice['license'],300)
    file = Path(config['editorial']['assets'])/(key+'.'+ext)
    require(file.is_file() and file.resolve(strict=True)==file)
    raw = file.read_bytes()
    require(digest(raw)==key)
    asset(folder, ext, raw)
    prefix = '资料画面 / ' if choice['type'].startswith('archive-') else ''
    return {'media':dict(kind=kind,sha=key,ext=ext),'credit':text(prefix+choice['credit'],29)}


def prepare(config, request, folder):
    require(digest(request['content'].encode())==request['sourceSha'])
    doc = json.loads(request['content'])
    if doc == {'items':[]}:
        return {'status':'REJECTED'}
    require(set(doc)=={'title','coverTitle','items'} and type(doc['items']) is list and 0<len(doc['items'])<=60)
    direct = 'program' in config['editorial']
    if direct:
        pin = program_pin(config)
        record = program_issue(config,doc)
    else:
        record, issue_sha = approval(config,request,claim=True)
        pin = dict(approvalSha=issue_sha)
    require(len(record['items'])==len(doc['items']))
    title = text(doc['title'],80)
    cover = text(doc['coverTitle'],18)
    segments, references = [], []
    for item, approved in zip(doc['items'],record['items']):
        require(set(item)=={'date','heading','narration','source','url'} and item['url']==approved['url'])
        url = urlsplit(text(item['url'],500))
        require(url.scheme=='https' and url.hostname and not url.username and not url.password)
        day = date.fromisoformat(item['date']).isoformat()
        line = text(item['narration'],240)
        require(re.fullmatch(r'[\u3400-\u9fff〇，。？！；：“”、（）《》…　 —]+',line) and re.search('[一-鿿]',line))
        segments.append(dict(narration=line,label=day,heading=text(item['heading'],28),**visual(config,folder,approved)))
        references.append(f"{day} {text(item['source'],48)} {item['url']}")
    tags = record['tags']
    require(type(tags) is list and 1<=len(tags)<=10 and len(set(tags))==len(tags))
    require(all(',' not in text(tag,20) for tag in tags))
    require(type(record['tid']) is int and record['tid']>0)
    desc = '\n'.join(['本视频使用 AI 配音。',*dict.fromkeys(references),'制作编号：'+request['operation'][:20]])
    require(len(desc)<=2000)
    meta = dict(title=title,description=desc,tags=tags,category=text(record['category'],40),tid=record['tid'],
                original=True,noReprint=True,aiDeclaration='含AI生成内容')
    if direct:
        bind_issue(config,request,pin,True)
    for segment in segments:
        line = segment['narration']
        audio, sub = synthesize(config,line,request['deadline'])
        require(4000<=len(audio)<=4000000 and 0<len(sub)<=65536)
        blocks = re.split(r'\r?\n\s*\r?\n', sub.decode().strip())
        require(''.join(''.join(b.splitlines()[2:]) for b in blocks).replace(' ','')==line.replace(' ',''))
        segment.update(mp3=asset(folder,'mp3',audio),srt=asset(folder,'srt',sub))
    sources = dict(items=record['items'],references=references,**pin)
    store(folder/'metadata.json',meta)
    store(folder/'sources.json',sources)
    plan = dict(operation=request['operation'],sourceSha=request['sourceSha'],metadataSha=digest(encode(meta)),
                sourcesSha=digest(encode(sources)),title=title,coverTitle=cover,segments=segments,voice=VOICE,
                rightsCleared=True,aiDeclared=True)
    store(folder/'plan.json',plan)
    return plan


def check_sources(config, proof, folder):
    sources = (folder/'sources.json').read_bytes()
    require(digest(sources)==proof['sourcesSha'])
    if 'program' in config['editorial']:
        pin = program_pin(config)
        require(json.loads(sources)['configSha']==pin['configSha'])
        bind_issue(config,proof,pin,False)
    else:
        _, issue_sha = approval(config,proof)
        require(json.loads(sources)['approvalSha']==issue_sha)
    require(digest((folder/'metadata.json').read_bytes())==proof['metadataSha'])


def review(config, request, folder):
    import av
    proof = request['proof']
    check_sources(config,proof,folder)
    plan = json.loads((folder/'plan.json').read_bytes())
    out = private(Path(config['exports']),True)/proof['operation']
    private(out,True)
    for name in ('media.json','timeline.json','subtitles.srt','cover.jpg','cover-4x3.jpg','video.mp4'):
        with private(out/name).open('rb') as stream:
            require(hashlib.file_digest(stream,'sha256').hexdigest()==proof['files'][name])
    manifest = json.loads((out/'media.json').read_bytes())
    require(manifest['title']==plan['title'])
    scenes = json.loads((out/'timeline.json').read_bytes())
    require(len(scenes)==len(plan['segments'])>0)
    for scene,segment in zip(scenes,plan['segments']):
        require(scene['line']==segment['narration'] and scene['voiceSha256']==segment['mp3'])
    # Decode every frame, reject missing sound or uninterrupted black video in any shot.
    frames = samples = scene_index = 0
    visible, audible = set(), set()
    with av.open(str(out/'video.mp4'),format='mp4',options={'protocol_whitelist':'file'}) as video:
        for frame in video.decode(video=0,audio=0):
            require(now()<request['deadline'])
            if isinstance(frame,av.VideoFrame):
                if scene_index+1<len(scenes) and frames>=scenes[scene_index+1]['start']:
                    scene_index+=1
                if scene_index not in visible and max(bytes(frame.planes[0])[:frame.width*frame.height])>48:
                    visible.add(scene_index)
                frames+=1
            else:
                require(frame.sample_rate==48000 and frame.format.name=='fltp')
                idx = next(i for i in reversed(range(len(scenes))) if scenes[i]['start']*1600<=samples)
                if idx not in audible and any(abs(v)>.005 for v in memoryview(frame.planes[0]).cast('f')[:frame.samples]):
                    audible.add(idx)
                samples+=frame.samples
    require(frames==manifest['frames'] and abs(samples-frames*1600)<=4800 and len(visible)==len(audible)==len(scenes))
    return {'proofSha':digest(encode(proof)), 'reviewed':True}
