import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { SkillExecutionStore } from '../skill-execution-store.mjs'
import { runNativeExecution } from '../native-execution.mjs'
// Engine transport double: proves owner orchestration/recovery, not a model run.
function fixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), 'native-owner-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const command = { executionProtocolVersion: 6, executionId: 'execution1', commandId: 'cmd1', messageId: 'message1', snapshotDigest: 'a'.repeat(64), skills: [], inputRefs: [], instruction: 'create text', parameters: {}, toolPolicyRef: 'NATIVE_LOCAL_FILES_V1', outputs: { dataSchema: null, mimeTypes: ['text/plain'], multiple: false, artifactsRequired: true } }
  const store = new SkillExecutionStore({ rootDirectory: root, scope: { agentId: 'agent1' }, command })
  const events = []; let policy; let mode = 'success'; let runs = 0
  const adapter = {
    startOrResumeThread: async (_binding, value) => { assert.equal(value.cwd, '/execution'); assert.match(value.developerInstructions, /running-cost metadata is advisory, not an execution prerequisite/); assert.match(value.developerInstructions, /do not invent a fee-check tool or block an authorized skill solely/); assert.match(value.developerInstructions, /preserve explicit user budgets and restrictions on third-party purchases or paid operations/); assert.match(value.developerInstructions, /do not promise an unknown price/); assert.match(value.developerInstructions, /\/usr\/lib\/cyf-\*\/README\.md/); if (value.outputSchema) { assert.match(value.developerInstructions,/already staged artifactRef/); assert.doesNotMatch(value.developerInstructions,/result_propose/) } else { assert.match(value.developerInstructions, /required even when the user asks for preview only/); assert.match(value.developerInstructions, /User acceptance is a separate explicit action/); assert.match(value.developerInstructions, /including a pure-text answer, a clarification question/); assert.match(value.developerInstructions, /zero-file reply pass artifactRefs: \[\]/); assert.match(value.developerInstructions, /data exactly according to outputs.dataSchema/); assert.match(value.developerInstructions, /final assistant message alone does not submit structured data/); } events.push('thread'); return { threadId: 'thread1' } },
    runTurn: async options => {
      assert.doesNotMatch(options.policy.developerInstructions, /single host operation/)
      assert.ok(options.policy.developerInstructions.includes('// @exec: {"yield_time_ms":120000}'))
      assert.match(options.policy.developerInstructions, /wait on the same cell_id with yield_time_ms: 120000; do not start the operation again/)
      runs++; events.push('turn'); assert.equal(options.policy.cwd, '/execution')
      if (mode === 'acceptance-unknown') throw Object.assign(new Error('reply lost'), { code: 'TURN_ACCEPTANCE_UNKNOWN' })
      options.onAccepted({ threadId: 'thread1', turnId: 'turn1' })
      if (mode === 'no-proposal') return { threadId: 'thread1', turnId: 'turn1', finishReason: 'completed', content: 'browser launch failed' }
      // Simulate bytes written by the engine in its mounted draft directory.
      writeFileSync(resolve(store.directory, 'drafts/result.txt'), 'actual draft')
      const ctx = { executionId: command.executionId, threadId: 'thread1', turnId: 'turn1' }
      const a = await policy.callTool({ ...ctx, callId: 'stage1', tool: 'artifact_stage', arguments: { path: '/outputs/result.txt', displayName: 'result.txt', mediaTypeHint: 'text/plain' } })
      if(options.policy.outputSchema)return {threadId:ctx.threadId,turnId:ctx.turnId,finishReason:'completed',content:JSON.stringify({artifactRefs:[a.artifactRef],summary:'done',data:null})}
      await policy.callTool({ ...ctx, callId: 'proposal1', tool: 'result_propose', arguments: { artifactRefs: [a.artifactRef], summary: 'done', data: null } })
      if (mode === 'terminal-lost') throw Object.assign(new Error('connection lost'), { code: 'TURN_ACCEPTANCE_UNKNOWN' })
      return { threadId: 'thread1', turnId: 'turn1', finishReason: 'completed', content: 'done' }
    },
    reconcileTurn: async () => { events.push('reconcile'); return mode === 'terminal-lost' ? { status: 'TERMINAL', terminalStatus: 'completed', turnId: 'turn1' } : { status: 'ABSENT' } },
    shutdown: async () => { events.push('shutdown') }
  }
  const profileRuntime = { openNativeExecutionAdapter: async (_inputs, _key, _binding, options) => { policy = options.nativeExecution; return adapter }, suspendAdapter: async () => { events.push('suspend') } }
  const request = { command, inputs: [], entries: [], store, checkActive() {}, profileRuntime, model: 'fixture-model' }
  return { command, store, request, adapter, events, runs: () => runs, setMode: value => { mode = value } }
}
test('native owner collects actual drafts and suspends engine before returning durable result', async t => {
  const f = fixture(t); const result = await runNativeExecution(f.request)
  assert.equal(f.store.readBlob(result.result.artifacts[0].outputId).toString(), 'actual draft')
  assert.deepEqual(result.result.effectDependencies, []); assert.deepEqual(f.events, ['thread', 'turn', 'suspend'])
})
test('lost terminal is reconciled from the original turn and proposal without another model turn', async t => {
  const f = fixture(t); f.setMode('terminal-lost')
  await assert.rejects(runNativeExecution(f.request), error => error.code === 'SKILL_RESULT_UNKNOWN' && error.cause.message === 'connection lost'); assert.equal(f.store.loadResult(), null)
  const result = await runNativeExecution(f.request); assert.equal(result.result.artifacts.length, 1); assert.equal(f.runs(), 1)
  assert.deepEqual(f.events, ['thread', 'turn', 'suspend', 'reconcile', 'suspend'])
})
test('unknown turn acceptance is never treated as permission to create a new turn', async t => {
  const f = fixture(t); f.setMode('acceptance-unknown')
  await assert.rejects(runNativeExecution(f.request), error => error.code === 'SKILL_RESULT_UNKNOWN' && error.cause.code === 'TURN_ACCEPTANCE_UNKNOWN')
  await assert.rejects(runNativeExecution(f.request), /SKILL_RESULT_UNKNOWN/)
  assert.equal(f.runs(), 1); assert.equal(f.store.loadResult(), null)
})
test('expired authority aborts native startup and still suspends its execution-owned adapter', async t => {
  const f = fixture(t); const controller = new AbortController(); controller.abort()
  await assert.rejects(runNativeExecution({ ...f.request, signal: controller.signal }), /SKILL_LEASE_UNCERTAIN/)
  assert.equal(f.runs(), 0); assert.deepEqual(f.events, ['suspend'])
})


