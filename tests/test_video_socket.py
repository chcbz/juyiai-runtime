"""Isolated host integration: no browser, account, public submission or contact address."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT=Path(__file__).resolve().parents[1]
TOOLS=ROOT/'tools/video-result'
sha=lambda b:hashlib.sha256(b).hexdigest()


@unittest.skipUnless(os.getenv('VIDEO_SOCKET_FIXTURE'),'requires opted-in private root test directory')
class VideoSocket(unittest.TestCase):
    def setUp(self):
        self.fixture=Path(os.environ['VIDEO_SOCKET_FIXTURE'])
        temp=tempfile.TemporaryDirectory(dir=self.fixture)
        self.addCleanup(temp.cleanup)
        self.base=Path(temp.name)
        self.config=json.loads((self.fixture/'config.json').read_text())
        for name in ('state','inputs','exports','approvals','assets','issuer'):
            (self.base/name).mkdir(mode=0o700)
        self.operation=sha(os.urandom(24))
        self.config.update({n:str(self.base/n) for n in ['state','inputs','exports']})
        self.config.update(mid='123',publicationSha='a'*64,until=int(time.time()*1000)+180000,
                           prepare=str(TOOLS/'preparation'),review=str(TOOLS/'preparation'),allowPublicSubmission=False,
                           editorial=dict(approvals=str(self.base/'approvals'),assets=str(self.base/'assets'),
                                          edgeTts=os.environ['VIDEO_LIVE_TTS']))
        self.file=self.base/'owner.json'
        self.file.write_text(json.dumps(self.config))
        self.bundle=self.base/'issuer'
        self.photo=self.fixture/'poster.jpg'
        self.key=sha(self.photo.read_bytes())
        (self.bundle/(self.key+'.jpg')).write_bytes(self.photo.read_bytes())
        row=dict(date='2026-12-15',heading='声音与画面',source='测试',url='https://example.invalid/fixture',
                 narration='这是一段自动制片测试，画面会按照旁白的顺序切换。字幕与声音同步，播报结束以后，系统会检查成片。')
        self.content=json.dumps(dict(title='隔离验证',coverTitle='制片测试',items=[row]),ensure_ascii=False)
        (self.bundle/'brief.txt').write_bytes(self.content.encode())
        self.binding=dict(operation=self.operation,sourceSha=sha(self.content.encode()),mid='123',publicationSha='a'*64)
        self.record=dict(self.binding,until=self.config['until'],original=True,noReprint=True,publicNarration=True,
                         factChecked=True,rightsCleared=True,category='测试',tid=1,tags=['测试'],items=[dict(url=row['url'],
                         assets=[dict(type='archive-photo',ext='jpg',sha=self.key,credit='测试图',license='test fixture')])])

    def ingest(self,ok=True):
        raw=json.dumps(self.record).encode()
        (self.bundle/'approval.json').write_bytes(raw)
        result=subprocess.run([sys.executable,'-I',TOOLS/'ingest.py',self.file,self.bundle,sha(raw)],
                              capture_output=True,timeout=10)
        self.assertEqual(result.returncode==0,ok,result.stderr[-400:])

    def test_import_requires_matching_brief_approval_and_asset(self):
        self.record['factChecked']=False
        self.ingest(False)
        self.record['factChecked']=True
        (self.bundle/'brief.txt').write_bytes(b'changed')
        self.ingest(False)
        (self.bundle/'brief.txt').write_bytes(self.content.encode())
        (self.bundle/(self.key+'.jpg')).write_bytes(b'wrong')
        self.ingest(False)
        self.assertFalse(list((self.base/'approvals').iterdir()))
        (self.bundle/(self.key+'.jpg')).write_bytes(self.photo.read_bytes())
        self.ingest();self.ingest()
        self.record['tags']=['替换']
        self.ingest(False)

    def test_activated_socket(self):
        self.config['editorial']['preapprovedIssues']=True
        self.file.write_text(json.dumps(self.config))
        del self.record['operation']
        self.record['scope']='single-issue'
        self.ingest();self.ingest()
        self.exercise_socket()

    def test_direct_program_without_issuer(self):
        editorial=self.config['editorial']
        del editorial['approvals']
        (self.base/'approvals').rmdir()
        item=self.record['items'][0]
        (self.base/'assets'/(self.key+'.jpg')).write_bytes(self.photo.read_bytes())
        editorial['program']=dict(category='测试',tid=1,tags=['测试'],publicNarration=True,original=True,
                                  noReprint=True,licensedMedia={item['url']:item['assets']})
        self.file.write_text(json.dumps(self.config))
        self.exercise_socket()
        folder=self.base/'inputs'/self.operation
        sources=json.loads((folder/'sources.json').read_bytes())
        self.assertNotIn('approvalSha',sources)
        self.assertEqual(sources['configSha'],sha(self.file.read_bytes()))
        self.assertEqual(json.loads((folder/'plan.json').read_bytes())['segments'][0]['media']['sha'], self.key)

    def exercise_socket(self):
        path=str(self.base/'v.sock')
        listener=socket.socket(socket.AF_UNIX)
        self.addCleanup(listener.close)
        listener.bind(path);listener.listen()
        # Pass the real listener on fd 3 using the socket-activation protocol.
        start='''import os,sys
os.dup2(int(sys.argv[1]),3,inheritable=True)
os.set_inheritable(3,True)
os.environ.update(LISTEN_PID=str(os.getpid()),LISTEN_FDS='1')
os.execv(sys.executable,[sys.executable,'-I',*sys.argv[2:]])'''
        proc=subprocess.Popen([sys.executable,'-I','-c',start,str(listener.fileno()),TOOLS/'adapter.py',self.file],
                              pass_fds=(listener.fileno(),))
        self.addCleanup(proc.wait,10);self.addCleanup(proc.terminate)
        def call(verb,**args):
            client=http.client.HTTPConnection('localhost')
            try:
                client.sock=socket.socket(socket.AF_UNIX);client.sock.settimeout(120);client.sock.connect(path)
                client.request('POST','/v1/'+verb,json.dumps(dict(self.binding,deadline=self.config['until'],**args)))
                response=client.getresponse()
                return response.status,json.loads(response.read())
            finally:
                client.close()
        code,reply=call('render',content=self.content)
        self.assertEqual((code,reply.get('status')),(200,'READY'))
        self.assertEqual(call('submit',materialSha=reply['materialSha'])[0],409)
        self.assertFalse((self.base/'state'/self.operation/'submit.json').exists())
        self.assertEqual(call('render',content=self.content)[0],409)
        self.binding['operation']=sha(os.urandom(24))
        self.assertEqual(call('render',content=self.content)[1]['status'],'REJECTED')
        folder=self.base/'exports'/self.operation
        video=(folder/'video.mp4').read_bytes()
        self.assertEqual(sha(video),json.loads((folder/'media.json').read_bytes())['files']['video.mp4'])
        (self.fixture/'socket-preview.mp4').write_bytes(video)
        print('SOCKET_RENDER_ONLY',sha(video))
