import hashlib
import importlib.machinery
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[1]/'tools/video-result'
sys.path.insert(0,str(TOOLS))
import adapter as ad
import editorial as ed
prep = types.ModuleType('preparation')
prep.__file__ = str(TOOLS/'preparation')
importlib.machinery.SourceFileLoader('preparation',prep.__file__).exec_module(prep)


class Editorial(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.config={'editorial':{'approvals':str(self.root),'assets':str(self.root)},
                     'mid':'111','publicationSha':'3'*64,'until':ad.now()+240000}
        for name in ['inputs','exports','state']:
            path=self.root/name
            path.mkdir(mode=0o700)
            self.config[name]=str(path)
        self.item=dict(date='2026-12-15',heading='制片测试',source='测试',url='https://example.invalid/1',narration='这是一段测试。')
        self.op='2'*64
        self.approval=self.root/(self.op+'.json')
        self.record=dict(operation=self.op,mid='111',publicationSha='3'*64,until=self.config['until'],
                         factChecked=True,rightsCleared=True,publicNarration=True,original=True,noReprint=True,
                         category='测试',tags=['测试'],tid=1,items=[dict(url=self.item['url'],assets=[],fallbackReason='无授权影像')])
        self.issue()
        # A test-only issuer in the isolated test directory; never trust /tmp in production.
        ctx=patch.object(ed,'trusted',lambda path:path)
        ctx.start();self.addCleanup(ctx.stop)

    def issue(self):
        content=ad.encode(dict(title='制片测试',coverTitle='测试',items=[self.item])).decode()
        self.record['sourceSha']=ad.digest(content.encode())
        self.approval.write_bytes(ad.encode(self.record))
        self.request=dict(verb='render',operation=self.op,sourceSha=self.record['sourceSha'],content=content,deadline=self.config['until'])

    def test_single_issue_binding(self):
        self.config['editorial']['preapprovedIssues']=True
        path=ed.approval_path(self.config,self.request)
        path.write_bytes(ad.encode(self.record))
        with self.assertRaises(KeyError): ed.approval(self.config,self.request,claim=True)
        del self.record['operation']
        self.record['scope']='single-issue'
        path.write_bytes(ad.encode(self.record))
        with self.assertRaises(FileNotFoundError): ed.approval(self.config,self.request)
        old=os.umask(0o077)
        try: ed.approval(self.config,self.request,claim=True)
        finally: os.umask(old)
        ed.approval(self.config,self.request)
        other=dict(self.request,operation='b'*64)
        for claim in (True,False):
            with self.assertRaises(ValueError): ed.approval(self.config,other,claim=claim)
        path.write_bytes(ad.encode(dict(self.record,tags=['修改'])))
        with self.assertRaises(ValueError): ed.approval(self.config,self.request)
        path.unlink()
        with self.assertRaises(FileNotFoundError): ed.approval(self.config,self.request)

    def test_program_fallback_and_revocation(self):
        self.approval.unlink()
        self.config['_configSha']='d'*64
        program=dict(category='测试',tid=1,tags=['测试'],publicNarration=True,original=True,noReprint=True)
        self.config['editorial']=dict(program=program)
        folder=Path(self.config['inputs'])/self.op
        audio=(b'a'*5000,('1\n0\n'+self.item['narration']).encode())
        old=os.umask(0o077)
        try:
            with patch.object(ed,'synthesize',return_value=audio), patch.object(ed,'approval',side_effect=AssertionError):
                plan=prep.exchange(self.config,self.request)
        finally:
            os.umask(old)
        self.assertIn('fallbackReason',plan['segments'][0])
        ed.check_sources(self.config,plan,folder)
        with patch.dict(program,publicNarration=False),self.assertRaises(ValueError):
            ed.check_sources(self.config,plan,folder)
        with patch.dict(self.config,_configSha='e'*64),self.assertRaises(ValueError):
            ed.check_sources(self.config,plan,folder)
        with patch.dict(self.config['editorial'],approvals='/old'),self.assertRaises(ValueError):
            ed.check_sources(self.config,plan,folder)

    def test_program_rejects_supplied_assets_before_voice(self):
        self.config['_configSha']='d'*64
        self.config['editorial']=dict(program=dict(category='测试',tid=1,tags=['测试'],publicNarration=True,original=True,noReprint=True))
        self.item.update(assets=[],rightsCleared=True)
        self.issue()
        with patch.object(ed,'synthesize') as voice:
            self.assertEqual(prep.exchange(self.config,self.request)['status'],'REJECTED')
            voice.assert_not_called()

    def test_no_news_no_speech(self):
        content='{"items":[]}'
        with patch.object(ed,'synthesize') as voice:
            result=prep.exchange(self.config,dict(self.request,content=content,sourceSha=ad.digest(content.encode())))
            self.assertEqual(result['status'],'REJECTED');voice.assert_not_called()

    def test_wrong_scope_and_revocation(self):
        for change in [dict(mid='999'),dict(until=1),dict(factChecked=False),dict(publicNarration=False),
                       dict(rightsCleared=False),dict(operation='f'*64),dict(sourceSha='b'*64)]:
            self.approval.write_bytes(ad.encode(dict(self.record,**change)))
            with self.assertRaises(ValueError): ed.approval(self.config,self.request)

    def test_brief_cannot_supply_paths_or_approve_itself(self):
        self.item.update(rightsCleared=True,media='/other')
        self.issue()
        with patch.object(ed,'synthesize') as voice:
            self.assertEqual(prep.exchange(self.config,self.request)['status'],'REJECTED')
            voice.assert_not_called()

    def test_video_preferred_and_corruption_blocks_fallback(self):
        data=b'fixture'
        key=hashlib.sha256(data).hexdigest()
        path=self.root/(key+'.mp4');path.write_bytes(data)
        src=dict(type='onsite-video',sha=key,ext='mp4',license='fixture',credit='现场')
        item=dict(assets=[dict(src,type='onsite-photo',ext='jpg'),src])
        folder=Path(self.config['inputs'])
        self.assertEqual(ed.visual(self.config,folder,item)['media']['kind'],'video')
        path.write_bytes(b'changed')
        with self.assertRaises(ValueError):ed.visual(self.config,folder,item)

    def test_transcript_mismatch(self):
        with patch.object(ed,'synthesize',return_value=(b'a'*5000,b'1\n0\nwrong')):
            self.assertEqual(prep.exchange(self.config,self.request)['status'],'REJECTED')

    @unittest.skipUnless(os.getenv('VIDEO_SPEECH_FIXTURE'),'requires isolated speech and renderer')
    def test_render_and_review(self):
        fixture=Path(os.environ['VIDEO_SPEECH_FIXTURE'])
        spec=json.loads((Path(os.environ['VIDEO_FIXTURE'])/'config.json').read_bytes())
        self.config.update({key:spec[key] for key in ['font','node','ffmpeg','modules']})
        self.item['narration']=(fixture/'line.txt').read_text()
        self.issue()
        sys.path.insert(0,str(TOOLS.parents[1]/'conf/skills/bilibili-publish/scripts'))
        from preflight import inspect
        def invoke(config,name,data):
            self.assertIn(name,('prepare','review'))
            return prep.exchange(config,data)
        payload=dict(self.request,mid='111',publicationSha='3'*64);del payload['verb']
        with patch.object(ed,'synthesize',return_value=((fixture/'sample.mp3').read_bytes(),(fixture/'sample.srt').read_bytes())) as voice:
            result=ad.handle(self.config,'render',payload,inspect,invoke)
            self.assertEqual(result['status'],'READY')
            voice.assert_called_once_with(self.config,self.item['narration'],self.request['deadline'])
        folder=Path(self.config['inputs'])/self.op
        review=json.loads((folder/'review-request.json').read_bytes())
        print('Reviewed', (Path(self.config['exports'])/self.op/'media.json').read_text())
        self.approval.write_bytes(ad.encode(dict(self.record,rightsCleared=False)))
        with self.assertRaises(ValueError): ed.review(self.config,review,folder)

    @unittest.skipUnless(os.getenv('VIDEO_LIVE_TTS'),'operator opt-in for public fixture TTS')
    def test_live_tts(self):
        fixture=Path(os.environ['VIDEO_SPEECH_FIXTURE'])
        spec=json.loads((Path(os.environ['VIDEO_FIXTURE'])/'config.json').read_bytes())
        self.config.update({key:spec[key] for key in ['font','node','ffmpeg','modules']})
        self.config['editorial']['edgeTts']=os.environ['VIDEO_LIVE_TTS']
        self.item['narration']=(fixture/'line.txt').read_text()
        self.issue()
        sys.path.insert(0,str(TOOLS.parents[1]/'conf/skills/bilibili-publish/scripts'))
        from preflight import inspect
        def invoke(config,name,data):
            self.assertIn(name,('prepare','review'))
            return prep.exchange(config,data)
        payload=dict(self.request,mid='111',publicationSha='3'*64);del payload['verb']
        result=ad.handle(self.config,'render',payload,inspect,invoke)
        self.assertEqual(result['status'],'READY')
        out=Path(self.config['exports'])/self.op
        target=Path(os.environ['VIDEO_FIXTURE'])/'voice-preview.mp4'
        target.write_bytes((out/'video.mp4').read_bytes())
        print('Verified live voice', (out/'media.json').read_text())