test('authority revocation cancels pending profile startup, before any model turn exists', async t => {
  const f = fixture(t); const controller = new AbortController(); let rejectStartup; let opened
  const started = new Promise(resolve => { opened = resolve })
  f.request.profileRuntime.openNativeExecutionAdapter = () => new Promise((_resolve, reject) => { rejectStartup = reject; opened() })
  f.request.profileRuntime.suspendAdapter = async () => {
    f.events.push('suspend')
    rejectStartup?.(Object.assign(new Error('SKILL_LEASE_UNCERTAIN'), { code: 'SKILL_LEASE_UNCERTAIN' }))
  }
  const run = runNativeExecution({ ...f.request, signal: controller.signal })
  await started; controller.abort()
  await assert.rejects(run, /SKILL_LEASE_UNCERTAIN/)
  assert.equal(f.runs(), 0); assert.ok(f.events.includes('suspend'))
})

for (const [engineCode, expectedCode] of [
  ['TURN_FAILED', 'NATIVE_EXECUTION_TURN_FAILED'],
  ['TURN_INTERRUPTED', 'NATIVE_EXECUTION_TURN_INTERRUPTED'],
  ['APP_SERVER_RPC_TIMEOUT', 'NATIVE_EXECUTION_ENGINE_UNAVAILABLE']
]) test(`native owner scopes ${engineCode} without publishing a result or replaying`, async t => {
  const f = fixture(t)
  const cause = Object.assign(new Error('engine failure'), { code: engineCode })
  let attempts = 0
  f.request.profileRuntime.openNativeExecutionAdapter = async () => ({
    startOrResumeThread: async () => ({ threadId: 'thread1' }),
    runTurn: async ({ onAccepted }) => {
      attempts++; onAccepted({ threadId: 'thread1', turnId: 'turn1' }); throw cause
    },
    reconcileTurn: async () => ({ status: 'ABSENT' })
  })
  await assert.rejects(runNativeExecution(f.request), error => error.code === expectedCode && error.cause === cause)
  assert.equal(f.store.loadResult(), null)
  assert.equal(f.store.read('native-turn').turnId, 'turn1')
  await assert.rejects(runNativeExecution(f.request), /SKILL_RESULT_UNKNOWN/)
  assert.equal(attempts, 1)
  assert.deepEqual(f.events, ['suspend', 'suspend'])
})

