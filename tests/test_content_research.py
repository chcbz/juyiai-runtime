import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT/'conf/skills/content-research'
sys.path.insert(0, str(ROOT/'tools/video-result'))
import editorial
from adapter import digest


class Research(unittest.TestCase):
    def setUp(self):
        example = (SKILL/'SKILL.md').read_text().split('```json\n')[1].split('```')[0]
        self.doc = json.loads(example)
        self.row = self.doc['items'][0]

    def execute(self, mode='broadcast', fail=False):
        run = subprocess.run([sys.executable, '-IB', SKILL/'scripts/brief.py', mode],
                             input=json.dumps(self.doc).encode(), capture_output=True, timeout=5)
        if fail:
            self.assertNotEqual(run.returncode, 0)
            self.assertFalse(run.stdout)
        else:
            self.assertEqual(run.returncode, 0, run.stderr)
        return run.stdout

    def test_window_history_and_no_results(self):
        self.row['published'] = '2026-06-01T16:00:00Z'
        self.assertEqual(self.execute(), b'{"items":[]}')
        self.row['published'] = '2026-05-31T16:00:00Z'
        self.assertEqual(len(json.loads(self.execute())['items']), 1)
        self.doc['seen'] = ['示例项目 首次开放']
        self.assertEqual(self.execute(), b'{"items":[]}')
        self.doc.update(searched=False, items=[])
        self.execute(fail=True)

    def test_merge_sources_and_prefer_onsite_without_granting_rights(self):
        asset = dict(kind='archive-photo', credit='素材', url='https://example.invalid/photo', rightsCleared=True)
        self.row['assets'] = [asset]
        source = dict(self.row['sources'][0], url='https://example.invalid/other')
        self.doc['items'].append(dict(self.row, sources=[source], assets=[dict(asset,kind='onsite-video',url='https://example.invalid/clip')]))
        data = json.loads(self.execute('dossier'))['items']
        self.assertEqual(len(data), 1)
        self.assertEqual(len(data[0]['sources']), 2)
        self.assertEqual([a['kind'] for a in data[0]['assets']], ['onsite-video','archive-photo'])
        self.assertNotIn('rightsCleared', str(data))
        self.assertNotIn('assets', json.loads(self.execute())['items'][0])
        self.doc['items'][1]['date'] = '2026-05-31'
        self.execute(fail=True)

    def test_invalid_and_private_fields(self):
        self.row.update(account='private', original=True, path='/private')
        self.assertNotIn(b'private', self.execute())
        for name, bad in [('narration','数字123'),('heading','字'*29),('published','2026-06-01'),('sources',[])]:
            with patch.dict(self.row, {name:bad}):
                self.execute(fail=True)
        for url in ['file:///tmp/x','https://owner:pass@example.invalid/a']:
            self.row['sources'][0]['url'] = url
            self.execute(fail=True)

    def test_seed_and_editorial_consumer(self):
        seed = json.loads((ROOT/'tools/video-result/international-video.seed.json').read_bytes())
        self.assertEqual(seed['skillKey'], 'content-research')
        raw = self.execute()
        self.assertEqual(raw, self.execute())
        req = dict(content=raw.decode(), sourceSha=digest(raw), operation='a'*64, deadline=1)
        program = dict(tags=['测试'],tid=1,category='测试',publicNarration=True,original=True,noReprint=True)
        audio = (b'a'*5000, ('1\n0\n'+self.row['narration']).encode())
        with tempfile.TemporaryDirectory() as tmp, patch.object(editorial,'synthesize',return_value=audio):
            config = dict(state=str(Path(tmp).resolve()), editorial=dict(program=program), until=editorial.now()+60000, _configSha='b'*64)
            old = os.umask(0o077)
            try:
                plan = editorial.prepare(config,req,Path(tmp))
            finally:
                os.umask(old)
            self.assertEqual(plan['segments'][0]['narration'],self.row['narration'])
            self.assertIn('fallbackReason',plan['segments'][0])
