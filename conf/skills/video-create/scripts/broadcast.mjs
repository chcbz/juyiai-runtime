// Sequential playback. Only the trusted production module supplies paths and graphics.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { raster, renderMotion } from './motion.mjs'

export function source(segment) {
  if (segment.media == null) return 'illustration'
  const {kind,path} = segment.media
  if (!['photo','video'].includes(kind) || !segment.credit?.trim() || !lstatSync(path).isFile()) {
    throw Error('expected credited local photo or video')
  }
  return kind
}

const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
export function overlay({label,heading,credit},caption,illustration) {
  const text=(x,y,size,str,anchor='start')=>`<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}" fill="white">${escape(str)}</text>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080">
    <defs><linearGradient id="shade" x2="0" y2="1">
    <stop stop-color="#040b18" stop-opacity=".8"/><stop offset=".26" stop-opacity="0"/>
    <stop offset=".77" stop-opacity="0"/><stop offset="1" stop-color="#040b18" stop-opacity=".94"/></linearGradient></defs>
    <rect width="1920" height="1080" fill="url(#shade)"/>
    <rect x="80" y="57" width="7" height="105" fill="#57ecdf"/>
    ${text(112,86,31,label)}${text(110,158,53,heading)}
    ${text(1840,86,29,illustration?'示意图':credit,'end')}
    ${text(960,995,58,caption,'middle')}</svg>`
}

export function renderBroadcast({segments,illustrate,font,ffmpeg='ffmpeg',...options}) {
  const kinds = segments.map(source)
  if (kinds.includes('illustration') && !illustrate) throw Error('missing fallback illustration')
  async function* renderScene(index,scene) {
    const segment=segments[index], diagram=kinds[index]==='illustration', video=kinds[index]==='video'
    const dir=mkdtempSync(join(tmpdir(),'broadcast-'))
    function png(name,svg) {
      const path=join(dir,name+'.png'), img=raster(svg,font)
      if (img.width!==1920 || img.height!==1080) throw Error('expected 1080p graphic')
      writeFileSync(path,img.asPng())
      return path
    }
    let child
    try {
      const path=diagram ? png('background',illustrate(index)) : resolve(segment.media.path)
      const args=['-nostdin','-v','error','-xerror','-protocol_whitelist','file','-f',video?'mov':'image2pipe','-i',path]
      const fit='scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1'
      // Zoom on a supersampled still; never stretch or cycle short video clips.
      const base=video ? `fps=30,${fit}` : diagram ? `zoompan=z=1:d=${scene.frames}:s=1920x1080:fps=30` :
        `${fit},scale=3840:2160,zoompan=z='1+0.06*on/${scene.frames}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=${scene.frames}:s=1920x1080:fps=30`
      const filters=[`[0:v]${base},settb=1/30,setpts=N[b0]`]
      scene.cues.forEach(({at,text},k)=>{
        args.push('-f','image2pipe','-i',png(k,overlay(segment,text,diagram)))
        const end=scene.cues[k+1]?.at ?? scene.frames
        filters.push(`[b${k}][${k+1}:v]overlay=enable='between(n,${at},${end-1})'[b${k+1}]`)
      })
      args.push('-filter_complex_threads','2','-filter_complex',filters.join(';'),'-map',`[b${scene.cues.length}]`,'-frames:v',String(scene.frames),'-vsync','0','-pix_fmt','rgba','-f','rawvideo','pipe:1')
      child=spawn(ffmpeg,args,{stdio:['ignore','pipe','inherit']})
      const closed=once(child,'close'); closed.catch(()=>{})
      yield* child.stdout
      if ((await closed)[0]!==0) throw Error(`cannot decode scene ${index+1}`)
    } finally {
      if (child?.exitCode===null) child.kill()
      rmSync(dir,{recursive:true,force:true})
    }
  }
  return renderMotion({...options,segments,font,ffmpeg,renderScene})
}
