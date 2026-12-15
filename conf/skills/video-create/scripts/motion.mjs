// Imported only by a trusted scene module, never by code from a news item.
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync, mkdirSync, createReadStream } from 'node:fs'
import { join } from 'node:path'

const charactersPerMinute = 330
const fps = 30, sampleRate = 48000, samplesPerFrame = sampleRate / fps
const compact = s => s.replace(/\s/gu, '')
const timestamp = s => new Date(Math.round(s*1000)).toISOString().slice(11,23).replace('.', ',')
export function plan(narration) {
  if (!Array.isArray(narration) || !narration.length) throw Error('missing narration')
  let count = 0, frames = 0
  return narration.map(line => {
    const n = line.match(/\p{Script=Han}/gu)?.length || 0
    if (!n || /[\p{Decimal_Number}\p{Script=Latin}]/u.test(line)) throw Error('write out spoken numbers and names in Chinese')
    count += n
    const start = frames
    frames = Math.round(count * 60 * fps / charactersPerMinute)
    return {line, count:n, start, frames:frames-start}
  })
}

export function cues(srt, scene, rawSeconds) {
  const blocks = srt.trim().split(/\r?\n\s*\r?\n/).map(block => {
    const [,range,...lines] = block.split(/\r?\n/)
    const m = /^(\d\d):(\d\d):(\d\d),(\d{3}) --> /.exec(range)
    if (!m || !lines.length) throw Error('bad subtitle')
    return {at:+m[1]*3600 + +m[2]*60 + +m[3] + +m[4]/1000, text:lines.join('')}
  })
  if (compact(blocks.map(b=>b.text).join('')) !== compact(scene.line)) throw Error('voice transcript mismatch')
  const result = []
  for (const [i,b] of blocks.entries()) {
    const start = i ? b.at : 0, end = blocks[i+1]?.at ?? rawSeconds
    if (!(end > start && end <= rawSeconds)) throw Error('invalid subtitle timing')
    let left = b.text
    while (left.length) {
      let take = left.length
      if (take > 20) {
        const options = [...left.matchAll(/[，、。？！；：]/gu)].map(m=>m.index+1).filter(k=>k>=5 && k<=20)
        take = options.sort((a,b)=>Math.abs(a-left.length/2)-Math.abs(b-left.length/2))[0] || 18
      }
      const at = Math.round((start+(end-start)*(1-left.length/b.text.length))*scene.frames/rawSeconds)
      if (at >= scene.frames || result.at(-1)?.at >= at) throw Error('subtitle too short')
      result.push({at, text:left.slice(0,take)})
      left = left.slice(take)
    }
  }
  return result
}

function run(ffmpeg, args, input) {
  const p = spawnSync(ffmpeg, ['-nostdin','-loglevel','error','-xerror',...args], {input,maxBuffer:64*1024*1024})
  if (p.status !== 0) throw p.error || Error(p.stderr.toString().slice(-500))
  return p.stdout
}

function speech(ffmpeg, raw, frames) {
  const target = frames*samplesPerFrame*2
  let rate = raw.length / (target - 4800)
  for (let attempt=0; attempt<3; attempt++) {
    if (!(rate >= .75 && rate <= 1.35)) throw Error('synthesize voice closer to 330 characters/min')
    const audio = run(ffmpeg, ['-f','s16le','-ar','48000','-ac','1','-i','pipe:0','-af',`atempo=${rate}`,'-f','s16le','pipe:1'], raw)
    const gap = target-audio.length
    if (gap >= 0 && gap <= 14400 && audio.some(x=>x)) return Buffer.concat([audio,Buffer.alloc(gap)])
    rate *= audio.length/(target-4800)
  }
  throw Error('cannot fit narration without clipping')
}

export function raster(svg, font) {
  const {Resvg} = createRequire(import.meta.url)('@resvg/resvg-js')
  return new Resvg(svg, {font:{loadSystemFonts:false, fontFiles:[font], defaultFontFamily:'WenQuanYi Zen Hei'}}).render()
}
async function hash(file) {
  const h = createHash('sha256')
  for await (const data of createReadStream(file)) h.update(data)
  return h.digest('hex')
}

