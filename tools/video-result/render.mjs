// Fixed renderer. Input is an operator-approved storyboard, never executable model output.
import {readFileSync,realpathSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {renderBroadcast} from '../../conf/skills/video-create/scripts/broadcast.mjs'
const need = ok=>{if(!ok)throw Error('unverified storyboard')}
const text = (s,len)=>{need(typeof s==='string' && s.trim() && [...s].length<=len && !/[\u0000-\u001f]/u.test(s));return s}
const esc = s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const {plan,input,output,font,ffmpeg}=JSON.parse(readFileSync(0,'utf8'))
need(realpathSync(input)===input && plan.voice==='zh-CN-XiaoxiaoNeural' && plan.segments.length<=60)
const file=(hash,ext)=>{
  need(typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash))
  const path=join(input,hash+'.'+ext)
  need(lstatSync(path).isFile() && createHash('sha256').update(readFileSync(path)).digest('hex')===hash)
  return path
}
const segments=plan.segments.map(s=>{
  const part={narration:text(s.narration,240),voice:file(s.mp3,'mp3'),srt:file(s.srt,'srt'),label:text(s.label,26),heading:text(s.heading,28)}
  if(s.media){
    const {kind,sha,ext}=s.media
    need((kind==='video' && ext==='mp4') || (kind==='photo' && ['jpg','png'].includes(ext)))
    part.credit=text(s.credit,29);part.media={kind,path:file(sha,ext)}
  }else text(s.fallbackReason,160)
  return part
})
const graphic=(w,header,line)=>`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="1080"><rect width="100%" height="1080" fill="#081f33"/><g fill="none" stroke="#184e65" stroke-width="5"><circle cx="${w-160}" cy="490" r="375"/><ellipse cx="${w-160}" cy="490" rx="180" ry="375"/><path d="M${w-535} 490h750"/></g><path d="M100 400h130" stroke="#73eadc" stroke-width="9"/><text x="100" y="495" fill="#73eadc" font-size="45">${esc(header)}</text><text x="96" y="640" fill="white" font-size="${Math.min(98,Math.floor((w-200)/[...line].length))}">${esc(line)}</text></svg>`
await renderBroadcast({title:text(plan.title,80),segments,font,output,ffmpeg,
  cover:w=>graphic(w,segments[0].label,text(plan.coverTitle,18)),
  illustrate:i=>graphic(1920,segments[i].label,segments[i].heading)})
