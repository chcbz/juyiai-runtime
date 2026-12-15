import test from 'node:test'
import assert from 'node:assert/strict'
import { plan,cues } from '../conf/skills/video-create/scripts/motion.mjs'

test('240 spoken Han characters per minute without cumulative frame drift',()=>{
  const lines=Array(48).fill('好，出发了！啊！')
  const last=plan(lines).at(-1)
  assert.equal(last.start+last.frames,1800)
  assert.equal(plan(['前四个字。','另一个。'])[1].start,30)
})
test('count spoken forms only',()=>{
  for (const line of ['','？！','2026年','AI生成']) assert.throws(()=>plan([line]))
  assert.equal(plan(['二〇二六年。'])[0].count,5)
})
test('use next cue start to resolve overlapping speech boundaries',()=>{
  const [scene]=plan(['甲乙。丙丁。'])
  const srt='1\n00:00:00,100 --> 00:00:01,100\n甲乙。\n\n2\n00:00:01,000 --> 00:00:02,000\n丙丁。'
  assert.deepEqual(cues(srt,scene,2),[{at:0,text:'甲乙。'},{at:15,text:'丙丁。'}])
  assert.throws(()=>cues(srt.replace('甲','错'),scene,2))
  assert.throws(()=>cues(srt,scene,0.9))
})
test('preserve all text when splitting long captions for small screens',()=>{
  const text='假设你明早要过河，今晚却刷到了这三条新闻。'
  const sliced=cues('1\n00:00:00,100 --> 00:00:05,000\n'+text,plan([text])[0],5)
  assert.ok(sliced.every(c=>c.text.length<=20))
  assert.equal(sliced.map(c=>c.text).join(''),text)
})

import { fileURLToPath } from 'node:url'
import { source, overlay, renderBroadcast } from '../conf/skills/video-create/scripts/broadcast.mjs'

test('play credited local assets in order; only absent media permits illustration',()=>{
  const path=fileURLToPath(import.meta.url)
  const shot=kind=>({credit:'archive',media:{kind,path}})
  assert.deepEqual([shot('video'),{},shot('photo')].map(source),['video','illustration','photo'])
  assert.throws(()=>source({...shot('photo'),credit:' '}))
  assert.throws(()=>source(shot('playlist')))
  assert.throws(()=>source({credit:'archive',media:{kind:'video',path:'https://invalid.example/movie'}}))
  assert.throws(()=>renderBroadcast({segments:[{}]}),/missing fallback/)
})

test('escape untrusted captions and mark illustrations explicitly',()=>{
  const fields={label:'回顾',heading:'<image/>',credit:'A&B'}
  const svg=overlay(fields,'<script/>',false)
  assert.match(svg,/A&amp;B/)
  assert.doesNotMatch(svg,/<script|<image/)
  assert.match(overlay(fields,'字幕',true),/示意图/)
})