for (const terminalStatus of ['failed', 'interrupted']) test(`confirmed ${terminalStatus} recovery stays a known failure without another model turn`, async t => {
  const f = fixture(t); f.setMode('terminal-lost')
  await assert.rejects(runNativeExecution(f.request), /SKILL_RESULT_UNKNOWN/)
  f.request.profileRuntime.openNativeExecutionAdapter = async () => ({
    reconcileTurn: async () => ({ status: 'TERMINAL', terminalStatus, turnId: 'turn1' })
  })
  await assert.rejects(runNativeExecution(f.request), error => error.code === `NATIVE_EXECUTION_TURN_${terminalStatus.toUpperCase()}`)
  assert.equal(f.runs(), 1)
  assert.equal(f.store.loadResult(), null)
})

test('native owner forwards selected configuration and derives script network only from approved origins', async t => {
  const f = fixture(t)
  f.command.toolPolicyRef = 'NATIVE_SKILL_SCRIPT_V1'
  const skillConfiguration = [{ skillKey: 'example', configuration: { apiKey: 'fixture-only' }, networkOrigins: ['https://service.example'] }]
  const original = f.request.profileRuntime.openNativeExecutionAdapter
  f.request.profileRuntime.openNativeExecutionAdapter = async (...args) => {
    assert.deepEqual(args[3].skillConfiguration, skillConfiguration)
    assert.equal(args[3].nativeExecution.networkAccess, true)
    return original(...args)
  }
  await runNativeExecution({ ...f.request, skillConfiguration })
})

test('local files policy cannot receive script credentials or acquire network', async t => {
  const f = fixture(t)
  await assert.rejects(runNativeExecution({ ...f.request, skillConfiguration: [{ networkOrigins: ['https://service.example'] }] }), /NATIVE_SKILL_CONFIG_POLICY_MISMATCH/)
  assert.equal(f.runs(), 0)
  const original = f.request.profileRuntime.openNativeExecutionAdapter
  f.request.profileRuntime.openNativeExecutionAdapter = async (...args) => {
    assert.equal(args[3].nativeExecution.networkAccess, false)
    assert.deepEqual(args[3].skillConfiguration, [])
    return original(...args)
  }
  await runNativeExecution(f.request)
})

test('browser availability does not add a bridge tool or a browser workflow', async t => {
  const f = fixture(t)
  f.request.profileRuntime.nativeBrowserReady = true
  const original = f.request.profileRuntime.openNativeExecutionAdapter
  f.request.profileRuntime.openNativeExecutionAdapter = async (...args) => {
    assert.deepEqual(args[3].nativeExecution.tools.map(tool => tool.name), ['artifact_stage', 'result_propose'])
    return original(...args)
  }
  const result = await runNativeExecution(f.request)
  assert.equal(result.result.artifacts.length, 1)
})

