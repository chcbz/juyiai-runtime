"""Offline material checks. Never log in, upload, create drafts, or authorize a write."""
import argparse
import hashlib
import json
from pathlib import Path
import re

import av
from PIL import Image


def inspect(folder, expected_mid, trusted_files):
    # The actor and committed hashes must be provided separately, not by the story.
    if not isinstance(expected_mid, str) or not re.fullmatch('[1-9][0-9]*', expected_mid):
        raise ValueError('missing account binding')
    names = ('media.json', 'video.mp4', 'cover.jpg')
    actual = {}
    for name in names:
        path = folder/name
        if path.is_symlink() or not path.is_file():
            raise ValueError('expected regular media files')
        with path.open('rb') as stream:
            actual[name] = hashlib.file_digest(stream, 'sha256').hexdigest()
    if actual != trusted_files:
        raise ValueError('artifact version changed')
    manifest = json.loads((folder/'media.json').read_text())
    if manifest['files'] != {k: actual[k] for k in names[1:]}:
        raise ValueError('mismatched media manifest')
    with Image.open(folder/'cover.jpg') as cover:
        if cover.format != 'JPEG' or cover.size != (1920, 1080):
            raise ValueError('expected full HD cover')
        cover.load()
    with av.open(str(folder/'video.mp4'), format='mp4', options={'protocol_whitelist': 'file'}) as movie:
        if len(movie.streams.video) != 1 or len(movie.streams.audio) != 1:
            raise ValueError('missing or ambiguous streams')
        video, audio = movie.streams.video[0], movie.streams.audio[0]
        if (video.codec_context.name, video.width, video.height, audio.codec_context.name) != (
                'h264', 1920, 1080, 'aac'):
            raise ValueError('unexpected video profile')
        if not video.duration or not audio.duration:
            raise ValueError('missing duration')
        seconds = float(video.duration * video.time_base)
        if not (seconds > 0 and abs(seconds-manifest['seconds']) <= .04 and
                abs(seconds-float(audio.duration*audio.time_base)) <= .1):
            raise ValueError('duration mismatch')
    return {'status': 'LOCAL_MEDIA_ONLY', 'accountVerified': False, 'uploaded': False,
            'seconds': seconds, 'files': actual}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('folder', type=Path)
    parser.add_argument('binding', type=Path)
    args = parser.parse_args()
    binding = json.loads(args.binding.read_text())
    print(json.dumps(inspect(args.folder, binding['expectedMid'], binding['files'])))
