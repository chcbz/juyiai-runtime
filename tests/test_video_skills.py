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
            cls.renderer = module('video-create', 'render')
            cls.checker = module('bilibili-publish', 'preflight')
        except ModuleNotFoundError as error:
            if error.name not in ('av', 'PIL'):
                raise
            raise unittest.SkipTest('video skill dependencies not installed') from error

    def test_no_empty_or_oversized_scenes(self):
        for scenes in ([], [{}]*31, [{'headline':'a', 'source':'b', 'speech':'字'*49}]):
            with self.assertRaises(ValueError):
                self.renderer.parse({'title':'title', 'scenes':scenes})

    def test_no_control_characters(self):
        for value in [' ', 'x\n', 'x\u202e', '\x00']:
            with self.assertRaises(ValueError):
                self.renderer.text(value, 24)

    def test_reject_unbound_account(self):
        for mid in ('', None, '0', '123\n', '123x'):
            with self.assertRaisesRegex(ValueError, 'account binding'):
                self.checker.inspect(None, mid, {})

    def test_different_artifacts(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            hashes = {}
            for name in ('video.mp4', 'cover.jpg', 'media.json'):
                (folder/name).write_bytes(b'original')
                hashes[name] = hashlib.sha256(b'original').hexdigest()
            (folder/'video.mp4').write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'version changed'):
                self.checker.inspect(folder, '123', hashes)
            (folder/'cover.jpg').unlink()
            (folder/'cover.jpg').symlink_to(folder/'video.mp4')
            with self.assertRaisesRegex(ValueError, 'regular media'):
                self.checker.inspect(folder, '123', hashes)