// task560: model honestly reports browser failure instead of fabricating files.
test('completed turn missing required proposal reports execution failure and reconciliation never replays', async t => {
  const f = fixture(t); f.setMode('no-proposal')
  await assert.rejects(runNativeExecution(f.request), error => error.code === 'NATIVE_EXECUTION_TURN_FAILED' && error.cause.code === 'NATIVE_PROPOSAL_REQUIRED')
  assert.equal(f.store.read('native-final-message').content, 'browser launch failed')
  assert.equal(f.store.loadResult(), null)
  f.request.profileRuntime.openNativeExecutionAdapter = async () => ({
    reconcileTurn: async () => ({ status: 'TERMINAL', terminalStatus: 'completed', turnId: 'turn1' })
  })
  await assert.rejects(runNativeExecution(f.request), error => error.code === 'NATIVE_EXECUTION_TURN_FAILED' && error.cause.code === 'NATIVE_PROPOSAL_REQUIRED')
  assert.equal(f.runs(), 1)
  assert.equal(f.store.loadResult(), null)
})

test('preview-only task still returns proposed candidates without an acceptance action', async t => {
  const f = fixture(t); f.command.instruction = '生成 roles-v2.txt 供预览，暂不验收';
  const result = await runNativeExecution(f.request);
  assert.equal(result.result.artifacts.length, 1); assert.equal(f.runs(), 1);
  assert.equal(f.store.read('native-selection').artifacts.length, 1);
})


test('native terminal checkpoint retains unverified usage without substituting requested model for actual model', async t => {
  const f = fixture(t); const run = f.adapter.runTurn
  const evidence = { source: 'codex-app-server/thread/tokenUsage/updated', status: 'UNVERIFIED', threadId: 'thread1', turnId: 'turn1', tokenUsage: { last: { inputTokens: 10 }, total: { inputTokens: 100 } } }
  f.adapter.runTurn = async options => ({ ...await run(options), usageEvidence: evidence })
  await runNativeExecution(f.request)
  const checkpoint = f.store.read('native-final-message')
  assert.deepEqual(checkpoint.usageEvidence, evidence)
  assert.equal(checkpoint.requestedModel, 'fixture-model')
  assert.equal(checkpoint.usageEvidence.actualModel, undefined)
})

test('native source persists failed-turn usage before business error normalization', async t => {
  const f = fixture(t)
  const evidence = { source: 'codex-app-server/thread/tokenUsage/updated', status: 'UNVERIFIED', threadId: 'thread1', turnId: 'turn1', tokenUsage: { last: { outputTokens: 3 } } }
  f.adapter.runTurn = async () => { throw Object.assign(new Error('failed'), { code: 'TURN_FAILED', usageEvidence: evidence }) }
  await assert.rejects(runNativeExecution(f.request), error => error.code === 'NATIVE_EXECUTION_TURN_FAILED' && error.usageEvidence === evidence)
  assert.equal(f.store.read('native-final-message'), null)
  assert.deepEqual(f.store.read('native-usage-failure').usageEvidence, evidence)
})


test('late successful turn keeps usage history but cannot finalize after cancellation', async t => {
  const f = fixture(t); const run = f.adapter.runTurn; let cancelled = false
  const evidence = { source: 'codex-app-server/thread/tokenUsage/updated', status: 'UNVERIFIED', threadId: 'thread1', turnId: 'turn1', tokenUsage: { last: { inputTokens: 7 } } }
  f.adapter.runTurn = async options => {
    const result = await run(options); cancelled = true
    return { ...result, usageEvidence: evidence }
  }
  const checkActive = () => { if (cancelled) throw Object.assign(new Error('cancelled'), { code: 'SKILL_LEASE_UNCERTAIN' }) }
  await assert.rejects(runNativeExecution({ ...f.request, checkActive }), { code: 'SKILL_LEASE_UNCERTAIN' })
  assert.deepEqual(f.store.read('native-final-message').usageEvidence, evidence)
  assert.equal(f.store.loadResult(), null)
})


