"""Offline narrated cards. Only the operator selects fonts and executables."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unicodedata
import wave

from fractions import Fraction

import av
from PIL import Image, ImageDraw, ImageFont


def text(value, limit):
    if not isinstance(value, str) or not 0 < len(value.strip()) <= limit or any(
            unicodedata.category(c).startswith('C') for c in value):
        raise ValueError('invalid or oversized text')
    return value.strip()


def parse(data):
    scenes = data['scenes']
    if not isinstance(scenes, list) or not 1 <= len(scenes) <= 30:
        raise ValueError('expected 1–30 scenes')
    return text(data['title'], 24), [
        (text(s['headline'], 14), text(s['speech'], 48), text(s['source'], 36))
        for s in scenes]


def card(font, title, scenes, index, cover=False):
    paper, ink, accent = '#F5F1E7', '#0A3039', '#BB4327'
    image = Image.new('RGB', (1920, 1080), paper)
    draw = ImageDraw.Draw(image)
    headline, speech, source = scenes[index]

    def label(x, y, value, px, width, color=ink):
        face = ImageFont.truetype(str(font), px)
        if draw.textlength(value, font=face) > width:
            raise ValueError('text cannot fit safe area')
        draw.text((x, y), value, font=face, anchor='lt', fill=color)

    draw.rectangle((0, 0, 1920, 188), ink)
    label(110, 66, title, 48, 1320, paper)
    label(1510, 72, 'AI 辅助制作', 36, 320, paper)
    draw.rectangle((110, 272, 126, 326), accent)
    label(155, 277, '内容导读' if cover else f'{index+1:02}   /   {len(scenes):02}', 44, 480, accent)
    label(110, 410, headline, 112, 1690)
    draw.line((110, 595, 1810, 595), ink, 2)
    for i in range(0, len(speech), 24):
        label(115, 665 + i // 24 * 92, speech[i:i+24], 60, 1690)
    label(115, 942, '来源  /  ' + source, 36, 1690)
    if not cover:
        draw.rectangle((0, 1063, round(1920 * (index+1) / len(scenes)), 1080), accent)
    return image


def narration(voice, speech, path):
    # Do not put input on argv or allow markup to select files or commands.
    subprocess.run([voice, '-v', 'cmn', '-s', '155', '-w', path, '--stdin'],
                   input=speech.encode(), check=True, timeout=30)
    with wave.open(str(path)) as audio:
        if audio.getparams()[:3] != (1, 2, 22050) or not 0 < audio.getnframes() <= 22050 * 30:
            raise ValueError('unexpected narration format')
        samples = audio.readframes(audio.getnframes())
        if len(samples) != audio.getnframes()*2 or not any(samples):
            raise ValueError('missing narration')
    return samples


def render(data, dest, font, voice):
    title, scenes = parse(data)
    dest.mkdir(mode=0o700, exist_ok=False)
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        work = Path(tmp)
        count = 0
        with av.open(str(work/'video.mp4'), 'w', options={'movflags': '+faststart'}) as out:
            video = out.add_stream('libx264', rate=25)
            video.width, video.height, video.pix_fmt = 1920, 1080, 'yuv420p'
            video.thread_count = 2
            video.options = {'preset': 'veryfast', 'crf': '19'}
            audio = out.add_stream('aac', rate=22050)
            audio.layout = 'mono'
            for i, (_, speech, _) in enumerate(scenes):
                frame = av.VideoFrame.from_image(card(font, title, scenes, i)).reformat(format='yuv420p')
                if i == 0:
                    card(font, title, scenes, i, cover=True).save(work/'cover.jpg', quality=94)
                raw = narration(voice, speech, work/f'{i}.wav')
                # 882 narration samples per frame plus a short break between cards.
                frames = (len(raw)//2 + 881)//882 + 8
                sound = av.AudioFrame(format='s16', layout='mono', samples=frames*882)
                sound.planes[0].update(raw.ljust(frames*882*2, b'\0'))
                sound.sample_rate, sound.time_base, sound.pts = 22050, Fraction(1, 22050), count*882
                out.mux(audio.encode(sound))
                for _ in range(frames):
                    frame.pts, frame.time_base = count, Fraction(1, 25)
                    out.mux(video.encode(frame))
                    count += 1
            out.mux(audio.encode())
            out.mux(video.encode())
        duration = count/25
        with av.open(str(work/'video.mp4')) as check:
            pictures = samples = 0
            for decoded in check.decode():
                if isinstance(decoded, av.VideoFrame):
                    pictures += 1
                else:
                    samples += decoded.samples
            if pictures != count or abs(samples-count*882) > 1024:
                raise ValueError('audio/video duration mismatch')
        files = {}
        for name in ('video.mp4', 'cover.jpg'):
            with (work/name).open('rb') as stream:
                files[name] = hashlib.file_digest(stream, 'sha256').hexdigest()
            (work/name).rename(dest/name)
        manifest = dict(title=title, seconds=duration, files=files,
                        sources=list(dict.fromkeys(s[2] for s in scenes)))
        (dest/'media.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    os.umask(0o077)
    cli = argparse.ArgumentParser()
    cli.add_argument('story', type=Path)
    cli.add_argument('output', type=Path)
    cli.add_argument('--font', type=Path, required=True)
    cli.add_argument('--voice', default='espeak-ng')
    args = cli.parse_args()
    render(json.loads(args.story.read_text()), args.output, args.font, args.voice)
