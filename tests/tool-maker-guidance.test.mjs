import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

// Exercise the exact example copied by a maker, without a host SDK or a real order.
const guide = await readFile(new URL('../conf/skills/tool-maker/SKILL.md', import.meta.url), 'utf8')
const example = guide.match(/```js\s+(function waitFacts\(state\)[\s\S]*?)\s*```/)
assert.ok(example, 'missing tool-maker snapshot example')
const waitFacts = runInNewContext(`(${example[1]})`)
const createdAt = 1797667200000
const timing = { createdAt, serverTime: createdAt + 37000 }

test('legacy and unavailable snapshots do not invent elapsed time or a way back', () => {
  for (const state of [{status:'idle',retryMode:'SAME_REQUEST'}, {status:'running',outputs:[]},
    {status:'reading',connection:'unavailable',canLeave:'true'}, {status:'running',canLeave:1}]) {
    assert.deepEqual({...waitFacts(state)}, {elapsedMs:null,canLeave:false})
  }
})

test('restoring and reconnecting read server time and the current leave grant, not local state', () => {
  const state = Object.freeze({status:'running',phase:'QUEUED',connection:'connected',timing,canLeave:true})
  assert.deepEqual({...waitFacts(state)}, {elapsedMs:37000,canLeave:true})
  const next = {...state,status:'reading',connection:'reconnecting',timing:{createdAt,serverTime:createdAt+41000},canLeave:false}
  assert.deepEqual({...waitFacts(next)}, {elapsedMs:41000,canLeave:false})
  assert.equal(waitFacts({...state,timing:{createdAt,serverTime:createdAt}}).elapsedMs, 0)
})

test('invalid timing and completed records never produce a fictitious duration', () => {
  for (const status of ['ready','failed','idle','unknown']) assert.equal(waitFacts({status,timing}).elapsedMs, null)
  for (const phase of ['ACCEPT_FAILED','FAILED','CANCELLED']) assert.equal(waitFacts({status:'running',phase,timing}).elapsedMs, null)
  for (const value of [null,{}, {createdAt}, {...timing,createdAt:String(createdAt)},
    {...timing,serverTime:createdAt-1}, {...timing,serverTime:Infinity}]) {
    assert.equal(waitFacts({status:'running',timing:value}).elapsedMs, null)
  }
})

test('only fills gaps in the host and removes waiting hints on completion', () => {
  const active = { status:'running', timing, canLeave:true, historyInputs:true }
  const hidden = { elapsedMs:null, canLeave:false }
  assert.deepEqual({...waitFacts({...active,hostUi:{title:true,elapsed:true,history:true}})}, hidden)
  for (const phase of ['RESULT_READY','ACCEPTED','FAILED','CANCELLED','ACCEPT_FAILED']) {
    assert.deepEqual({...waitFacts({...active,phase})}, hidden)
  }
  assert.deepEqual({...waitFacts({...active,status:'ready'})}, hidden)
  assert.equal(waitFacts({...active,canLeave:false,hostUi:{history:false}}).canLeave,false)
})
