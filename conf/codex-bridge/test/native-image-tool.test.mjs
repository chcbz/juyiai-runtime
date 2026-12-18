import { toolResultContent } from '../tool-result-preview.mjs'
import { bindInstalledCapability, runDirectCapability } from '../native-installed-capability.mjs'
import { imageCapability } from '../native-image-adapter.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { imageParentEffortFallback, nativeImageRouteDigest, nativeImageToolDefinition, selectNativeImageTool, validateNativeImageSettings } from '../native-image-tool.mjs'
import { NATIVE_CAPABILITY_POLICY, parseSkillCommand, NATIVE_SKILL_SCRIPT_POLICY, skillDigest, skillHash } from '../skill-executor.mjs'
import { SkillExecutionStore } from '../skill-execution-store.mjs'
import { SkillUsageDelivery } from '../skill-usage-delivery.mjs'
import { runNativeExecution } from '../native-execution.mjs'
import { checkPng, makePng, offlinePackage } from '../../skills/image-process/test/fixture.mjs'

const png = readFileSync(new URL('./fixtures/native-edit-input.png', import.meta.url))
const hash = 'a'.repeat(64), apiOrigin = 'https://api.example', agentId = 'agent1'
function fixture(t, kind = 'TASK', operation = 'generate', mountPinnedSkill = false, metered = false, skillKey = `image-${operation}`) {
  const rootDir = mkdtempSync('/var/tmp/cyf-native-image-tool-')
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))
  writeFileSync(resolve(rootDir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-key' }), { mode: 0o600 })
  const skillVersion = '1.4.2', skillInstallationId = 'installation1'
  const scope = { agentId, tenantId: 'tenant', clientId: 'client', ownerJiacn: 'owner' }
  const executionScope = { kind, taskId: kind === 'TASK' ? 'task' : null, conversationId: 'conversation', conversationGeneration: '1' }
  const executionBinding = { executionId: 'exec', agentId, scopeSha256: skillDigest(executionScope), grantRevision: '1',
    approvedPermissionsSha256: hash, packageSha256: hash, manifestSha256: null, skillVersion, skillKey, skillInstallationId, productVersionId: 'version1' }
  const command = { ...(metered?{usageMode:'RESPONSE_V2',captureProtocol:'METERED_CAPTURE_V2'}:{}),executionProtocolVersion: 6, executionId: 'exec', runId: 'run', commandId: 'cmd', messageId: 'message', scope: executionScope,
    toolPolicyRef: NATIVE_SKILL_SCRIPT_POLICY, snapshotDigest: hash, instruction: 'authorized image action', parameters: {},
    skills: [{ skill: { key: skillKey, version: skillVersion, packageSha256: hash, manifestSha256: null }, executionBinding }],
    inputRefs: operation === 'edit' ? ['image1'] : [], outputs: { dataSchema: null, mimeTypes: ['image/png'], multiple: false, artifactsRequired: true } }
  const store = new SkillExecutionStore({ rootDirectory: resolve(rootDir, 'skill-runs'), scope: { ...scope, apiOrigin }, command })
  const settings = validateNativeImageSettings({ model: 'image-model', [`${operation}PackageSha256`]: hash, ...(mountPinnedSkill ? { mountPinnedSkill } : {}) })
  const chatProvider = { id: 'chat', baseUrl: 'https://gateway.example/v1', wireApi: 'responses' }
  const configReadback = () => ({ config: { cli_auth_credentials_store: 'file', model_provider: 'chat', model_providers: {
    chat: { base_url: chatProvider.baseUrl, requires_openai_auth: true, wire_api: 'responses' }
  } } })
  const select = { settings, command, store, chatProvider, entries: [{ descriptor: { skillKey, skillVersion, skillInstallationId, packageSha256: hash, packageRoot: resolve(rootDir, 'offline-package'), packageTreeDigest: hash } }] }
  return { rootDir, scope, select, configReadback }
}
for (const operation of ['generate','edit']) test(`host binding uses authorized package, not skill name: ${operation}`, t => {
  const {select,configReadback} = fixture(t,'TASK',operation,true,false,'studio-canvas')
  const descriptor = select.entries[0].descriptor
  const bind = () => bindInstalledCapability(select,{settings:select.settings,chatProvider:select.chatProvider,configReadback})
  descriptor.nativeCapability = 'unknown.operation'
  assert.throws(bind,{code:'NATIVE_CAPABILITY_NOT_AUTHORIZED'})
  descriptor.nativeCapability = `images.${operation}`
  const authorized = select.settings
  select.settings = null
  assert.throws(bind,{code:'NATIVE_CAPABILITY_NOT_AUTHORIZED'})
  select.settings = authorized
  assert.equal(bind().mountPackage,true)
  assert.equal(select.store.read('native-image-binding').operation,operation)
  delete descriptor.nativeCapability
  select.settings = null
  assert.throws(bind,{code:'SKILL_RESULT_UNKNOWN'}) // never downgrade an existing binding
})
test('image TASK freezes only a same-model same-provider operator effort; no guessed defaults or retrospective upgrades', t => {
  const {select,configReadback}=fixture(t), profile={chatModel:'parent'}, config=configReadback()
  Object.assign(config.config,{model:'parent',model_reasoning_effort:'high'})
  const compare=(p=profile,r=config)=>imageParentEffortFallback(p,select.chatProvider,r)
  assert.equal(compare(),'high');assert.equal(compare({...profile,chatReasoningEffort:'low'}),null)
  for(const update of [{model:'other'},{model_reasoning_effort:null},{model_reasoning_effort:'unrecognized'},{model_provider:'other'}])
    assert.equal(compare(profile,{config:{...config.config,...update}}),null)
  selectNativeImageTool({...select,parentProfile:profile,configReadback:config})
  assert.equal(select.store.read('native-image-binding').parentEffort,'high')
  assert.equal(selectNativeImageTool(select),'generate') // restart before chat readback
  for(const kind of ['TASK','PRIVATE']) {
    const old=fixture(t,kind).select
    selectNativeImageTool(kind==='PRIVATE'?{...old,parentProfile:profile,configReadback:config}:old)
    selectNativeImageTool({...old,parentProfile:profile,configReadback:config})
    assert.equal(old.store.read('native-image-binding').parentEffort,undefined)
  }
})
test('image reference routes separate model, mode, package, gateway and tier but not tariff revisions', t => {
  const { select } = fixture(t), { chatProvider: provider } = select
  const settings = {...select.settings, editPackageSha256:hash, channel:'gateway', tier:'standard', priceVersion:'p1'}
  const before = nativeImageRouteDigest('generate',settings,provider)
  assert.match(before,/^[0-9a-f]{64}$/)
  assert.equal(nativeImageRouteDigest('generate',{...settings,priceVersion:'p2'},{...provider,baseUrl:provider.baseUrl+'/'}),before)
  for(const changed of [{model:'other'},{tier:'priority'},{channel:'other'},{generatePackageSha256:'b'.repeat(64)},{mountPinnedSkill:true}])
    assert.notEqual(nativeImageRouteDigest('generate',{...settings,...changed},provider),before)
  assert.notEqual(nativeImageRouteDigest('edit',settings,provider),before)
  assert.notEqual(nativeImageRouteDigest('generate',settings,{...provider,baseUrl:'https://other.example/v1'}),before)
  assert.equal(nativeImageRouteDigest('generate',{...settings,channel:null},provider),null)
  assert.equal(nativeImageRouteDigest('generate',settings,{...provider,baseUrl:'https://private:secret@other.example/v1'}),null)
  assert.notDeepEqual(nativeImageToolDefinition('generate'),nativeImageToolDefinition('edit'))
})
for (const kind of ['TASK', 'PRIVATE']) for (const op of ['generate', 'edit']) test(`${kind} ${op} substitutes only the pinned operation and proposes the staged PNG`, async t => {
  const { select, configReadback, rootDir, scope } = fixture(t, kind, op, false, true)
  const { store, command, settings, chatProvider } = select
  const operation = selectNativeImageTool(select)
  assert.equal(operation, op)
  const inputs = command.inputRefs.map(inputRef => ({ inputRef, byteLength: String(png.length), sha256: skillHash(png), contentMimeType: 'image/png' }))
  store.write('inputs-snapshot', { schemaVersion: 1, inputs })
  for (const input of inputs) await store.materializeInput(input, async () => [png], () => {})
  let posted = 0
  const nativeImage = { operation, settings, chatProvider, configReadback, subjectHome: rootDir, fetchFn: async (url, request) => {
    posted++
    assert.equal(request.headers.Authorization, 'Bearer fixture-key')
    assert.equal(url, `https://gateway.example/v1/images/${op === 'edit' ? 'edits' : 'generations'}`)
    const body = JSON.parse(request.body)
    assert.equal(body.model, 'image-model')
    assert.equal(body.quality, op === 'generate' ? 'medium' : undefined)
    assert.equal(body.images?.length ?? 0, inputs.length)
    if (body.images) assert.equal(body.images[0].image_url, `data:image/png;base64,${png.toString('base64')}`)
    const response = new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { headers: { 'Content-Type': 'application/json' } })
    Object.defineProperty(response, 'url', { value: url })
    return response
  } }
  const tool = `native_image_${op}`
  const profileRuntime = { async suspendAdapter() {}, async openNativeExecutionAdapter(_directory, _key, _binding, options) {
    assert.deepEqual(options.skills, [])
    assert.deepEqual(options.skillConfiguration, [])
    assert.equal(options.nativeExecution.networkAccess, false)
    assert.deepEqual(options.nativeExecution.tools.map(t => t.name), ['artifact_stage', 'result_propose', tool])
    const { callTool } = options.nativeExecution
    return { async startOrResumeThread() { return { threadId: 'thread' } }, async runTurn({ onAccepted, input }) {
      // Pinned edit passes the authorized original to the parent vision carrier as well as the child tool.
      assert.deepEqual(input.filter(item => item.type === 'localImage'), op === 'edit' ? [{type:'localImage', path:'/inputs/image1'}] : [])
      const turn = { threadId: 'thread', turnId: 'turn' }
      onAccepted(turn)
      const ctx = { ...turn, executionId: 'exec', tool, callId: 'paid', arguments: { prompt: 'fixture', ...(op === 'edit' ? { inputRefs: ['image1'] } : {quality:'medium'}) } }
      await assert.rejects(callTool({ ...ctx, turnId: 'wrong' }), { code: 'NATIVE_TOOL_BINDING_INVALID' })
      await assert.rejects(callTool({ ...ctx, arguments: { ...ctx.arguments, apiKey: 'not authorized' } }), { code: 'NATIVE_TOOL_ARGUMENTS_INVALID' })
      await assert.rejects(callTool({ ...ctx, arguments: { ...ctx.arguments, quality: op === 'edit' ? 'medium' : 'unsupported' } }), { code: 'NATIVE_TOOL_ARGUMENTS_INVALID' })
      if (op === 'edit') await assert.rejects(callTool({ ...ctx, arguments: { ...ctx.arguments, inputRefs: ['foreign'] } }), { code: 'SKILL_INPUT_SNAPSHOT_INVALID' })
      assert.equal(posted, 0)
      assert.equal(options.nativeExecution.localArtifactCall('paid'),undefined)
      const artifact = await callTool(ctx)
      assert.equal(options.nativeExecution.localArtifactCall('paid'),tool)
      assert.equal(store.loadResult(), null)
      assert.equal(artifact.sha256, skillHash(png))
      const content=toolResultContent(artifact)
      assert.equal(content.length,2); assert.equal(content[1].type,'inputImage'); assert.match(content[1].imageUrl,/^data:image\/webp;base64,/)
      assert.deepEqual(toolResultContent({...artifact}), [content[0]])
      await assert.rejects(callTool({ ...ctx, callId: 'second' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
      await callTool({ ...ctx, callId: 'propose', tool: 'result_propose', arguments: { artifactRefs: [artifact.artifactRef], summary: 'fixture', data: null } })
      return { ...turn, finishReason: 'completed', content: 'fixture' }
    } }
  } }
  const result = await runNativeExecution({ command, store, entries: [], inputs, checkActive() {}, profileRuntime, capability:imageCapability(nativeImage) })
  assert.equal(posted, 1)
  assert.deepEqual(store.readBlob(result.result.artifacts[0].outputId), png)
  assert.equal(store.read('native-image-storage-timing').ok, true)
})

for (const [kind, op] of [['TASK', 'generate'], ['PRIVATE', 'edit']]) test(`${kind} native ${op}: Agent can choose offline processing and stage only the derivative`, async t => {
  const { select, configReadback, rootDir, scope } = fixture(t, kind, op, true)
  const { command, store, settings, chatProvider, entries } = select
  const operation = selectNativeImageTool(select)
  const run = offlinePackage(entries[0].descriptor.packageRoot)
  const original = makePng(40, 20), reference = makePng(30, 40)
  const inputs = command.inputRefs.map(inputRef => ({ inputRef, byteLength: String(reference.length), sha256: skillHash(reference), contentMimeType: 'image/png' }))
  store.write('inputs-snapshot', { schemaVersion: 1, inputs })
  for (const input of inputs) await store.materializeInput(input, async () => [reference], () => {})
  let calls = 0
  const nativeImage = { operation, settings, chatProvider, configReadback, subjectHome: rootDir, fetchFn: async (url) => {
    calls++
    const response = new Response(JSON.stringify({ data: [{ b64_json: original.toString('base64') }] }), { headers: { 'Content-Type': 'application/json' } })
    Object.defineProperty(response, 'url', { value: url })
    return response
  } }
  const profileRuntime = { async suspendAdapter() {}, async openNativeExecutionAdapter(inputDir, _key, _binding, options) {
    assert.equal(options.skills.length, 1)
    assert.equal(options.skills[0].packageRoot, entries[0].descriptor.packageRoot)
    assert.deepEqual(options.skillConfiguration, [])
    assert.equal(options.nativeExecution.networkAccess, false)
    return { async startOrResumeThread() { return { threadId: 'thread' } }, async runTurn({ onAccepted, policy }) {
      assert.equal(policy.outputSchema.type, 'object')
      assert.ok(!policy.developerInstructions.includes('result_propose'))
      assert.match(policy.developerInstructions, /call it as your first tool, not a shell command/)
      assert.match(policy.developerInstructions, /Inspect missing details/)
      assert.match(policy.developerInstructions, /For actual local processing only:/)
      const turn = { threadId: 'thread', turnId: 'turn' }; onAccepted(turn)
      const base = { ...turn, executionId: command.executionId }
      const call = (tool, callId, args) => options.nativeExecution.callTool({ ...base, tool, callId, arguments: args })
      const raw = await call(`native_image_${op}`, 'generate', { prompt: 'synthetic', ...(op === 'edit' ? { inputRefs: ['image1'] } : {}) })
      assert.equal(raw.path, `/inputs/.tool-results/${raw.artifactRef}`)
      assert.equal(raw.selectionRef, 'ref_' + raw.artifactRef.slice(7,23))
      assert.equal(toolResultContent(raw)[1].type, 'inputImage')
      const repeat = { path: raw.path, displayName: 'alias.png', mediaTypeHint: 'image/png' }
      for (const [id,path] of [['alias',raw.path],['alias',raw.path],['ref',raw.artifactRef]]) {
        const same = await call('artifact_stage', id, { ...repeat, path })
        assert.equal(same.artifactRef, raw.artifactRef)
        assert.equal(same.displayName, raw.displayName)
      }
      await assert.rejects(call('artifact_stage', 'alias', {...repeat,displayName:'other.png'}), /CALL_CONFLICT/)
      await assert.rejects(call('artifact_stage', 'foreign', {...repeat,path:'/inputs/.tool-results/output_'+'f'.repeat(64)}), /PATH_INVALID/)
      await assert.rejects(call('artifact_stage', 'escape', {...repeat,path:raw.path+'/../x'}), /PATH_INVALID/)
      const input = resolve(inputDir, raw.path.slice('/inputs/'.length)), output = resolve(options.draftsDirectory, 'resized.png')
      assert.deepEqual(readFileSync(input), original)
      const args = ['--input', input, '--output', output, '--background', 'white']
      assert.equal(run([...args, '--size', 'invalid']).status, 1)
      const result = run([...args, ...(op === 'edit' ? ['--size-from', resolve(inputDir, 'image1')] : ['--size', '800x600'])])
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(readFileSync(input), original)
      if (op === 'edit') assert.deepEqual(readFileSync(resolve(inputDir, 'image1')), reference)
      const staged = await call('artifact_stage', 'stage', { path: '/outputs/resized.png', displayName: 'resized.png', mediaTypeHint: 'image/png' })
      assert.notEqual(staged.artifactRef, raw.artifactRef)
      await assert.rejects(call('result_propose','unexpected',{}), {code:'NATIVE_TOOL_UNAVAILABLE'})
      return { ...turn, finishReason: 'completed', content: JSON.stringify({artifactRefs:[staged.selectionRef],summary:'fixture',data:null}) }
    } }
  } }
  const result = await runNativeExecution({ command, store, entries, inputs, checkActive() {}, profileRuntime, capability:imageCapability(nativeImage) })
  assert.equal(calls, 1)
  assert.equal(result.result.artifacts.length, 1)
  checkPng(store.readBlob(result.result.artifacts[0].outputId), ...(op === 'edit' ? [30, 40] : [800, 600]))
})

test('native image does not start a profile with an altered package or sandbox credentials', async t => {
  const { select } = fixture(t, 'TASK', 'generate', true)
  const operation = selectNativeImageTool(select)
  const { entries, settings, command, store } = select
  const nativeImage = { operation, settings }
  const profileRuntime = { async suspendAdapter() {}, async openNativeExecutionAdapter() { assert.fail('unauthorized profile opened') } }
  const base = { command, store, entries, capability:imageCapability(nativeImage), checkActive() {}, profileRuntime }
  await assert.rejects(runNativeExecution({ ...base, entries: [{ descriptor: { ...entries[0].descriptor, packageSha256: 'b'.repeat(64) } }] }), { code: 'NATIVE_IMAGE_AUTHORIZATION_INVALID' })
  await assert.rejects(runNativeExecution({ ...base, skillConfiguration: [{ configuration: { apiKey: 'synthetic' }, networkOrigins: ['https://fixture.invalid'] }] }), { code: 'NATIVE_IMAGE_AUTHORIZATION_INVALID' })
})

test('ordinary authority cannot select native Images; pinned execution cannot switch to scripts on restart', t => {
  const { select } = fixture(t)
  assert.equal(selectNativeImageTool({ ...select, entries: [] }), null)
  assert.equal(selectNativeImageTool({ ...select, settings: { ...select.settings, generatePackageSha256: 'b'.repeat(64) } }), null)
  assert.throws(() => validateNativeImageSettings({ ...select.settings, apiKey: 'forbidden' }), { code: 'NATIVE_IMAGE_CONFIG_INVALID' })
  assert.throws(() => selectNativeImageTool({ ...select, entries: [...select.entries, ...select.entries] }), { code: 'NATIVE_IMAGE_AUTHORIZATION_INVALID' })
  assert.equal(selectNativeImageTool(select), 'generate')
  assert.throws(() => selectNativeImageTool({ ...select, settings: null }), { code: 'SKILL_RESULT_UNKNOWN' })
  assert.throws(() => selectNativeImageTool({ ...select, settings: { ...select.settings, model: 'changed' } }), { code: 'SKILL_RESULT_UNKNOWN' })
  const legacy = fixture(t)
  legacy.select.store.write('native-thread', { threadId: 'existing-script-thread' })
  assert.equal(selectNativeImageTool(legacy.select), null)
})

for (const metered of [false,true]) test(`metered=${metered}: independent host Images receipts without script injection or duplicate parent delivery`, async t => {
  const { select, rootDir, scope } = fixture(t, 'TASK', 'generate',false,metered)
  const { store } = select
  selectNativeImageTool(select)
  // Fixtures: a separate chat record and one host invocation, plus untrusted script scratch.
  store.write('native-start-attempt', { requestedModel: 'chat-model' })
  store.write('native-final-message', { requestedModel: 'chat-model', usageEvidence: { input_tokens: 7, output_tokens: 3 } })
  const invocationId = '18d66394-3ffb-433d-b860-a39cbcaac0c4'
  const scratch = resolve(store.directory, 'scratch/.provider-usage')
  mkdirSync(scratch, { mode: 0o700 })
  writeFileSync(resolve(scratch, 'a8d66394-3ffb-433d-b860-a39cbcaac0c4-started.json'), '{}', { mode: 0o600 })
  if(metered)store.reserve('native-image-start',{invocationId})
  const prefix = `provider-usage-${invocationId}`
  store.write(`${prefix}-started`, { invocationId, phase: 'STARTED' })
  store.write(`${prefix}-terminal`, { invocationId, phase: 'TERMINAL' })
  const lane = new SkillUsageDelivery({ apiOrigin, rootDir, scope, agentId: scope.agentId, runtimeInstanceId: 'runtime1', getRuntimeHeaders: () => ({}) })
  const phases = []
  lane.request = async (path, method, { observation, phase }) => {
    if (path.endsWith('/usage')) {
      phases.push(`CHAT:${phase}`)
      return { executionId: 'exec', attemptId: hash, revision: phase === 'STARTED' ? '1' : '2', status: 'PENDING_USAGE', costYuan: null }
    }
    assert.equal(path, '/internal/agent/executions/exec/runs/run/provider-usage')
    assert.equal(method, 'POST')
    assert.equal(observation.invocationId, invocationId)
    phases.push(observation.phase)
    return { executionId: 'exec', attemptId: hash, revision: observation.phase === 'STARTED' ? '1' : '2', status: 'PENDING_USAGE', costYuan: null }
  }
  for (let i = 0; i < 3; i++) {
    lane.pendingCommands()
    assert.deepEqual(await lane.deliverPendingUsage(false), [])
  }
  assert.deepEqual(phases, metered?['STARTED','TERMINAL']:['CHAT:STARTED', 'STARTED', 'CHAT:TERMINAL', 'TERMINAL'])
})

function directFixture(t, operation = 'images.generate', file = false) {
  const { select, configReadback, rootDir, scope } = fixture(t, 'TASK', file ? 'edit' : 'generate', false, false, 'arbitrary-name')
  const command = parseSkillCommand({ ...select.command, toolPolicyRef: NATIVE_CAPABILITY_POLICY,
    parameters: { mode: 'capability', operation, ...(file ? {input:'file'} : {}), text: 'a bird' } })
  const store = new SkillExecutionStore({ rootDirectory: resolve(rootDir, 'direct'), scope: { ...scope, apiOrigin }, command })
  const request = { command, store, entries: select.entries, inputs: [], checkActive() {}, mayStartTurn: true }
  const calls = []
  const context = { settings: select.settings, chatProvider: select.chatProvider, configReadback, subjectHome: rootDir,
    async fetchFn(url, options) {
      calls.push([url, JSON.parse(options.body)])
      const response = new Response(JSON.stringify({ usage: { total_tokens: 7 }, data: [{ b64_json: png.toString('base64') }] }),
        { headers: { 'Content-Type': 'application/json' } })
      Object.defineProperty(response, 'url', { value: url })
      return response
    } }
  return { request, context, calls }
}
test('direct fixed TASK: one verified provider file, usage, no model turn, no replay', async t => {
  const { request, context, calls } = directFixture(t)
  const result = await runDirectCapability(request, context)
  assert.equal(result.result.artifacts[0].sha256, skillHash(png))
  const { store } = request
  assert.equal(store.read('native-thread'), null)
  assert.equal(store.read('native-turn'), null)
  const { invocationId } = store.read('native-image-start')
  assert.equal(store.read(`provider-usage-${invocationId}-terminal`).evidence.usage.total_tokens, 7)
  assert.deepEqual(store.loadResult(), result)
  await assert.rejects(runDirectCapability(request, context))
  assert.deepEqual(calls, [['https://gateway.example/v1/images/generations', { model:'image-model', prompt:'a bird', n:1, output_format:'png' }]])
})
test('direct order never retries an ambiguous provider call or accepts arbitrary authority', async t => {
  const { request, context, calls } = directFixture(t)
  const { command } = request
  for (const change of [{ inputRefs: ['other'] }, { parameters: { ...command.parameters, url:'https://example.org' } },
      { scope: { ...command.scope, kind:'PRIVATE', taskId:null } }, { usageMode:'RESPONSE_V2', captureProtocol:'METERED_CAPTURE_V2' }])
    assert.throws(() => parseSkillCommand({ ...command,...change }))
  await assert.rejects(runDirectCapability({ ...request, mayStartTurn:false }, context))
  await assert.rejects(runDirectCapability(request, { ...context, settings:null }))
  await assert.rejects(runDirectCapability(request, { ...context, fetchFn: async () => { calls.push('lost'); throw new Error() } }))
  await assert.rejects(runDirectCapability(request, context))
  assert.deepEqual(calls, ['lost'])
  assert.equal(request.store.loadResult(), null)
})
test('direct request cannot change the granted operation or start after cancellation', async t => {
  const other = directFixture(t, 'images.edit')
  await assert.rejects(runDirectCapability(other.request, other.context))
  assert.deepEqual(other.calls, [])
  const {request, context, calls} = directFixture(t)
  await assert.rejects(runDirectCapability({...request,signal:AbortSignal.abort()}, context), {code:'SKILL_LEASE_UNCERTAIN'})
  assert.deepEqual(calls, [])
  assert.equal(request.store.read('native-image-start'), null)
})

test('direct file: exactly one frozen source, no substitution, no fallback or repeat', async t => {
  const {request, context, calls} = directFixture(t, 'images.edit', true)
  const {store, command} = request
  for (const inputRefs of [[], ['image1','image2']]) assert.throws(() => parseSkillCommand({...command, inputRefs}))
  const input = {inputRef:'image1', contentMimeType:'image/png', byteLength:String(png.length), sha256:skillHash(png)}
  store.write('inputs-snapshot', {schemaVersion:1, inputs:[input]})
  await store.materializeInput(input, async () => [png], () => {})
  for (const inputs of [[], [{...input,inputRef:'other'}]]) await assert.rejects(runDirectCapability({...request,inputs},context))
  assert.equal(calls.length,0)
  request.inputs = [input]
  await runDirectCapability(request,context)
  await assert.rejects(runDirectCapability(request,context))
  assert.deepEqual(calls, [['https://gateway.example/v1/images/edits', { model:'image-model', prompt:'a bird', n:1, output_format:'png',
    images:[{image_url:`data:image/png;base64,${png.toString('base64')}`}] }]])
  assert.equal(store.read('native-turn'),null)
})
test('concurrent direct orders isolate stores and settle each invocation once', async t => {
  const jobs = Array.from({length:8}, () => directFixture(t))
  const results = await Promise.all(jobs.map(({request,context}) => runDirectCapability(request,context)))
  assert.equal(new Set(jobs.map(({request})=>request.store.read('native-image-start').invocationId)).size,8)
  for (const [i,{request,calls}] of jobs.entries()) {
    assert.equal(calls.length,1)
    assert.deepEqual(request.store.loadResult(),results[i])
  }
})

test('a pinned async direct adapter propagates suspension, then only looks up the original operation', async t => {
  const { imageAdapter } = await import('../native-image-adapter.mjs')
  const { SkillEffects, EffectSuspended } = await import('../skill-execution-store.mjs')
  const { request, context, calls } = directFixture(t)
  let submitted = 0, queried = 0, remote
  // Fixture uses the existing pinned capability, without changing the production registry.
  assert.equal(imageAdapter.asyncDirect, undefined)
  t.after(() => { delete imageAdapter.asyncDirect })
  imageAdapter.asyncDirect = async () => ({ bindingSha256: 'a'.repeat(64),
    async submit() { submitted++; return {status:'PENDING',providerRequestId:'job1',resumeAfterSeconds:10} },
    async lookup(id) { queried++; assert.equal(id,'job1'); return {status:'SUCCEEDED',providerRequestId:id,bytes:png} } })
  const effects = resume => new SkillEffects({ store:request.store, checkLease() {}, resume, mayStart:()=>!resume,
    start:async () => ({schemaVersion:1,disposition:'NEW',status:'START_RECORDED',providerRequestId:null,resultDigest:null}),
    report:async (id, body) => {
      remote = {status:body.status,providerRequestId:body.providerRequestId,effectSha256:body.effectDigest,bindingRevision:null,resumeAt:Date.now()-1}
      return {schemaVersion:1,disposition:'KNOWN',status:body.status,providerRequestId:body.providerRequestId,resultDigest:body.resultDigest}
    } })
  await assert.rejects(runDirectCapability({...request,effects:effects(null)},context), EffectSuspended)
  assert.equal(request.store.loadResult(), null)
  const result = await runDirectCapability({...request,mayStartTurn:false,effects:effects({allowedWork:['QUERY_EFFECT'],effects:{direct:remote}})},context)
  assert.equal(result.result.artifacts[0].sha256,skillHash(png)); assert.equal(submitted,1); assert.equal(queried,1); assert.equal(calls.length,0)
})

test('direct host job: real private socket, durable result across host restart, checked streaming without publish', async t => {
  const {spawn} = await import('node:child_process')
  const {once} = await import('node:events')
  const {fileURLToPath} = await import('node:url')
  const {unlinkSync,existsSync} = await import('node:fs')
  const {SkillEffects,EffectSuspended} = await import('../skill-execution-store.mjs')
  const {local} = await import('../native-message.mjs')
  const {rootDir,select,scope} = fixture(t,'TASK','generate',false,false,'fixture-render')
  const socket = resolve(rootDir,'worker.sock')
  const start = async () => {
    if (existsSync(socket)) unlinkSync(socket)
    const p = spawn('/usr/bin/python3',['-IB',fileURLToPath(new URL('../../../tests/host_job_fixture.py',import.meta.url)),rootDir],{stdio:['ignore','pipe','inherit']})
    t.after(()=>p.kill())
    assert.equal(String((await Promise.race([once(p.stdout,'data'),once(p,'exit')]))[0]).trim(),'ready')
    return p
  }
  const first = await start()
  const operation = 'media.render', text = 'fixture-bytes', mime = 'application/octet-stream'
  const command = parseSkillCommand({...select.command,toolPolicyRef:NATIVE_CAPABILITY_POLICY,
    parameters:{mode:'capability',operation,text},outputs:{...select.command.outputs,mimeTypes:[mime]}})
  const store = new SkillExecutionStore({rootDirectory:resolve(rootDir,'async'),scope:{...scope,apiOrigin},command})
  const jobGrant = {operation, socket, mime, installationId:'installation1',packageSha256:hash,
    destinationSha256:'b'.repeat(64),maxBytes:200000,until:Date.now()+90000}
  let remote, starts = 0
  const invoke = (grant,resume) => runDirectCapability({command,store,entries:select.entries,inputs:[],checkActive(){},
    signal:AbortSignal.timeout(6000),mayStartTurn:!resume,effects:new SkillEffects({store,resume,checkLease(){},mayStart:()=>!resume,
      start:async()=>{starts++;return {schemaVersion:1,disposition:'NEW',status:'START_RECORDED',providerRequestId:null,resultDigest:null}},
      report:async (_,body)=>{
        remote={status:body.status,providerRequestId:body.providerRequestId,effectSha256:body.effectDigest,bindingRevision:null,resumeAt:Date.now()-1}
        return {schemaVersion:1,disposition:'KNOWN',status:body.status,providerRequestId:body.providerRequestId,resultDigest:body.resultDigest}
      }})},{jobGrant:grant})
  await assert.rejects(invoke({...jobGrant,packageSha256:'c'.repeat(64)},null),/NATIVE_EXECUTION_TURN_FAILED/)
  assert.equal(starts,0)
  await assert.rejects(invoke(jobGrant,null),EffectSuspended)
  const job = {operation,providerRequestId:remote.providerRequestId,destinationSha256:jobGrant.destinationSha256}
  const signal = AbortSignal.timeout(5000)
  for(let i=0;i<100;i++) {
    if ((await local(socket,'jobs/lookup',job,signal)).status==='SUCCEEDED') break
    await new Promise(r=>setTimeout(r,10))
  }
  assert.equal((await local(socket,'jobs/submit',{...job,text},signal)).status,'SUCCEEDED')
  await assert.rejects(local(socket,'jobs/submit',{...job,text:'different'},signal))
  await assert.rejects(local(socket,'jobs/lookup',{...job,destinationSha256:hash},signal))
  const stopped=once(first,'exit');first.kill();await stopped;await start()
  const resume={allowedWork:['QUERY_EFFECT'],effects:{direct:remote}}
  await assert.rejects(invoke({...jobGrant,until:jobGrant.until+1},resume),/SKILL_EFFECT_CONFLICT/)
  const result = await invoke(jobGrant,resume)
  assert.equal(result.result.artifacts[0].sha256,skillHash(text.repeat(8192)))
  assert.equal(starts,1);assert.equal(existsSync(resolve(rootDir,job.providerRequestId,'submit.json')),false)
})