export async function renderMotion({title, segments, font, output, ffmpeg='ffmpeg', drawSvg, cover, renderScene}) {
  const scenes = plan(segments.map(s=>s.narration)), buffers = [], subtitles = []
  const pcm = ['-f','s16le','-ar','48000','-ac','1']
  for (const [i,s] of scenes.entries()) {
    const voice = readFileSync(segments[i].voice)
    const raw = run(ffmpeg, ['-f','mp3','-i','pipe:0',...pcm,'pipe:1'], voice)
    s.voiceSha256 = createHash('sha256').update(voice).digest('hex')
    s.cues = cues(readFileSync(segments[i].srt,'utf8'), s, raw.length/96000)
    for (const [k,cue] of s.cues.entries()) {
      const next = s.cues[k+1]?.at ?? s.frames
      subtitles.push(`${subtitles.length+1}\n${timestamp((s.start+cue.at)/fps)} --> ${timestamp((s.start+next)/fps)}\n${cue.text}\n\n`)
    }
    buffers.push(speech(ffmpeg, raw, s.frames))
  }
  const frames = scenes.at(-1).start+scenes.at(-1).frames, seconds = frames/fps
  mkdirSync(output,{mode:0o700})
  const file = name => join(output,name)
  writeFileSync(file('timeline.json'),JSON.stringify(scenes,null,2))
  writeFileSync(file('subtitles.srt'),subtitles.join(''))
  for (const width of [1920,1440]) {
    const img = raster(cover(width),font)
    if (img.width!==width || img.height!==1080) throw Error('cover dimensions')
    run(ffmpeg,['-i','pipe:0','-frames:v','1','-q:v','2',file(width===1920?'cover.jpg':'cover-4x3.jpg')],img.asPng())
  }
  const out = file('video.mp4')
  const proc = spawn(ffmpeg,['-nostdin','-v','error','-n','-f','rawvideo','-pix_fmt','rgba','-s','1920x1080','-framerate','30','-i','pipe:0',
    ...pcm,'-i','pipe:3','-map','0:v:0','-map','1:a:0','-vsync','0','-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast','-crf','18','-threads','2',
    '-af','loudnorm=I=-16:TP=-2:LRA=9','-c:a','aac','-ar','48000','-b:a','160k','-movflags','+faststart',out],{stdio:['pipe','ignore','inherit','pipe']})
  const closed = once(proc,'close'); closed.catch(()=>{})
  const failed = error => proc.destroyed || proc.kill()
  proc.stdin.on('error',failed); proc.stdio[3].on('error',failed)
  try {
    proc.stdio[3].end(Buffer.concat(buffers))
    for (const [i,s] of scenes.entries()) {
      if (renderScene) {
        let bytes = 0
        for await (const chunk of renderScene(i,s)) {
          bytes += chunk.length
          await new Promise((resolve,reject)=>proc.stdin.write(chunk,e=>e?reject(e):resolve()))
        }
        if (bytes !== s.frames*1920*1080*4) throw Error(`incomplete scene ${i+1}`)
        continue
      }
      for (let f=0; f<s.frames; f++) {
        const cue=s.cues.findLast(c=>c.at<=f)
        const image=raster(drawSvg(i,f/s.frames,cue.text,(s.start+f)/fps),font)
        if (image.width!==1920 || image.height!==1080) throw Error('frame dimensions')
        await new Promise((resolve,reject)=>proc.stdin.write(image.pixels,e=>e?reject(e):resolve()))
      }
    }
    proc.stdin.end()
    if ((await closed)[0]!==0) throw Error('encoding failed')
  } catch (error) { proc.kill(); throw error }
  run(ffmpeg,['-i',out,'-map','0:v:0','-map','0:a:0','-f','null','-'])
  const files={'video.mp4':await hash(out),'cover.jpg':await hash(file('cover.jpg'))}
  writeFileSync(file('media.json'),JSON.stringify({title,seconds,files,fps,frames,characters:scenes.reduce((n,s)=>n+s.count,0)},null,2))
}