test('aborted failed turn durably retains costs without a business failure receipt', async t => {
  const f = fixture(t); const abort = new AbortController()
  const evidence = { source: 'codex-app-server/thread/tokenUsage/updated', status: 'UNVERIFIED', threadId: 'thread1', turnId: 'turn1', tokenUsage: { last: { outputTokens: 3 } } }
  f.adapter.runTurn = async () => {
    abort.abort()
    throw Object.assign(new Error('interrupted'), { code: 'TURN_INTERRUPTED', usageEvidence: evidence })
  }
  await assert.rejects(runNativeExecution({ ...f.request, signal: abort.signal, model: 'requested-only' }), { code: 'SKILL_LEASE_UNCERTAIN' })
  assert.deepEqual(f.store.read('native-usage-failure'), { usageEvidence: evidence, requestedModel: 'requested-only' })
  assert.equal(f.store.read('engine-failure'), null)
  assert.equal(f.store.loadResult(), null)
})

for (const terminalStatus of ['completed', 'failed', 'interrupted']) test(`recovered ${terminalStatus} retains unknown cost without a second invocation`, async t => {
  const f = fixture(t); f.setMode('terminal-lost')
  await assert.rejects(runNativeExecution(f.request), /SKILL_RESULT_UNKNOWN/)
  f.request.model = 'changed-after-call'
  f.adapter.reconcileTurn = async () => ({ status: 'TERMINAL', terminalStatus, turnId: 'turn1' })
  if (terminalStatus === 'completed') await runNativeExecution(f.request)
  else await assert.rejects(runNativeExecution(f.request), /NATIVE_EXECUTION_TURN_/)
  assert.deepEqual(f.store.read('native-usage-recovered'), { requestedModel: 'fixture-model', usageEvidence: null })
  assert.equal(f.runs(), 1)
})
test('recovered evidence preserves source data and does not overwrite an earlier cost observation', async t => {
  const f = fixture(t); f.setMode('terminal-lost')
  await assert.rejects(runNativeExecution(f.request), /SKILL_RESULT_UNKNOWN/)
  const usageEvidence = { status: 'UNVERIFIED', tokenUsage: { last: { inputTokens: 5 } } }
  f.adapter.reconcileTurn = async () => ({ status: 'TERMINAL', terminalStatus: 'completed', turnId: 'turn1', usageEvidence })
  await runNativeExecution(f.request)
  assert.deepEqual(f.store.read('native-usage-recovered').usageEvidence, usageEvidence)
  f.adapter.reconcileTurn = async () => ({ status: 'TERMINAL', terminalStatus: 'completed', turnId: 'turn1' })
  await runNativeExecution(f.request)
  assert.deepEqual(f.store.read('native-usage-recovered').usageEvidence, usageEvidence)
  assert.equal(f.runs(), 1)
})

