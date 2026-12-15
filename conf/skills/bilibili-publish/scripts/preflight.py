"""Offline material checks. Never log in, upload, create drafts, or authorize a write."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import unicodedata

import av
from PIL import Image


CHARACTERS_PER_MINUTE = 330
MATERIALS = ('media.json', 'video.mp4', 'cover.jpg', 'cover-4x3.jpg', 'timeline.json', 'subtitles.srt')


def subtitle_time(frame):
    minutes, ms = divmod(round(frame*1000/30), 60000)
    hours, minutes = divmod(minutes, 60)
    return f'{hours:02}:{minutes:02}:{ms//1000:02},{ms%1000:03}'


def check_timeline(scenes, subtitles, manifest):
    total = chars = 0
    expected = []
    for scene in scenes:
        line = scene['line']
        count = sum(unicodedata.name(c, '').startswith(('CJK UNIFIED IDEOGRAPH-',
                    'CJK COMPATIBILITY IDEOGRAPH-')) or c == '〇' for c in line)
        chars += count
        frames = scene['frames']
        if (count == 0 or scene['count'] != count or scene['start'] != total
                or total+frames != round(chars * 60 * 30 / CHARACTERS_PER_MINUTE)):
            raise ValueError('invalid scene pacing')
        cues = scene['cues']
        if (not cues or cues[0]['at'] != 0 or ''.join(''.join(c['text'] for c in cues).split())
                != ''.join(line.split())):
            raise ValueError('caption does not match narration')
        for i, cue in enumerate(cues):
            end = cues[i+1]['at'] if i+1 < len(cues) else frames
            if not 0 <= cue['at'] < end <= frames:
                raise ValueError('invalid caption boundary')
            begin = subtitle_time(total+cue['at'])
            expected.append(f"{len(expected)+1}\n{begin} --> {subtitle_time(total+end)}\n{cue['text']}\n\n")
        total += frames
    if total != manifest['frames'] or chars != manifest['characters'] or subtitles != ''.join(expected):
        raise ValueError('inconsistent timeline or subtitles')


def inspect(folder, expected_mid, trusted_files):
    # The actor and committed hashes must be provided separately, not by the story.
    if not isinstance(expected_mid, str) or not re.fullmatch('[1-9][0-9]*', expected_mid):
        raise ValueError('missing account binding')
    actual = {}
    for name in MATERIALS:
        path = folder/name
        if path.is_symlink() or not path.is_file():
            raise ValueError('expected regular media files')
        with path.open('rb') as stream:
            actual[name] = hashlib.file_digest(stream, 'sha256').hexdigest()
    if actual != trusted_files:
        raise ValueError('artifact version changed')
    manifest = json.loads((folder/'media.json').read_text())
    if manifest['files'] != {k: actual[k] for k in ('video.mp4', 'cover.jpg')}:
        raise ValueError('mismatched media manifest')
    check_timeline(json.loads((folder/'timeline.json').read_text()),
                   (folder/'subtitles.srt').read_text(), manifest)
    for name, width in (('cover.jpg', 1920), ('cover-4x3.jpg', 1440)):
        with Image.open(folder/name) as cover:
            if cover.format != 'JPEG' or cover.size != (width, 1080):
                raise ValueError('unexpected cover dimensions')
            cover.load()
    with av.open(str(folder/'video.mp4'), format='mp4', options={'protocol_whitelist': 'file'}) as movie:
        if len(movie.streams.video) != 1 or len(movie.streams.audio) != 1:
            raise ValueError('missing or ambiguous streams')
        video, audio = movie.streams.video[0], movie.streams.audio[0]
        if (video.codec_context.name, video.width, video.height, audio.codec_context.name) != (
                'h264', 1920, 1080, 'aac'):
            raise ValueError('unexpected video profile')
        if video.average_rate != 30 or audio.rate != 48000 or not video.frames:
            raise ValueError('expected 30 fps and 48 kHz')
        if not video.duration or not audio.duration:
            raise ValueError('missing duration')
        seconds = float(video.duration * video.time_base)
        chars = manifest.get('characters')
        if (type(chars) is not int or chars <= 0 or abs(seconds - chars * 60 / CHARACTERS_PER_MINUTE) > 1/60 + 1e-6
                or manifest.get('fps') != 30 or manifest.get('frames') != video.frames):
            raise ValueError('unexpected cadence or narration duration')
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
