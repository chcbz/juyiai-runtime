import hashlib
import importlib.util
from pathlib import Path
import unittest


def module(skill, name):
    path = Path(__file__).resolve().parents[1]/'conf'/'skills'/skill/'scripts'/(name+'.py')
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


class VideoSkills(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.checker = module('bilibili-publish', 'preflight')
        except ModuleNotFoundError as error:
            if error.name not in ('av', 'PIL'):
                raise
            raise unittest.SkipTest('video skill dependencies not installed') from error

    def test_reject_unbound_account(self):
        for mid in ('', None, '0', '123\n', '123x'):
            with self.assertRaisesRegex(ValueError, 'account binding'):
                self.checker.inspect(None, mid, {})

    def test_different_artifacts(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            hashes = {}
            for name in self.checker.MATERIALS:
                (folder/name).write_bytes(b'original')
                hashes[name] = hashlib.sha256(b'original').hexdigest()
            (folder/'video.mp4').write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'version changed'):
                self.checker.inspect(folder, '123', hashes)
            (folder/'cover.jpg').unlink()
            (folder/'cover.jpg').symlink_to(folder/'video.mp4')
            with self.assertRaisesRegex(ValueError, 'regular media'):
                self.checker.inspect(folder, '123', hashes)

    def test_check_spoken_characters_not_just_manifest(self):
        scene = dict(line='二〇二六年。', count=5, start=0, frames=27,
                     cues=[dict(at=0, text='二〇二六年。')])
        srt = '1\n00:00:00,000 --> 00:00:00,900\n二〇二六年。\n\n'
        check = self.checker.check_timeline
        manifest = dict(characters=5, frames=27)
        check([scene], srt, manifest)
        with self.assertRaisesRegex(ValueError, 'scene pacing'):
            check([dict(scene, frames=38)], srt, dict(manifest, frames=38))
        with self.assertRaisesRegex(ValueError, 'inconsistent timeline'):
            check([scene], srt.replace('900', '300'), manifest)
        with self.assertRaisesRegex(ValueError, 'caption does not match'):
            check([dict(scene, line='二〇二七年。')], srt, manifest)