for(const [chosen,domainApi,followup] of [['id-a',true],['id-b',true],['id-b',false],[null,false],['id-a',true,'bluebird'],[null,false,'算了，讲个故事']])test(`model selection ${chosen} domain=${domainApi} followup=${followup ?? 'none'}: only chosen installation sees a domain socket`,async t=>{
  const f=fixture(t); f.command.toolPolicyRef='NATIVE_DOMAIN_API_V1'
  const previousRequest = '把青鸟的模型改成 fixture-model-v2'
  const currentRequest = followup ?? 'upgrade the selected product'
  if (followup) f.command.scope={kind:'PRIVATE'}
  f.command.parameters={authorizedContext:{currentUserMessage:{content:currentRequest},recentMessages:[
    {role:'USER',content:previousRequest}, {role:'ASSISTANT',content:'obsolete capability refusal'},
    {role:'USER',contentTruncated:true}
  ]}}
  const entries=['a','b'].map(key=>{const packageRoot=resolve(f.store.directory,'pkg-'+key);mkdirSync(packageRoot);writeFileSync(resolve(packageRoot,'SKILL.md'),`---\nname: ${key}\ndescription: capability ${key}\n---\nprivate package body`);return {descriptor:{skillInstallationId:'id-'+key,skillKey:key,packageRoot,packageTreeDigest:'a'.repeat(64)}}})
  const profile=f.request.profileRuntime, open=profile.openNativeExecutionAdapter;let selected=false,plannerCalls=0
  profile.releaseAdapter=async()=>{}
  profile.openNativeExecutionAdapter=async(input,id,b,options)=>{
    if(id.endsWith(':select')){
      assert.deepEqual(options.skills,[]);assert.deepEqual(options.nativeExecution.tools,[]);assert.equal(options.nativeExecution.businessSocket,undefined);assert.equal(options.nativeExecution.networkAccess,false);assert.equal(input,resolve(f.store.directory,'installation-choice/inputs'))
      return {startOrResumeThread:async()=>({threadId:'choice'}),runTurn:async opts=>{plannerCalls++;const input=JSON.parse(opts.input[0].text);assert.equal(input.currentRequest,currentRequest);assert.deepEqual(input.recentUserMessages,followup?[previousRequest]:undefined);assert.match(opts.policy.developerInstructions,/never to revive a prior action/);assert.doesNotMatch(opts.input[0].text,/private package body|obsolete capability refusal/);return {content:JSON.stringify({installationId:chosen}),usageEvidence:{status:'UNVERIFIED'}}}}
    }
    assert.equal(selected,true);assert.deepEqual(options.skills.map(s=>s.skillKey),chosen?[chosen.slice(3)]:[]);assert.equal(Boolean(options.nativeExecution.businessSocket),domainApi);return open(input,id,b,options)
  }
  const run=f.adapter.runTurn
  f.adapter.runTurn=opts=>{
    assert.deepEqual(opts.input.filter(item=>item.type==='skill'),chosen?[{type:'skill',name:chosen.slice(3),path:`/state/codex-home/skills/${chosen.slice(3)}/SKILL.md`}]:[])
    return run(opts)
  }
  await runNativeExecution({...f.request,entries,bindInstallation:async id=>{assert.equal(id,chosen);selected=true;return domainApi},exchangeBusiness:async()=>{throw Error('not used')}})
  assert.equal(plannerCalls,1);assert.equal(f.store.read('planned-installation').installationId,chosen)
})

test('a lost selection-binding reply reuses the durable choice; revocation prevents opening the business adapter',async t=>{
  const f=fixture(t);f.command.toolPolicyRef='NATIVE_DOMAIN_API_V1';f.store.write('planned-installation',{installationId:'b'});
  let opens=0,attempts=0;const args={...f.request,entries:['a','b'].map(id=>({descriptor:{skillInstallationId:id}})),profileRuntime:{openNativeExecutionAdapter:async()=>{opens++;throw Error('unexpected adapter')}},bindInstallation:async id=>{attempts++;assert.equal(id,'b');throw Error(attempts===1?'reply lost':'revoked')}}
  await assert.rejects(runNativeExecution(args),/reply lost/);await assert.rejects(runNativeExecution(args),/revoked/);assert.equal(opens,0);assert.equal(attempts,2)
})
test('local-result-only recovery cannot open a new engine and rejects a terminal for another turn',async t=>{
  const f=fixture(t);const readOnly={...f.request,mayStartTurn:false};await assert.rejects(runNativeExecution(readOnly),{code:'SKILL_RESULT_UNKNOWN'});assert.deepEqual(f.events,[])
  f.store.write('native-thread',{threadId:'thread1'});await assert.rejects(runNativeExecution(readOnly),{code:'SKILL_RESULT_UNKNOWN'});assert.deepEqual(f.events,[])
  f.store.write('native-start-attempt',{threadId:'thread1',clientUserMessageId:f.command.messageId});f.store.write('native-turn',{executionId:f.command.executionId,threadId:'thread1',turnId:'original'})
  f.adapter.reconcileTurn=async()=>({status:'TERMINAL',terminalStatus:'completed',turnId:'wrong'});await assert.rejects(runNativeExecution(readOnly),{code:'SKILL_RESULT_UNKNOWN'});assert.equal(f.runs(),0);assert.equal(f.store.read('native-usage-recovered'),null)
})

