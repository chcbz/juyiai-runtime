import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ModelTransition } from '../model-transition.mjs'
import { modelIdle, prepareModel } from '../model-candidate.mjs'
import { channelFixture } from '../../cyf-agent-runtime-v1/test/channel-fixture.mjs'

function setup(prepare) {
  const actions = []
  const m = new ModelTransition({ prepare, current:()=>true, idle:()=>true, refresh:()=>actions.push('register'),
    report:s=>actions.push(s), reread:()=>actions.push('read') })
  const read = (model,revision) => { m.sent('p'); m.receive('p',{model,revision}) }
  return {m,actions,read}
}
test('failed probes never swap, do not spin on heartbeat, and newer versions can recover', async () => {
  let probes = 0
  const {m,actions,read} = setup(async () => { probes++; throw new Error('private') })
  read('a','1'); await m.running; read('a','1'); assert.equal(probes,1)
  assert.equal(m.snapshot().status,'FAILED'); assert.deepEqual(actions,['FAILED'])
  read('b','2'); await m.running; assert.equal(probes,2)
})
test('late preparation, ABA, session reset and stale confirmation cannot commit', async () => {
  const gate = Promise.withResolvers(), applied = [], discarded = []
  const {m,read} = setup(async (model,revision) => {
    await gate.promise
    return {activate:()=>applied.push(revision), dispose:()=>discarded.push(revision)}
  })
  read('a','1'); await Promise.resolve(); read('b','2'); read('a','3'); gate.resolve(); await m.running; await m.running
  assert.deepEqual(discarded,['1']); read('a','1'); assert.deepEqual(applied,[])
  m.sent('old'); m.reset(); m.receive('old',{model:'a',revision:'3'}); await Promise.resolve()
  assert.deepEqual(discarded,['1','3']); assert.equal(m.snapshot(),null)
})
test('only a strict model and positive decimal revision are accepted, no external configuration', () => {
  const {m,read} = setup(()=>assert.fail())
  for (const [model,revision] of [['--flag','1'],['a\nb','1'],['a',1],['a','01'],['a','9223372036854775808']]) read(model,revision)
  m.sent('x'); m.receive('x',{model:'a',revision:'1',path:'/x'}); assert.equal(m.snapshot(),null)
})
test('no swap during dispatch, in-flight discovery, native skill or retained adapter', async () => {
  const state = {processor:{isBusy:()=>false},profile:{codexModel:'a',chatModel:'a'}}
  assert.equal(modelIdle(state),true)
  for (const patch of [{conversationNativePollInFlight:true},{nativeSkillJobs:new Set([1])},{typedInspectionProfileRuntime:{activeAdapters:new Map([[1,1]])}},{processor:{isBusy:()=>true}}]) assert.equal(modelIdle({...state,...patch}),false)
  await assert.rejects(prepareModel(state,'b','2',{})); assert.equal(state.profile.codexModel,'a')
})
test('wire: opt-in, current session and post-probe read required, busy keeps old model until register/ACK', async t => {
  const f = await channelFixture(t,{modelSync:true})
  const [state] = f.states(); state.busy = true; state.profile = { ...state.profile, codexModel:'old' }
  state.prepareModel = async model => ({ activate(){state.profile.codexModel = model}, dispose(){} })
  for (const e of f.executors) await e.activate()
  const [socket,peer] = f.sockets
  await f.executors[1].heartbeat(); assert.equal(peer.sent.at(-1).modelSync,undefined)
  const reply = (override={}) => {
    const {messageId,agentId,runtimeInstanceId,installationId,hostId,sessionGeneration} = socket.sent.findLast(x=>x.messageType==='agent.presence')
    socket.receive({schemaVersion:1,type:'agent_status_updated',messageId,agentId,runtimeInstanceId,installationId,hostId,sessionGeneration,
      status:'online',modelTarget:{model:'new',revision:'2'},...override})
  }
  reply({sessionGeneration:'1'}); reply({messageId:'stale'}); await f.tick()
  assert.equal(f.executors[0].health().modelTransition,null)
  reply(); await f.tick(); reply(); assert.equal(state.profile.codexModel,'old')
  state.busy = false; await f.executors[0].heartbeat(); reply(); await f.tick()
  assert.equal(state.profile.codexModel,'new'); assert.equal(socket.sent.at(-1).modelTransition.status,'APPLIED')
  assert.equal(socket.sent.filter(x=>x.messageType==='agent.register').length,2)
})

test('a disconnect before preparation starts cannot launch a new probe; closed candidates are joined', async () => {
  let calls = 0, closed = 0
  const {m,read} = setup(async () => { calls++; return { dispose:async () => { await Promise.resolve(); closed++ } } })
  read('a','1'); await m.close(); assert.equal(calls,0)
  read('a','1'); await m.running; await m.close(); assert.equal(closed,1)
})

test('passive chat recovery evidence does not block a switch; queued work and delayed retries do', () => {
  const processor = { isBusy:()=>false, activeChats:new Map(), chatRecoveryRetries:new Map(),
    chatInbox:{count:kind => kind === 'recovery' ? 3 : 0} }
  const state = { processor }
  assert.equal(modelIdle(state),true)
  processor.activeChats.set('queued',{})
  assert.equal(modelIdle(state),false)
  processor.chatRecoveryRetries.set('retry',{timer:{}})
  processor.activeChats.clear()
  assert.equal(modelIdle(state),false)
  processor.chatRecoveryRetries.clear()
  assert.equal(modelIdle(state),true)
  assert.equal(processor.chatInbox.count('recovery'),3)
  processor.inbox={count:kind => kind === 'recovery' ? 1 : 0}
  assert.equal(modelIdle(state),false)
})