test('metered ambiguous turn only stops; reconciling its original durable result seals without a second start', async t => {
  const f=fixture(t);f.command.usageMode='RESPONSE_V2';f.setMode('terminal-lost');const close=[]
  f.request.profileRuntime.suspendAdapter=async (_key,options)=>close.push([options?.terminalCapture===true,Boolean(f.store.loadResult())])
  await assert.rejects(runNativeExecution(f.request),{code:'SKILL_RESULT_UNKNOWN'});await runNativeExecution(f.request)
  assert.deepEqual(close,[[false,false],[true,true]]);assert.equal(f.runs(),1)
})


test('local shell cost history requires a completed event in the admitted execution turn', async t => {
  const f = fixture(t); f.command.usageMode = 'RESPONSE_V2'
  const open = f.request.profileRuntime.openNativeExecutionAdapter
  let policy
  f.request.profileRuntime.openNativeExecutionAdapter = async (...args) => {
    policy = args[3].nativeExecution
    return open(...args)
  }
  const run = f.adapter.runTurn
  f.adapter.runTurn = async options => {
    options.onAccepted({ threadId: 'thread1', turnId: 'turn1' })
    const event = { threadId:'thread1', turnId:'turn1', itemId:'shell1', method:'item/completed', type:'commandExecution', status:'completed' }
    assert.equal(policy.localArtifactCall('shell1'), undefined)
    assert.equal(policy.localCodeMode(f.request.model),true)
    assert.equal(policy.localCodeMode('not-the-selected-model'),false)
    options.onToolEvent({...event,type:'collabAgentToolCall',threadId:'foreign'})
    assert.equal(policy.localCodeMode(f.request.model),true)
    for (const change of [{threadId:'foreign'}, {turnId:'foreign'}, {method:'item/started'}, {status:'inProgress'}, {type:'mcpToolCall'}]) {
      options.onToolEvent({...event,...change})
      assert.equal(policy.localArtifactCall('shell1'), undefined)
    }
    options.onToolEvent(event)
    assert.equal(policy.localArtifactCall('shell1'), 'exec_command')
    assert.equal(policy.localArtifactCall('unobserved'), undefined)
    assert.equal(policy.localCodeMode(f.request.model),false) // same-turn unaccounted MCP event above permanently excludes code mode
    return run(options)
  }
  await runNativeExecution(f.request)
  assert.equal(policy.localArtifactCall('stage1'), 'artifact_stage')
  assert.equal(policy.localArtifactCall('proposal1'), 'result_propose')
})


for(const type of ['collabAgentToolCall','subAgentActivity','webSearch','imageGeneration','futurePaidTool'])
  test(`local code-mode costing permanently rejects the admitted turn's ${type} source`,async t=>{
    const f=fixture(t),open=f.request.profileRuntime.openNativeExecutionAdapter,run=f.adapter.runTurn;let policy
    f.command.usageMode='RESPONSE_V2'
    f.request.profileRuntime.openNativeExecutionAdapter=async(...args)=>{policy=args[3].nativeExecution;return open(...args)}
    f.adapter.runTurn=async options=>{
      options.onAccepted({threadId:'thread1',turnId:'turn1'})
      assert.equal(policy.localCodeMode(f.request.model),true)
      options.onToolEvent({threadId:'thread1',turnId:'turn1',itemId:'child',type,method:'item/started',status:'inProgress'})
      assert.equal(policy.localCodeMode(f.request.model),false)
      options.onToolEvent({threadId:'thread1',turnId:'turn1',itemId:'shell',type:'commandExecution',method:'item/completed',status:'completed'})
      assert.equal(policy.localCodeMode(f.request.model),false)
      return run(options)
    }
    await runNativeExecution(f.request)
  })
for (const [scope, count, usageMode, direct] of [['PRIVATE',1,null,true],['TASK',1,null,true],['TASK',0,null,false],['TASK',2,null,false],['TASK',1,'RESPONSE_V2',false]]) {
  test(`selected skill reading policy: ${scope}/${count}/${usageMode}`, async t => {
    const f=fixture(t); f.command.scope={kind:scope}; f.command.usageMode=usageMode
    f.request.entries=Array.from({length:count},(_,i)=>({descriptor:{skillKey:`skill${i}`,packageRoot:`/fixture/${i}`,packageTreeDigest:'a'.repeat(64)}}))
    const run=f.adapter.runTurn; f.adapter.runTurn=async opts=>{
      assert.equal(opts.policy.developerInstructions.includes('Do not call a tool merely to reread'),direct)
      assert.equal(opts.input.some(i=>i.type==='skill'),direct)
      assert.equal(opts.policy.developerInstructions.includes('Do not submit on pending, failed, ambiguous or unchecked output'),direct)
      return run(opts)
    }; await runNativeExecution(f.request)
  })
}
for (const kind of ['TASK','PRIVATE']) test(`structured ${kind} file selection recovers once without re-execution`, async t => {
  const {command,store,request} = fixture(t); command.scope={kind}
  let args, selected, runs=0, restored='commentary'
  request.profileRuntime.openNativeExecutionAdapter = async (_i,_k,_b,{nativeExecution}) => ({
    startOrResumeThread:async()=>({threadId:'thread1'}),
    async runTurn({onAccepted,policy}) {
      runs++; assert.deepEqual(nativeExecution.tools.map(t=>t.name),['artifact_stage']); assert.equal(policy.outputSchema.properties.data.type,'null')
      const turn={threadId:'thread1',turnId:'turn1'};onAccepted(turn)
      writeFileSync(resolve(store.directory,'drafts/a.txt'),'artifact')
      const file=await nativeExecution.callTool({...turn,executionId:command.executionId,callId:'stage',tool:'artifact_stage',arguments:{path:'/outputs/a.txt',displayName:'a.txt',mediaTypeHint:'text/plain'}})
      selected=file.artifactRef; assert.match(file.selectionRef,/^ref_[a-f0-9]{16}$/)
      args={artifactRefs:[file.selectionRef],summary:'done',data:null}; throw Object.assign(new Error(),{code:'TURN_ACCEPTANCE_UNKNOWN'})
    },
    reconcileTurn:async()=>({status:'TERMINAL',terminalStatus:'completed',turnId:'turn1',turn:{items:[{type:'agentMessage',phase:restored,text:JSON.stringify(args)}]}})
  })
  await assert.rejects(runNativeExecution(request),{code:'SKILL_RESULT_UNKNOWN'})
  await assert.rejects(runNativeExecution({...request,mayStartTurn:false}),{code:'NATIVE_EXECUTION_TURN_FAILED'});assert.equal(store.loadResult(),null)
  restored='final_answer';const result=await runNativeExecution({...request,mayStartTurn:false});assert.equal(result.result.artifacts[0].outputId,selected);assert.equal(runs,1)
})

test('selected host domain tools replace the sandbox business socket',async t=>{
  const f=fixture(t),profile=f.request.profileRuntime,open=profile.openNativeExecutionAdapter
  f.command.toolPolicyRef='NATIVE_DOMAIN_API_V1'
  const packageRoot=resolve(f.store.directory,'pkg');mkdirSync(packageRoot);writeFileSync(resolve(packageRoot,'SKILL.md'),'fixture')
  profile.openNativeExecutionAdapter=async(input,id,b,options)=>{
    assert.equal(options.nativeExecution.businessSocket,undefined)
    assert.ok(options.nativeExecution.tools.some(x=>x.name==='fixture_send'))
    return open(input,id,b,options)
  }
  await runNativeExecution({...f.request,entries:[{descriptor:{skillKey:'fixture',skillInstallationId:'id',packageRoot,packageTreeDigest:'a'.repeat(64)}}],
    openDomainTools:()=>({tools:[{name:'fixture_send'}],call(){throw Error('unexpected')}})})
})
