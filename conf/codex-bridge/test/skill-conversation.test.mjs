import { beginProviderUsage } from '../../skills/native-image/scripts/provider-usage.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { NativeConversationWakeup } from '../native-conversation-wakeup.mjs'
import { SkillConversationLane, SkillExecutionSlots, parseSkillInputSnapshot, validateCommittedSkillResult, skillCommandFromWire } from '../skill-conversation.mjs'
import { skillDigest, skillHash, skillCanonicalJson } from '../skill-executor.mjs'
import { SkillExecutionStore } from '../skill-execution-store.mjs'
import { skillConversationHttpScope } from '../../cyf-agent-runtime-v1/lib/runtime-client.mjs'
const partial = async (promise, code, processed = 0, executionId = 'pwe_1') => {
  const report = await promise
  assert.deepEqual(report, { status: 'PARTIAL', processed, deferred: 0, executionErrors: [{ executionId, code }] })
  return report
}
const scope = { tenantId: 'tenant', clientId: 'client', ownerJiacn: 'owner', agentId: 'agent' }
const command = () => ({ executionProtocolVersion: 6, executionId: 'pwe_1', runId: 'run', scope: { kind: 'TASK', taskId: 'task', conversationId: 'conversation', conversationGeneration: '1' }, commandId: 'cmd', messageId: 'msg',
  skills: [], toolPolicyRef: 'NATIVE_LOCAL_FILES_V1',
  snapshotDigest: 'c'.repeat(64), parameters: {}, instruction: '分析资料', inputRefs: [], outputs: { dataSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false }, mimeTypes: ['text/plain'], multiple: false, artifactsRequired: false } })
const wireCommand = ({ snapshotDigest, ...command }) => ({ ...command, snapshotSha256: snapshotDigest })
const headers = () => ({ Authorization: `AgentRuntime rts1_${'0'.repeat(64)}`, 'X-Agent-Id': 'agent', 'X-Agent-Installation-Id': 'installation', 'X-Agent-Host-Id': 'host', 'X-Agent-Runtime-Id': 'runtime', 'X-Agent-Session-Generation': '1' })
const response = (url, value, status = 200, headers = {}) => {
  const reply = new Response(JSON.stringify({ protocolVersion: 1, requestId: 'skill-test', code: 'E0', msg: 'ok', data: value }), { status, headers: { 'content-type': 'application/json', 'x-request-id': 'skill-test', ...headers } }); Object.defineProperty(reply, 'url', { value: url.href }); return reply
}
const fixture = (t, displayName, inspectStore) => {
  const root = mkdtempSync(resolve(tmpdir(), 'skill-lane-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const c = command(), calls = [], uploadedNames = [], effects = new Map(); let modelCalls = 0, serverManifest = null, loseCommit = false, loseStage = false, inboxEmpty = false, corruptDigest = false
  const descriptor = { manifest: { runner: 'native-model', parametersSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false }, inputs: { minItems: 0, maxItems: 32, acceptedMimeTypes: ['text/plain'] }, outputs: c.outputs } }
  const lease = () => ({ executionId: c.executionId, version: '9007199254740993', token: '00000000-0000-0000-0000-000000000001', expiresAt: Date.now() + 600000 })
  // Transport test double, not engine/model acceptance evidence. Native engine
  // acceptance/reconciliation is tested separately by native-execution tests.
  const runNative = async ({ store }) => {
    if (effects.has('native-model')) throw Object.assign(new Error('acceptance unknown'), { code: 'SKILL_RESULT_UNKNOWN' })
    modelCalls++
    const artifacts = []
    if (c.outputs.artifactsRequired) {
      const bytes = Buffer.from('真实正文'); store.writeBlob('output_1', bytes); inspectStore?.(store, bytes)
      artifacts.push({ ...(displayName ? { displayName } : {}), outputId: 'output_1', contentMimeType: 'text/plain', sha256: skillHash(bytes), byteLength: String(bytes.length) })
    }
    return store.persistNativeResult({ data: { summary: '由模型实际返回' }, artifacts, inputReceipts: [], effectDependencies: [] })
  }
  const fetchFn = async (url, opts) => {
    assert.equal(opts.redirect, 'error'); assert.equal(opts.headers['X-Agent-Id'], 'agent'); assert.equal(Object.hasOwn(opts.headers, 'x-api-key'), false)
    calls.push(url.pathname); const body = opts.body instanceof FormData ? opts.body : opts.body ? JSON.parse(opts.body) : null
    if (url.pathname.endsWith('/commands')) return response(url, { items: inboxEmpty ? [] : [wireCommand(c)] })
    if (url.pathname.endsWith('/lease') || url.pathname.endsWith('/lease/renew')) return response(url, lease())
    if (url.pathname.endsWith('/resume')) return response(url, { lease: lease(), resultManifest: serverManifest, phase: serverManifest ? 'ARCHIVING' : 'RUNNING', allowedWork: serverManifest ? ['STAGE_OUTPUTS', 'COMMIT_RESULT', 'PROJECT_RESULT'] : ['EXECUTE'] })
    if (url.pathname.endsWith('/inputs')) return response(url, { schemaVersion: 6, executionId: c.executionId, leaseVersion: '9007199254740993', snapshotSha256: c.snapshotDigest, noReferencedMaterials: true, inputs: [] })
    if (/\/outputs\/[^/]+\/content$/.test(url.pathname)) {
      uploadedNames.push(body.get('file').name)
      const bytes = Buffer.from(await body.get('file').arrayBuffer()); assert.equal(body.get('sha256'), skillHash(bytes)); assert.equal(body.get('byteLength'), String(bytes.length)); assert.equal(body.has('length'), false)
      if (loseStage) { loseStage = false; throw Object.assign(new Error('stage reply lost'), { code: 'ECONNRESET' }) }
      return response(url, { outputId: 'output_1', sha256: skillHash(bytes), byteLength: String(bytes.length), state: 'STAGED' }, 201)
    }
    if (url.pathname.includes('/result-commits/')) {
      assert.deepEqual(Object.keys(body).sort(), ['artifacts', 'data', 'effectDependencies', 'fence', 'inputReceipts', 'snapshotSha256'])
      for (const artifact of body.artifacts) { assert.deepEqual(Object.keys(artifact).sort(), ['byteLength', 'outputId', 'sha256']); assert.equal(typeof artifact.byteLength, 'string') }
      const preimage = { schemaVersion: 2, data: body.data, effectDependencies: body.effectDependencies, artifacts: body.artifacts.map(item => ({ ...item, byteLength: Number(item.byteLength) })), inputReceipts: body.inputReceipts }
      serverManifest = { ...preimage, resultDigest: skillDigest(preimage), manifestId: url.pathname.split('/').at(-1) }
      if (loseCommit) { loseCommit = false; throw Object.assign(new Error('commit response lost'), { code: 'ECONNRESET' }) }
      return response(url, { manifestId: url.pathname.split('/').at(-1), state: 'RESULT_COMMITTED', phase: 'ARCHIVING', resultSha256: corruptDigest ? '0'.repeat(64) : serverManifest.resultDigest })
    }
    throw new Error(`unexpected path: ${url.pathname}`)
  }
  const options = { apiOrigin: 'https://api.example.test', rootDir: root, scope, agentId: 'agent', runtimeInstanceId: 'runtime', getRuntimeHeaders: headers, fetchFn,
    registry: { requireExact: async () => ({ descriptor, binding: null }) }, runNative, runners: new Map() }
  return { c, calls, uploadedNames, effects, options, lane: new SkillConversationLane(options), descriptor, modelCalls: () => modelCalls,
    loseCommit: () => { loseCommit = true }, loseStage: () => { loseStage = true }, emptyInbox: () => { inboxEmpty = true }, corruptDigest: () => { corruptDigest = true },
    serverManifest: () => serverManifest }
}
test('task activity is a scoped display-only POST route', () => {
  const endpoint=new URL('https://example.test/internal/agent/executions/e/runs/r/activity')
  assert.equal(skillConversationHttpScope(endpoint,{method:'POST'}),true)
  for(const method of ['GET','PUT','DELETE'])assert.equal(skillConversationHttpScope(endpoint,{method}),false)
  for(const suffix of ['?x=1','/extra','#x'])assert.equal(skillConversationHttpScope(new URL(endpoint+suffix),{method:'POST'}),false)
})

test('protocol6 empty-skill transport commits data without legacy effects or output-commit', async t => {
  const f = fixture(t); assert.deepEqual(await f.lane.poll(), { status: 'PROGRESSED', processed: 1, deferred: 0, executionErrors: [] }); assert.equal(f.modelCalls(), 1)
  assert.ok(f.calls.some(path => path.includes('/result-commits/'))); assert.ok(!f.calls.some(path => /consent|provider-start|output-commits/.test(path)))
  assert.equal(f.effects.size, 0)
})
test('lost final response reads back the identical committed result without a second write or model call', async t => {
  const f = fixture(t); f.loseCommit(); await f.lane.poll(); assert.equal(f.modelCalls(), 1)
  assert.equal(f.calls.filter(path => path.endsWith('/resume')).length, 1)
  assert.equal(f.calls.filter(path => path.includes('/result-commits/')).length, 1)
})
test('stage uncertainty resumes from saved manifest after reconstruction, same output/hash and no model repeat', async t => {
  const f = fixture(t); f.c.outputs.artifactsRequired = true; f.loseStage()
  await partial(f.lane.poll(), 'SKILL_TRANSPORT_UNKNOWN'); assert.equal(f.modelCalls(), 1)
  await new SkillConversationLane(f.options).poll(); assert.equal(f.modelCalls(), 1)
  assert.equal(f.calls.filter(path => path.endsWith('/outputs/output_1/content')).length, 2)
})
test('native UNKNOWN is returned without falsely committing or claiming completion', async t => {
  const f = fixture(t); f.effects.set('native-model', { status: 'START_RECORDED' })
  await partial(f.lane.poll(), 'SKILL_RESULT_UNKNOWN'); assert.equal(f.modelCalls(), 0)
})
test('retired private dispatch and receipt routes are not forwarded', () => {
  const url = new URL('https://api.example.test/internal/agent/executions/e/runs/r/tool-calls/call_1')
  assert.equal(skillConversationHttpScope(url, {method: 'POST', headers: {'Idempotency-Key':'call_1'}}), false)
  assert.equal(skillConversationHttpScope(url, {method: 'GET'}), false)
  for (const options of [{method:'PUT'}, {method:'POST'}, {method:'POST',headers:{'Idempotency-Key':'call_2'}}, {method:'GET',body:'{}'}])
    assert.equal(skillConversationHttpScope(url, options), false)
  for (const suffix of ['?actor=other', '/extra', '%2falias'])
    assert.equal(skillConversationHttpScope(new URL(url.href+suffix), {method:'GET'}), false)
})
test('exact native conversation routes reject legacy writes, wildcard routes and encoded aliases', () => {
  const url = path => new URL(path, 'https://api.example.test')
  for (const path of ['effects/generate/start', 'effects/generate/result', 'resume', 'result-commits/manifest_1', 'inputs/input_1/content'])
    assert.equal(skillConversationHttpScope(url(`/internal/agent/executions/e/runs/r/${path}`), { method: 'POST' }), true, path)
  for (const path of ['provider-start', 'controlled-image-v3-start', 'output-commits/manifest1', 'effects/generate/delete', 'anything', 'inputs/%69nput_1/content'])
    assert.equal(skillConversationHttpScope(url(`/internal/agent/executions/e/runs/r/${path}`), { method: 'POST' }), false, path)
  assert.equal(skillConversationHttpScope(url('/internal/agent/executions/controlled-image-v3-commands'), { method: 'GET' }), false)
  assert.equal(skillConversationHttpScope(url('/internal/agent/executions/commands?token=x'), { method: 'GET' }), false)
})

test('committed server envelope resumes without local blob/staging or a runnable dependency', async t => {
  const f = fixture(t); f.c.outputs.artifactsRequired = true; await f.lane.poll()
  f.options.runners.clear()
  // Inbox is deliberate redelivery; retained server truth is authoritative.
  await new SkillConversationLane(f.options).poll()
  assert.equal(f.modelCalls(), 1)
  assert.equal(f.calls.filter(path => path.endsWith('/outputs/output_1/content')).length, 1)
  assert.equal(f.calls.filter(path => path.includes('/result-commits/')).length, 1)
})
test('reconstruction resumes saved command even when server inbox only lists QUEUED work', async t => {
  const f = fixture(t); f.c.outputs.artifactsRequired = true; f.loseStage()
  await partial(f.lane.poll(), 'SKILL_TRANSPORT_UNKNOWN')
  f.emptyInbox(); await new SkillConversationLane(f.options).poll()
  assert.equal(f.modelCalls(), 1)
  assert.equal(f.calls.filter(path => path.endsWith('/outputs/output_1/content')).length, 2)
})
test('syntactically valid but incorrect result digest is not a commit receipt', async t => {
  const f = fixture(t); f.corruptDigest()
  await partial(f.lane.poll(), 'SKILL_COMMIT_UNCONFIRMED')
})
test('frozen §6 source kinds/identities and safe Java lengths preserve MIME/hash; absence is explicit', () => {
  const c = command(); c.inputRefs = ['input_1']
  const input = { inputRef: 'input_1', sourceKind: 'TASK_LINKED_WORKSPACE_VERSION', sourceIdentity: { fileId: 'f', version: 1, purpose: 'INPUT' }, contentMimeType: 'text/plain', byteLength: '4', sha256: 'a'.repeat(64) }
  const envelope = { schemaVersion: 6, executionId: c.executionId, leaseVersion: '9007199254740993', snapshotSha256: c.snapshotDigest, noReferencedMaterials: false, inputs: [input] }
  assert.deepEqual(parseSkillInputSnapshot(envelope, c, { version: '9007199254740993' })[0], { ...input, byteLength: '4' })
  for (const patch of [{ sourceKind: 'URL' }, { byteLength: Number.MAX_SAFE_INTEGER + 1 }, { byteLength: '-1' }, { sourceIdentity: null }])
    assert.throws(() => parseSkillInputSnapshot({ ...envelope, inputs: [{ ...input, ...patch }] }, c, { version: '9007199254740993' }), /SNAPSHOT_INVALID/)
  assert.throws(() => parseSkillInputSnapshot({ ...envelope, noReferencedMaterials: true }, c, { version: '9007199254740993' }), /SNAPSHOT_INVALID/)
})

test('only the real committed receipt permits execution-owned carrier adapter release', async t => {
  const f = fixture(t); const released = []
  f.options.onCommitted = (command, receipt) => { released.push([command.executionId, receipt.state]) }
  f.loseCommit(); await new SkillConversationLane(f.options).poll()
  assert.deepEqual(released, [['pwe_1', 'RESULT_COMMITTED']])
  const missing = fixture(t); let unsafeRelease = 0
  missing.options.onCommitted = () => { unsafeRelease++ }; missing.corruptDigest()
  await partial(new SkillConversationLane(missing.options).poll(), 'SKILL_COMMIT_UNCONFIRMED')
  assert.equal(unsafeRelease, 0)
})

test('a pending UNKNOWN retains its error but does not starve unrelated next inbox execution', async t => {
  const first = fixture(t), second = fixture(t)
  first.effects.set('native-model', { status: 'START_RECORDED' })
  await partial(first.lane.poll(), 'SKILL_RESULT_UNKNOWN')
  second.c.executionId = 'pwe_2'; second.c.runId = 'run_2'; second.c.commandId = 'cmd_2'; second.c.messageId = 'msg_2'
  let now = 0
  const options = { ...first.options, now: () => now, random: () => 1, runNative: request => (request.command.executionId === first.c.executionId ? first.options : second.options).runNative(request), fetchFn: async (url, opts) => {
    if (url.pathname.endsWith('/commands')) return response(url, { items: [wireCommand(second.c)] })
    return (url.pathname.includes('/runs/run_2/') ? second.options : first.options).fetchFn(url, opts)
  } }
  const lane = new SkillConversationLane(options)
  for (let attempt = 0; attempt < 2; attempt++) {
    now += 300000
    await partial(lane.poll(), 'SKILL_RESULT_UNKNOWN', 1, first.c.executionId)
  }
  assert.equal(first.modelCalls(), 0); assert.equal(second.modelCalls(), 1)
  assert.equal(second.calls.filter(path => path.includes('/result-commits/')).length, 1)
  // A saved pre-management command has no binding. Never fabricate one or replay it.
  const store = new SkillExecutionStore({ rootDirectory: first.lane.root, scope: { ...scope, apiOrigin: first.lane.origin }, command: first.c })
  const legacy = JSON.parse(readFileSync(store.path('command'), 'utf8')); legacy.executionProtocolVersion = 4
  writeFileSync(store.path('command'), JSON.stringify(legacy)); const before = readFileSync(store.path('command'))
  await partial(lane.poll(), 'SKILL_COMMAND_INVALID', 1, first.c.executionId)
  assert.deepEqual(readFileSync(store.path('command')), before)
  assert.equal(first.modelCalls(), 0); assert.equal(second.modelCalls(), 1)
})

test('shared store or session failures immediately halt poll instead of crossing the security boundary', async t => {
  for (const code of ['SKILL_SESSION_CHANGED', 'SKILL_STORE_UNSAFE', 'SKILL_STORE_IDENTITY_CONFLICT']) {
    const f = fixture(t), calls = [], original = Object.assign(new Error(code), { code, cause: new Error('actual cause') })
    const second = { ...command(), executionId: 'pwe_2', runId: 'run_2' };
    f.lane.fetch = async url => response(url, { items: [wireCommand(f.c), wireCommand(second)] })
    f.lane.process = async command => { calls.push(command.executionId); throw original }
    await assert.rejects(f.lane.poll(), error => error === original)
    assert.deepEqual(calls, ['pwe_1']); assert.equal(f.lane.active, false)
  }
})

test('isolated poll failures report scoped codes without leaking provider response data', async t => {
  const f = fixture(t), cause = Object.assign(new Error('private provider response'), { code: 'ECONNRESET' })
  const original = Object.assign(new Error('SKILL_TRANSPORT_UNKNOWN'), { code: 'SKILL_TRANSPORT_UNKNOWN', cause })
  f.lane.process = async () => { throw original }
  const report = await partial(f.lane.poll(), 'SKILL_TRANSPORT_UNKNOWN')
  assert.equal(JSON.stringify(report).includes('private provider response'), false)
  assert.equal(original.cause, cause)
  assert.equal(f.lane.active, false)
})


test('native local-file committed results bind receipts without legacy runner identity', () => {
  const c = command(); c.inputRefs = ['input_1']
  const preimage = { schemaVersion: 2, effectDependencies: [], data: { summary: '实际持久结果' }, artifacts: [], inputReceipts: [{ inputRef: 'input_1', sha256: 'd'.repeat(64), carrier: 'local-file', delivery: 'DELIVERED' }] }
  const digest = skillDigest(preimage), manifest = { ...preimage, resultDigest: digest, manifestId: `manifest_${digest}` }
  assert.equal(validateCommittedSkillResult(manifest, c, null, 'ARCHIVING').state, 'RESULT_COMMITTED')
  assert.throws(() => validateCommittedSkillResult({ ...manifest, inputReceipts: [{ ...preimage.inputReceipts[0], inputRef: 'foreign' }] }, c, null, 'ARCHIVING'), /SKILL_RESULT_INPUT_RECEIPT_INVALID/)
})

test('numeric, noncanonical and overflowing public lease versions fail before executor work', async t => {
  for (const version of [1, '01', '0', '-1', '9223372036854775808']) {
    const f = fixture(t)
    const fetchFn = async (url, opts) => {
      const reply = await f.options.fetchFn(url, opts)
      if (!url.pathname.endsWith('/lease')) return reply
      const wire = await reply.json()
      return response(url, { ...wire.data, version })
    }
    await partial(new SkillConversationLane({ ...f.options, fetchFn }).poll(), 'SKILL_LEASE_UNCERTAIN')
    assert.equal(f.modelCalls(), 0)
  }
})

test('current native session header generation preserves all positive int64 values', async () => {
  const { nativeSessionHeaders, nativePositiveLong } = await import('../conversation-native.mjs')
  for (const generation of ['9007199254740993', '9223372036854775807']) {
    assert.equal(nativeSessionHeaders({ ...headers(), 'X-Agent-Session-Generation': generation }, 'agent', 'runtime')['X-Agent-Session-Generation'], generation)
  }
  for (const generation of ['01', '0', '-1', '9223372036854775808', 1, null]) assert.equal(nativePositiveLong(generation), false)
})

test('public command projection keeps private checkpoint hash preimage byte-for-byte', t => {
  const original = command(), bytes = JSON.stringify(original), digest = skillDigest(original)
  const publicCommand = wireCommand(original), publicBytes = JSON.stringify(publicCommand)
  const projected = skillCommandFromWire(publicCommand)
  // Check the actual checkpoint encoder, not irrelevant JavaScript insertion order.
  assert.equal(skillCanonicalJson(projected), skillCanonicalJson(original))
  assert.equal(JSON.stringify(original), bytes)
  const root = mkdtempSync(resolve(tmpdir(), 'skill-wire-checkpoint-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const saved = new SkillExecutionStore({ rootDirectory: root, scope, command: original })
  const prior = readFileSync(saved.path('command'))
  new SkillExecutionStore({ rootDirectory: root, scope, command: projected })
  assert.deepEqual(readFileSync(saved.path('command')), prior)
  assert.equal(skillDigest(projected), digest)
  assert.equal(JSON.stringify(publicCommand), publicBytes)
  assert.throws(() => skillCommandFromWire(original), /SKILL_COMMAND_INVALID/)
  assert.throws(() => skillCommandFromWire({ ...publicCommand, snapshotDigest: original.snapshotDigest }), /SKILL_COMMAND_INVALID/)
})


test('UNKNOWN defers only its execution, avoids heavy process calls and resumes after exponential backoff', async t => {
  const f = fixture(t); let now = 0, calls = 0, recover = false
  const lane = new SkillConversationLane({ ...f.options, now: () => now, random: () => 1 })
  lane.process = async () => { calls++; if (!recover) throw Object.assign(new Error('unknown'), { code: 'SKILL_RESULT_UNKNOWN' }) }
  await partial(lane.poll(), 'SKILL_RESULT_UNKNOWN')
  for (now = 3000; now < 15000; now += 3000) assert.deepEqual(await lane.poll(), { status: 'DEFERRED', processed: 0, deferred: 1, executionErrors: [] })
  assert.equal(calls, 1)
  await partial(lane.poll(), 'SKILL_RESULT_UNKNOWN'); assert.equal(calls, 2)
  now = 44999; assert.deepEqual(await lane.poll(), { status: 'DEFERRED', processed: 0, deferred: 1, executionErrors: [] })
  now = 45000; recover = true; assert.deepEqual(await lane.poll(), { status: 'PROGRESSED', processed: 1, deferred: 0, executionErrors: [] })
  assert.equal(lane.unknownRetries.size, 0)
  assert.equal(f.modelCalls(), 0)
})
test('UNKNOWN delay is bounded without a deadline; unrelated commands continue during cooldown', async t => {
  const f = fixture(t); let now = 0; const visited = []
  const lane = new SkillConversationLane({ ...f.options, now: () => now, random: () => 0 })
  const other = { ...structuredClone(f.c), executionId: 'pwe_2', runId: 'run_2' };
  lane.fetch = async url => response(url, { items: [wireCommand(f.c), wireCommand(other)] })
  lane.process = async c => { visited.push(c.executionId); if (c.executionId === f.c.executionId) throw Object.assign(new Error('unknown'), { code: 'SKILL_RESULT_UNKNOWN' }) }
  await partial(lane.poll(), 'SKILL_RESULT_UNKNOWN', 1)
  visited.length = 0; assert.deepEqual(await lane.poll(), { status: 'PROGRESSED', processed: 1, deferred: 1, executionErrors: [] }); assert.deepEqual(visited, ['pwe_2'])
  for (let i = 0; i < 12; i++) {
    const retry = lane.unknownRetries.get(f.c.executionId)
    assert.ok(retry.nextAt - now >= 12000 && retry.nextAt - now <= 300000)
    now = retry.nextAt; await partial(lane.poll(), 'SKILL_RESULT_UNKNOWN', 1)
  }
})
test('reconstructing a lane preserves native UNKNOWN despite resetting scheduling delay', async t => {
  const f = fixture(t); f.effects.set('native-model', { status: 'START_RECORDED' })
  await partial(f.lane.poll(), 'SKILL_RESULT_UNKNOWN')
  await partial(new SkillConversationLane(f.options).poll(), 'SKILL_RESULT_UNKNOWN')
  assert.equal(f.modelCalls(), 0)
})
test('changed recoverable failure starts its own backoff and remains explicitly reported', async t => {
  const f = fixture(t); let now = 0, code = 'SKILL_RESULT_UNKNOWN'
  const lane = new SkillConversationLane({ ...f.options, now: () => now, random: () => 1 })
  lane.process = async () => { throw Object.assign(new Error(code), { code }) }
  await partial(lane.poll(), 'SKILL_RESULT_UNKNOWN')
  now = 15000; code = 'SKILL_TRANSPORT_UNKNOWN'
  await partial(lane.poll(), 'SKILL_TRANSPORT_UNKNOWN')
  assert.equal(lane.unknownRetries.get(f.c.executionId).nextAt, 30000)
  assert.equal(lane.unknownRetries.get(f.c.executionId).code, 'SKILL_TRANSPORT_UNKNOWN')
})


test('busy and empty polls report scheduling status without executing work', async t => {
  const f = fixture(t)
  f.lane.active = true
  assert.deepEqual(await f.lane.poll(), { status: 'BUSY', processed: 0, deferred: 0, executionErrors: [] })
  f.lane.active = false
  f.emptyInbox()
  assert.deepEqual(await f.lane.poll(), { status: 'IDLE', processed: 0, deferred: 0, executionErrors: [] })
  assert.equal(f.modelCalls(), 0)
})


test('late legacy inbox commands are rejected without executing them or starving current work', async t => {
  const f = fixture(t); const visited = []
  const legacy = { ...wireCommand(f.c), executionId: 'old_execution', executionProtocolVersion: 4 }
  f.lane.fetch = async url => response(url, { items: [legacy, wireCommand(f.c)] })
  f.lane.process = async c => { visited.push(c.executionId) }
  await partial(f.lane.poll(), 'SKILL_COMMAND_INVALID', 1, 'old_execution')
  assert.deepEqual(visited, [f.c.executionId])
  assert.equal(f.modelCalls(), 0)
})

for (const code of ['NATIVE_EXECUTION_TURN_FAILED', 'NATIVE_EXECUTION_TURN_INTERRUPTED']) {
  test(`confirmed ${code} reports a fenced failure without committing or replaying the model`, async t => {
    const f = fixture(t); let runs = 0, reports = 0, cleaned = 0
    const options = { ...f.options, runNative: async () => { runs++; throw Object.assign(new Error('confirmed engine terminal'), { code }) },
      onFailed: async (_command, receipt) => { cleaned++; assert.equal(receipt.state, 'FAILED') },
      fetchFn: async (url, opts) => {
        if (!url.pathname.endsWith('/failure')) return f.options.fetchFn(url, opts)
        reports++; const body = JSON.parse(opts.body)
        assert.equal(body.code, code); assert.equal(body.fence.version, '9007199254740993')
        return response(url, { executionId: f.c.executionId, scope: f.c.scope, runId: f.c.runId, targetAgentId: 'agent', state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
      } }
    const lane = new SkillConversationLane(options)
    assert.equal((await lane.poll()).status, 'PROGRESSED')
    assert.deepEqual(lane.pendingCommands(), [])
    await new SkillConversationLane(options).poll()
    assert.equal(runs, 1); assert.equal(reports, 1); assert.equal(cleaned, 1)
    assert.equal(f.calls.some(path => path.includes('/result-commits/')), false)
  })
}

test('unreported terminal resumes its authorized lease and reports only the original fact', async t => {
  const f = fixture(t); let runs = 0; const sent = []
  const options = { ...f.options, runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) },
    fetchFn: async (url, opts) => {
      if (!url.pathname.endsWith('/failure')) return f.options.fetchFn(url, opts)
      sent.push(JSON.parse(opts.body))
      if (sent.length === 1) throw new Error('reply lost after commit')
      return response(url, { executionId: f.c.executionId, scope: f.c.scope, runId: f.c.runId, targetAgentId: 'agent', state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
    } }
  await partial(new SkillConversationLane(options).poll(), 'SKILL_TRANSPORT_UNKNOWN')
  await new SkillConversationLane(options).poll()
  assert.equal(runs, 1); assert.deepEqual(sent[0], sent[1])
  assert.equal(f.calls.filter(path => path.endsWith('/lease')).length, 1)
  assert.equal(f.calls.filter(path => path.endsWith('/resume')).length, 1)
})

test('known engine failure with server unresolved effects stays UNKNOWN and never re-enters the model', async t => {
  const f = fixture(t); let runs = 0
  const options = { ...f.options, runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) },
    fetchFn: async (url, opts) => url.pathname.endsWith('/failure')
      ? response(url, { executionId: f.c.executionId, scope: f.c.scope, runId: f.c.runId, targetAgentId: 'agent', state: 'QUEUED', failureCode: null })
      : f.options.fetchFn(url, opts) }
  await partial(new SkillConversationLane(options).poll(), 'SKILL_RESULT_UNKNOWN')
  await partial(new SkillConversationLane(options).poll(), 'SKILL_RESULT_UNKNOWN')
  assert.equal(runs, 1)
})

test('unknown engine or RPC outcomes never become a failure report', async t => {
  for (const code of ['SKILL_RESULT_UNKNOWN', 'NATIVE_EXECUTION_ENGINE_UNAVAILABLE']) {
    const f = fixture(t)
    const options = { ...f.options, runNative: async () => { throw Object.assign(new Error('uncertain'), { code }) },
      fetchFn: async (url, opts) => { assert.equal(url.pathname.endsWith('/failure'), false); return f.options.fetchFn(url, opts) } }
    await partial(new SkillConversationLane(options).poll(), code)
  }
})

test('failure receipt must match the execution and agent before cleanup or terminal persistence', async t => {
  const f = fixture(t); let cleaned = false
  const lane = new SkillConversationLane({ ...f.options,
    runNative: async () => { throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) },
    onFailed: async () => { cleaned = true },
    fetchFn: async (url, opts) => url.pathname.endsWith('/failure')
      ? response(url, { executionId: 'foreign', scope: f.c.scope, runId: f.c.runId, targetAgentId: 'agent', state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
      : f.options.fetchFn(url, opts) })
  await partial(lane.poll(), 'SKILL_FAILURE_UNCONFIRMED')
  assert.equal(cleaned, false); assert.equal(lane.pendingCommands().length, 1)
})

for (const turnFailureCode of ['NATIVE_EXECUTION_TURN_FAILED', null]) {
  test(`new runtime confirms lost failure response with null lease and ${turnFailureCode ?? 'unknown cause'}`, async t => {
    const f = fixture(t); let runs = 0, reports = 0, resumed = 0, cleaned = 0
    const options = { ...f.options,
      runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) },
      onFailed: async (_command, receipt) => { cleaned++; assert.equal(receipt.engineCode, turnFailureCode); assert.equal(receipt.failureCode, null) },
      fetchFn: async (url, opts) => {
        if (url.pathname.endsWith('/failure')) { reports++; throw new Error('reply lost') }
        if (url.pathname.endsWith('/resume')) {
          resumed++; assert.equal(opts.headers['X-Agent-Runtime-Id'], 'runtime-new')
          assert.deepEqual(JSON.parse(opts.body), { executionId: f.c.executionId, snapshotSha256: f.c.snapshotDigest })
          return response(url, { phase: 'FAILED', lease: null, resultManifest: null, allowedWork: [], effects: {}, turnFailureCode })
        }
        return f.options.fetchFn(url, opts)
      } }
    await partial(new SkillConversationLane(options).poll(), 'SKILL_TRANSPORT_UNKNOWN')
    const lane = new SkillConversationLane({ ...options, runtimeInstanceId: 'runtime-new', getRuntimeHeaders: () => ({ ...headers(), 'X-Agent-Runtime-Id': 'runtime-new' }) })
    assert.equal((await lane.poll()).status, 'PROGRESSED')
    assert.equal(runs, 1); assert.equal(reports, 1); assert.equal(resumed, 1); assert.equal(cleaned, 1)
    assert.equal(f.calls.filter(path => path.endsWith('/lease')).length, 1)
    assert.deepEqual(lane.pendingCommands(), [])
  })
}

test('expired old lease is replaced before reporting persisted engine terminal without model replay', async t => {
  const f = fixture(t); let runs = 0; const reports = []
  const nextFence = { version: '9007199254740994', token: '00000000-0000-0000-0000-000000000002' }
  const options = { ...f.options,
    runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_INTERRUPTED' }) },
    fetchFn: async (url, opts) => {
      if (url.pathname.endsWith('/resume')) return response(url, { phase: 'RUNNING', allowedWork: ['EXECUTE'], resultManifest: null,
        turnFailureCode: null, lease: { executionId: f.c.executionId, ...nextFence, expiresAt: Date.now() + 600000 } })
      if (url.pathname.endsWith('/failure')) {
        reports.push(JSON.parse(opts.body))
        if (reports.length === 1) throw new Error('connection lost before server received fact')
        assert.deepEqual(reports[1], { fence: nextFence, code: 'NATIVE_EXECUTION_TURN_INTERRUPTED' })
        return response(url, { executionId: f.c.executionId, scope: f.c.scope, runId: f.c.runId, targetAgentId: 'agent', state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
      }
      return f.options.fetchFn(url, opts)
    } }
  await partial(new SkillConversationLane(options).poll(), 'SKILL_TRANSPORT_UNKNOWN')
  assert.equal((await new SkillConversationLane(options).poll()).status, 'PROGRESSED')
  assert.equal(runs, 1); assert.equal(reports.length, 2)
})

for (const [resume, expected] of [
  [{ phase: 'FAILED', lease: null, allowedWork: [], turnFailureCode: 'NATIVE_EXECUTION_TURN_INTERRUPTED' }, 'SKILL_ENGINE_TERMINAL_INVALID'],
  [{ phase: 'FAILED', lease: null, allowedWork: [], turnFailureCode: 'MADE_UP' }, 'SKILL_RESUME_INVALID'],
  [{ phase: 'RUNNING', lease: null, allowedWork: ['EXECUTE'], turnFailureCode: null }, 'SKILL_LEASE_UNCERTAIN']
]) {
  test(`terminal recovery rejects ${expected} without acquiring a fresh claim`, async t => {
    const f = fixture(t); let runs = 0, reports = 0, cleaned = 0
    const options = { ...f.options,
      runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) },
      onFailed: async () => { cleaned++ },
      fetchFn: async (url, opts) => {
        if (url.pathname.endsWith('/failure')) { reports++; throw new Error('reply lost') }
        if (url.pathname.endsWith('/resume')) return response(url, { resultManifest: null, effects: {}, ...resume })
        return f.options.fetchFn(url, opts)
      } }
    await partial(new SkillConversationLane(options).poll(), 'SKILL_TRANSPORT_UNKNOWN')
    await partial(new SkillConversationLane(options).poll(), expected)
    assert.equal(runs, 1); assert.equal(reports, 1); assert.equal(cleaned, 0)
    assert.equal(f.calls.filter(path => path.endsWith('/lease')).length, 1)
  })
}

test('authoritative unresolved terminal remains UNKNOWN under renewed fence without input or model access', async t => {
  const f = fixture(t); let runs = 0, reports = 0
  const options = { ...f.options,
    runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) },
    fetchFn: async (url, opts) => {
      if (url.pathname.endsWith('/resume')) return response(url, { phase: 'RESULT_UNKNOWN', allowedWork: ['QUERY_EFFECT'], resultManifest: null,
        turnFailureCode: 'NATIVE_EXECUTION_TURN_FAILED', effects: {}, lease: { executionId: f.c.executionId,
          version: '9007199254740994', token: '00000000-0000-0000-0000-000000000002', expiresAt: Date.now() + 600000 } })
      if (url.pathname.endsWith('/failure')) { reports++; return response(url, { executionId: f.c.executionId, scope: f.c.scope,
        runId: f.c.runId, targetAgentId: 'agent', state: 'QUEUED', failureCode: null }) }
      return f.options.fetchFn(url, opts)
    } }
  await partial(new SkillConversationLane(options).poll(), 'SKILL_RESULT_UNKNOWN')
  await partial(new SkillConversationLane(options).poll(), 'SKILL_RESULT_UNKNOWN')
  assert.equal(runs, 1); assert.equal(reports, 2)
  assert.equal(f.calls.filter(path => path.endsWith('/inputs')).length, 1)
})

test('server FAILED resume is authoritative even without a local engine-failure checkpoint', async t => {
  const f = fixture(t); let cleaned = 0
  const store = new SkillExecutionStore({ rootDirectory: resolve(f.options.rootDir, 'skill-runs'), scope: { ...scope, apiOrigin: f.options.apiOrigin }, command: f.c })
  store.write('attempt', { schemaVersion: 1, executionId: f.c.executionId })
  const lane = new SkillConversationLane({ ...f.options,
    onFailed: async () => { cleaned++ },
    fetchFn: async (url, opts) => url.pathname.endsWith('/resume')
      ? response(url, { phase: 'FAILED', lease: null, resultManifest: null, allowedWork: [], effects: {}, turnFailureCode: null })
      : f.options.fetchFn(url, opts) })
  assert.equal((await lane.poll()).status, 'PROGRESSED')
  assert.equal(f.modelCalls(), 0); assert.equal(cleaned, 1)
  assert.equal(f.calls.some(path => /\/(lease|inputs|failure)$/.test(path)), false)
  assert.deepEqual(lane.pendingCommands(), [])
})

test('unavailable skill configuration is scoped to its execution and does not block unrelated inbox work', async t => {
  const f = fixture(t), seen = [], second = { ...command(), executionId: 'pwe_2', runId: 'run_2' }
  f.lane.fetch = async url => response(url, { items: [wireCommand(f.c), wireCommand(second)] })
  f.lane.process = async command => {
    seen.push(command.executionId)
    if (command.executionId === f.c.executionId) throw Object.assign(new Error('NATIVE_SKILL_CONFIG_UNAVAILABLE'), { code: 'NATIVE_SKILL_CONFIG_UNAVAILABLE' })
  }
  await partial(f.lane.poll(), 'NATIVE_SKILL_CONFIG_UNAVAILABLE', 1)
  assert.deepEqual(seen, ['pwe_1', 'pwe_2'])
})

for (const displayName of ['plan.txt', '读书会安排.txt', undefined]) {
  test(`native upload preserves display name across stage recovery: ${displayName || 'legacy fallback'}`, async t => {
    const f = fixture(t, displayName); f.c.outputs.artifactsRequired = true; f.loseStage()
    await partial(f.lane.poll(), 'SKILL_TRANSPORT_UNKNOWN')
    await new SkillConversationLane(f.options).poll()
    assert.deepEqual(f.uploadedNames, [displayName || 'output_1', displayName || 'output_1'])
    assert.equal(f.modelCalls(), 1)
    assert.equal(f.serverManifest().artifacts[0].outputId, 'output_1')
  })
}

test('discovery retains only unresolved IDs and rescans history only on reset', async t => {
  const f = fixture(t)
  await f.lane.poll(); f.emptyInbox()
  assert.deepEqual(f.lane.pendingCommands(), [])
  assert.equal(f.lane.pendingExecutionIds.size, 0)
  const historical = { ...command(), executionId: 'history_1' }
  const store = new SkillExecutionStore({ rootDirectory: f.lane.root, scope: { ...scope, apiOrigin: f.lane.origin }, command: historical })
  const legacy = { ...historical, executionProtocolVersion: 4 }
  writeFileSync(store.path('command'), JSON.stringify(legacy))
  // A newly discovered historical file is not a live inbox or an execution signal.
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(f.lane.pendingCommands(), [])
    assert.deepEqual(f.lane.pendingCommandErrors, [])
  }
  const cold = new SkillConversationLane(f.options)
  assert.deepEqual(cold.pendingCommands(), [])
  assert.equal(cold.pendingCommandErrors[0].executionId, historical.executionId)
  f.lane.resetPendingDiscovery()
  assert.deepEqual(f.lane.pendingCommands(), [])
  assert.equal(f.lane.pendingCommandErrors[0].error.code, 'SKILL_COMMAND_INVALID')
  assert.equal(f.lane.pendingExecutionIds.size, 0)
  assert.deepEqual(f.lane.pendingCommands(), [])
  assert.deepEqual(f.lane.pendingCommandErrors, [])
  assert.equal(f.modelCalls(), 1)
})

test('new inbox work enters an initialized index and resumes uncertainty with an empty inbox', async t => {
  const f = fixture(t); f.c.outputs.artifactsRequired = true
  assert.deepEqual(f.lane.pendingCommands(), [])
  f.loseStage(); await partial(f.lane.poll(), 'SKILL_TRANSPORT_UNKNOWN')
  assert.deepEqual([...f.lane.pendingExecutionIds], [f.c.executionId])
  f.emptyInbox(); assert.equal((await f.lane.poll()).status, 'DEFERRED')
  f.lane.now = () => f.lane.unknownRetries.get(f.c.executionId)?.nextAt ?? Date.now()
  await f.lane.poll()
  assert.equal(f.modelCalls(), 1)
  assert.deepEqual(f.lane.pendingCommands(), [])
  assert.equal(f.lane.pendingExecutionIds.size, 0)
})

test('pending index never caches commands and an unsafe scan cannot publish a partial replacement', async t => {
  const f = fixture(t); f.effects.set('native-model', { status: 'START_RECORDED' })
  await partial(f.lane.poll(), 'SKILL_RESULT_UNKNOWN')
  const store = new SkillExecutionStore({ rootDirectory: f.lane.root, scope: { ...scope, apiOrigin: f.lane.origin }, command: f.c })
  const original = readFileSync(store.path('command'))
  writeFileSync(store.path('command'), JSON.stringify({ ...f.c, executionId: 'different' }))
  assert.throws(() => f.lane.pendingCommands(), /SKILL_STORE_IDENTITY_CONFLICT/)
  assert.deepEqual([...f.lane.pendingExecutionIds], [f.c.executionId])
  writeFileSync(store.path('command'), original)
  assert.equal(f.lane.pendingCommands().length, 1)
  f.emptyInbox()
  const report = await f.lane.poll()
  assert.equal(report.status, 'DEFERRED')
  assert.equal(f.modelCalls(), 0)
})

test('notification mode recovers local uncertainty at its due time without discovering the inbox', async t => {
  const f = fixture(t); f.c.outputs.artifactsRequired = true; f.loseStage()
  await partial(f.lane.poll(), 'SKILL_TRANSPORT_UNKNOWN')
  const inboxCalls = f.calls.filter(path => path.endsWith('/commands')).length
  assert.ok(Number.isFinite(f.lane.nextRecoveryAt()))
  assert.equal((await f.lane.poll({ discover: false })).status, 'DEFERRED')
  const due = f.lane.nextRecoveryAt(); f.lane.now = () => due
  await f.lane.poll({ discover: false })
  assert.equal(f.calls.filter(path => path.endsWith('/commands')).length, inboxCalls)
  assert.equal(f.modelCalls(), 1); assert.equal(f.lane.nextRecoveryAt(), Infinity)
})


test('authority 404 and incompatible retained environment do not cause 3-second heavy recovery or replay', async t => {
  for (const code of ['SKILL_API_RESPONSE_UNCONFIRMED','NATIVE_EXECUTION_RECOVERY_ENVIRONMENT_CHANGED','TYPED_INSPECTION_ENGINE_STATE_BINDING_CONFLICT']) {
    const f=fixture(t);let now=0,calls=0;
    const lane=new SkillConversationLane({...f.options,now:()=>now,random:()=>1});
    lane.process=async()=>{calls++;throw Object.assign(new Error(code),{code});};
    await partial(lane.poll(),code);
    for(now=3000;now<15000;now+=3000)assert.equal((await lane.poll()).deferred,1);
    assert.equal(calls,1);assert.equal(f.modelCalls(),0);
    now=15000;await partial(lane.poll(),code);assert.equal(calls,2);
  }
});

test('unconfirmed HTTP response cancels its body, records status and preserves pending recovery', async t => {
  const f=fixture(t);let cancelled=0
  f.lane.fetch=async(url,opts)=>url.pathname.endsWith('/commands')?f.options.fetchFn(url,opts):
    {status:404,url:url.href,body:{cancel:async()=>{cancelled++}}}
  const report=await f.lane.poll()
  assert.equal(report.executionErrors[0].httpStatus,404);assert.equal(cancelled,1)
  assert.equal(f.modelCalls(),0);assert.deepEqual([...f.lane.pendingExecutionIds],[f.c.executionId])
  assert.equal((await f.lane.poll({discover:false})).status,'DEFERRED');assert.equal(cancelled,1)
})

test('business failure recovery does not copy source-owned usage or replay the native turn', async t => {
  const f = fixture(t); let runs = 0; let reports = 0
  const usageEvidence = { source: 'codex-app-server/thread/tokenUsage/updated', status: 'UNVERIFIED', threadId: 'thread', turnId: 'turn', tokenUsage: { last: { inputTokens: 12 }, total: { inputTokens: 100 } } }
  const nextFence = { version: '9007199254740994', token: '00000000-0000-0000-0000-000000000002' }
  const options = { ...f.options,
    runNative: async () => { runs++; throw Object.assign(new Error('failed'), { code: 'NATIVE_EXECUTION_TURN_FAILED', usageEvidence }) },
    fetchFn: async (url, opts) => {
      if (url.pathname.endsWith('/resume')) return response(url, { phase: 'RESULT_UNKNOWN', allowedWork: ['QUERY_EFFECT'], resultManifest: null,
        turnFailureCode: 'NATIVE_EXECUTION_TURN_FAILED', lease: { executionId: f.c.executionId, ...nextFence, expiresAt: Date.now() + 600000 } })
      if (url.pathname.endsWith('/failure')) {
        reports++; const body = JSON.parse(opts.body)
        assert.deepEqual(Object.keys(body).sort(), ['code', 'fence'])
        if (reports === 1) throw new Error('lost transport response')
        assert.deepEqual(body.fence, nextFence)
        return response(url, { executionId: f.c.executionId, scope: f.c.scope, runId: f.c.runId, targetAgentId: 'agent', state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
      }
      return f.options.fetchFn(url, opts)
    } }
  const checkpoint = resolve(f.options.rootDir, 'skill-runs', skillDigest({ ...scope, apiOrigin: 'https://api.example.test' }), f.c.executionId, 'engine-failure.json')
  await partial(new SkillConversationLane(options).poll(), 'SKILL_TRANSPORT_UNKNOWN')
  assert.equal(JSON.parse(readFileSync(checkpoint, 'utf8')).usageEvidence, undefined)
  assert.equal((await new SkillConversationLane(options).poll()).status, 'PROGRESSED')
  const saved = JSON.parse(readFileSync(checkpoint, 'utf8'))
  assert.equal(saved.usageEvidence, undefined); assert.deepEqual(saved.fence, nextFence)
  assert.equal(runs, 1); assert.equal(reports, 2)
})

test('completed business receipt does not hide pending cost evidence; lost ack retries only costs after restart', async t => {
  const f = fixture(t)
  await f.lane.poll(); f.emptyInbox()
  const store = new SkillExecutionStore({ rootDirectory: resolve(f.options.rootDir, 'skill-runs'),
    scope: { ...scope, apiOrigin: f.options.apiOrigin }, command: f.c })
  store.write('native-start-attempt', { requestedModel: 'requested-only' })
  store.write('native-final-message', { requestedModel: 'requested-only', usageEvidence: { status: 'UNVERIFIED', tokenUsage: { last: { inputTokens: 5 } } } })
  let calls = 0, now = 1000
  const payloads = []
  const options = { ...f.options, now: () => now, random: () => 1, fetchFn: async (url, opts) => {
    if (!url.pathname.endsWith('/usage')) return f.options.fetchFn(url, opts)
    assert.equal(skillConversationHttpScope(url, opts), true)
    calls++; payloads.push(JSON.parse(opts.body))
    if (calls === 1) throw new Error('cost ack lost after durable server acceptance')
    return response(url, { executionId: f.c.executionId, attemptId: 'b'.repeat(64), revision: JSON.parse(opts.body).phase === 'STARTED' ? '1' : '2', status: 'PENDING_USAGE', costYuan: null })
  } }
  const first = new SkillConversationLane(options)
  const result = await first.poll()
  assert.equal(result.status, 'IDLE'); assert.equal(result.executionErrors.length, 0)
  assert.equal(result.usageErrors[0].code, 'SKILL_TRANSPORT_UNKNOWN')
  assert.equal(store.read('native-usage-receipt'), null)
  assert.equal(first.nextRecoveryAt(), now + 15000)
  await first.poll({ discover: false }); assert.equal(calls, 1)
  const restarted = new SkillConversationLane(options)
  await restarted.poll({ discover: false })
  assert.deepEqual(payloads[0], payloads[1])
  assert.equal(store.read('native-usage-start-receipt').status, 'PENDING_USAGE')
  assert.equal(store.read('native-usage-receipt'), null)
  await restarted.poll({ discover: false })
  assert.equal(store.read('native-usage-receipt').status, 'PENDING_USAGE')
  assert.equal(f.modelCalls(), 1)
  assert.equal(restarted.nextRecoveryAt(), Infinity)
})

test('cost route is native POST-only and rejects query or encoded path aliases', () => {
  const url = new URL('https://api.example.test/internal/agent/executions/pwe_1/runs/run/usage')
  assert.equal(skillConversationHttpScope(url, { method: 'POST' }), true)
  assert.equal(skillConversationHttpScope(url, { method: 'GET' }), false)
  url.search = '?owner=other'; assert.equal(skillConversationHttpScope(url, { method: 'POST' }), false)
})


test('provider child calls use authenticated cost route and survive ACK loss without another model turn', async t => {
  const f=fixture(t);await f.lane.poll()
  const store=new SkillExecutionStore({rootDirectory:resolve(f.options.rootDir,'skill-runs'),scope:{...scope,apiOrigin:'https://api.example.test'},command:f.c})
  const call=beginProviderUsage({directory:resolve(store.directory,'scratch/.provider-usage'),config:{model:'gpt-image-2.5-flare',usageChannel:'gpt',usageTier:'standard',usagePriceVersion:'v1'},mode:'generate'})
  call.complete({usage:{input_tokens:1,output_tokens:2},responseModel:null,providerRequestId:'request'})
  let calls=0;const payloads=[]
  const options={...f.options,fetchFn:async(url,opts)=>{
    if(!url.pathname.endsWith('/provider-usage')) return f.options.fetchFn(url,opts)
    assert.equal(skillConversationHttpScope(url,opts),true)
    const payload=JSON.parse(opts.body);payloads.push(payload);calls++
    if(calls===1)throw Error('ACK lost')
    return response(url,{executionId:f.c.executionId,attemptId:'c'.repeat(64),revision:payload.observation.phase==='STARTED'?'1':'2',status:'PENDING_USAGE',costYuan:null})
  }}
  const first=new SkillConversationLane(options);await first.poll({discover:false})
  const restarted=new SkillConversationLane(options);await restarted.poll({discover:false});await restarted.poll({discover:false})
  assert.equal(calls,3);assert.deepEqual(payloads[0],payloads[1]);assert.equal(payloads[2].observation.phase,'TERMINAL');assert.equal(f.modelCalls(),1)
  assert.equal(restarted.nextRecoveryAt(),Infinity)
})
for(const path of ['usage','provider-usage']) test(`cost ${path} route permits only native POST without aliases`,()=>{
 const url=new URL(`https://api.example.test/internal/agent/executions/pwe_1/runs/run/${path}`)
 assert.equal(skillConversationHttpScope(url,{method:'POST'}),true)
 assert.equal(skillConversationHttpScope(url,{method:'GET'}),false)
 url.search='?owner=another';assert.equal(skillConversationHttpScope(url,{method:'POST'}),false)
})

// Handover uses source-only delivery, not a live lane with a fake registry/runner.
for (const terminal of [false, true]) test(`stopped source-only flush preserves original owner and unknown usage (terminal=${terminal})`, async t => {
  const { SkillUsageDelivery } = await import('../skill-usage-delivery.mjs')
  const f = fixture(t), calls = []
  const store = new SkillExecutionStore({ rootDirectory: f.lane.root, scope: { ...scope, apiOrigin: f.lane.origin }, command: f.c })
  store.write('native-start-attempt', { requestedModel: 'requested-only' })
  if (terminal) store.write('native-final-message', { usageEvidence: { tokenUsage: { last: { inputTokens: 123 } } } })
  store.write('receipt', { state: 'RESULT_COMMITTED' })
  const provider = beginProviderUsage({ directory: resolve(store.directory, 'scratch/.provider-usage'), config: { model: 'image-fixture', usageChannel: 'gpt', usageTier: 'standard', usagePriceVersion: 'fixture' }, mode: 'generate' })
  if (terminal) provider.complete({ usage: { output_tokens: 9 } })
  const { registry, runners, runNative, ...options } = f.options
  const delivery = new SkillUsageDelivery({ ...options, fetchFn: async (url, opts) => {
    assert.match(url.pathname, /^\/internal\/agent\/executions\/pwe_1\/runs\/run\/(usage|provider-usage)$/)
    assert.equal(opts.method, 'POST')
    const payload = JSON.parse(opts.body); calls.push(payload)
    return response(url, { executionId: f.c.executionId, attemptId: 'b'.repeat(64), revision: (payload.phase || payload.observation.phase) === 'STARTED' ? '1' : '2', status: 'PENDING_USAGE', costYuan: null })
  } })
  assert.equal(delivery.poll, undefined); assert.equal(delivery.process, undefined)
  assert.deepEqual(await delivery.flush(), { confirmed: true, pending: 0, errors: [] })
  assert.equal(calls.length, terminal ? 4 : 2)
  assert.equal(store.read('native-usage-start-receipt').costYuan, null)
  assert.equal(f.modelCalls(), 0)
  if (terminal) assert.equal(calls.find(c => c.phase === 'TERMINAL').usageEvidence.tokenUsage.last.inputTokens, 123)
  const before = calls.length
  assert.equal((await new SkillUsageDelivery({ ...options, fetchFn: delivery.fetch }).flush()).confirmed, true)
  assert.equal(calls.length, before)
  // Another owner's source partition is never traversed or sent under this session.
  const other = new SkillExecutionStore({ rootDirectory: f.lane.root, scope: { ...scope, ownerJiacn: 'other', apiOrigin: f.lane.origin }, command: f.c })
  other.write('native-start-attempt', { requestedModel: 'other-private-model' })
  assert.equal((await delivery.flush()).confirmed, true)
  assert.equal(other.read('native-usage-start-receipt'), null)
  assert.equal(calls.length, before)
})

test('stopped flush lost reply stays pending; reconstruction only replays exact cost source', async t => {
  const { SkillUsageDelivery } = await import('../skill-usage-delivery.mjs')
  const f = fixture(t), calls = []
  const store = new SkillExecutionStore({ rootDirectory: f.lane.root, scope: { ...scope, apiOrigin: f.lane.origin }, command: f.c })
  store.write('native-start-attempt', { requestedModel: 'requested' })
  let lost = true
  const options = { ...f.options, fetchFn: async (url, opts) => {
    assert.ok(url.pathname.endsWith('/usage')); calls.push(JSON.parse(opts.body))
    if (lost) throw new Error('lost ACK')
    return response(url, { executionId: f.c.executionId, attemptId: 'a'.repeat(64), revision: '1', status: 'PENDING_PRICE', costYuan: null })
  } }
  const delivery = new SkillUsageDelivery(options)
  assert.equal((await delivery.flush()).confirmed, false)
  assert.equal((await delivery.flush()).confirmed, false)
  assert.equal(calls.length, 1) // Existing retry timing is not bypassed by flush.
  assert.equal(store.read('native-usage-start-receipt'), null)
  lost = false
  assert.equal((await new SkillUsageDelivery(options).flush()).confirmed, true)
  assert.deepEqual(calls[1], calls[0]); assert.equal(f.modelCalls(), 0)
})

test('stopped flush cannot confirm unreadable historical commands or inconsistent cost evidence', async t => {
  const { SkillUsageDelivery } = await import('../skill-usage-delivery.mjs')
  const f = fixture(t)
  const store = new SkillExecutionStore({ rootDirectory: f.lane.root, scope: { ...scope, apiOrigin: f.lane.origin }, command: f.c })
  const delivery = new SkillUsageDelivery(f.options)
  writeFileSync(store.path('command'), JSON.stringify({ ...f.c, executionProtocolVersion: 4 }))
  for (let i = 0; i < 2; i++) {
    const result = await delivery.flush()
    assert.equal(result.confirmed, false); assert.equal(result.errors[0].code, 'SKILL_COMMAND_INVALID')
  }
  writeFileSync(store.path('command'), JSON.stringify(f.c))
  store.write('native-final-message', { usageEvidence: null })
  const result = await delivery.flush()
  assert.equal(result.confirmed, false); assert.equal(result.errors[0].code, 'NATIVE_USAGE_SOURCE_MISSING')
  assert.equal(f.modelCalls(), 0)
})

test('retired routes and encoded aliases never fall through to unrelated internal APIs', () => {
  for (const path of ['/internal/agent/tasks/conversation-executions/commands',
    '/internal/agent/tasks/t/runs/r/conversation/lease',
    '/internal/agent/tasks/t/runs/r/conversation/provider-usage',
    '/internal/agent/executions/e/runs/r/%6cease',
    '/internal/agent/executions/e/runs/r/usage?',
    '/internal/agent/executions/e/runs/r/usage#fragment']) {
    for (const method of ['GET', 'POST'])
      assert.equal(skillConversationHttpScope(new URL(path, 'https://api.example.test'), { method }), false, path)
  }
  assert.equal(skillConversationHttpScope(new URL('https://api.example.test/internal/agent/executions/commands')), true)
})

test('private execution uses the same inbox, lease, input and result transport without a task', async t => {
  const f = fixture(t)
  f.c.scope = { ...f.c.scope, kind: 'PRIVATE', taskId: null }
  assert.equal((await f.lane.poll()).processed, 1)
  assert.equal(f.modelCalls(), 1)
  assert.ok(f.calls.length > 2)
  assert.ok(f.calls.every(path => path === '/internal/agent/executions/commands' || path.startsWith(`/internal/agent/executions/${f.c.executionId}/runs/${f.c.runId}/`)))
  assert.equal((await f.lane.poll()).processed, 1)
  assert.equal(f.modelCalls(), 1, 'same result recovery must not invoke the model again')
})

test('private fixed workspace inputs use v6 snapshots and reject retired snapshot envelopes', () => {
  const c = command(); c.scope = { ...c.scope, kind: 'PRIVATE', taskId: null }; c.inputRefs = ['input1']
  const input = { inputRef: 'input1', sourceKind: 'WORKSPACE_VERSION', sourceIdentity: { fileId: 'file1', version: '3' },
    contentMimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', byteLength: '12', sha256: 'a'.repeat(64) }
  const snapshot = { schemaVersion: 6, executionId: c.executionId, leaseVersion: '1', snapshotSha256: c.snapshotDigest,
    noReferencedMaterials: false, inputs: [input] }
  assert.deepEqual(parseSkillInputSnapshot(snapshot, c, { version: '1' }), [input])
  assert.throws(() => parseSkillInputSnapshot({ ...snapshot, schemaVersion: 5 }, c, { version: '1' }), /SKILL_INPUT_SNAPSHOT_INVALID/)
  assert.throws(() => parseSkillInputSnapshot({ ...snapshot, snapshotSha256: 'b'.repeat(64) }, c, { version: '1' }), /SKILL_INPUT_SNAPSHOT_INVALID/)
})

test('terminal receipt from another conversation scope cannot confirm private failure', async t => {
  const f = fixture(t)
  f.c.scope = { ...f.c.scope, kind: 'PRIVATE', taskId: null }
  f.lane.runNative = async () => { throw Object.assign(new Error('terminal'), { code: 'NATIVE_EXECUTION_TURN_FAILED' }) }
  const fetch = f.lane.fetch
  f.lane.fetch = async (url, opts) => url.pathname.endsWith('/failure')
    ? response(url, { executionId: f.c.executionId, scope: { ...f.c.scope, conversationId: 'foreign' },
      runId: f.c.runId, targetAgentId: 'agent', state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
    : fetch(url, opts)
  await partial(f.lane.poll(), 'SKILL_FAILURE_UNCONFIRMED')
})

test('shared API6 fixture decodes exact scope and keeps result schema2 canonical bytes', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/native-execution-v6-local-files.json', import.meta.url)))
  const wire = fixture.commandResponse.data.items[0]
  const command = skillCommandFromWire(wire)
  assert.deepEqual(command.scope, { kind: 'TASK', conversationId: '42', conversationGeneration: '1', taskId: 'task' })
  for (const field of ['taskId', 'conversationId', 'conversationGeneration', 'snapshotSha256']) assert.equal(Object.hasOwn(command, field), false)
  assert.equal(skillCanonicalJson(fixture.resultPreimage), fixture.canonicalPreimage)
  assert.equal(skillDigest(fixture.resultPreimage), fixture.resultSha256)
})

test('retired private tool commands cannot be admitted or replayed', () => {
  const c=command();c.scope={...c.scope,kind:'PRIVATE',taskId:null};c.privateTools={version:1,tools:[]}
  assert.throws(()=>skillCommandFromWire(wireCommand(c)),/SKILL_COMMAND_INVALID/)
})
test('business read uses the running lease and request correlation without a write idempotency key',async t=>{
  const f=fixture(t); let reads=0
  const lane=new SkillConversationLane({...f.options,fetchFn:async(url,opts)=>{
    if (!url.pathname.includes('/business/')) return f.options.fetchFn(url,opts)
    assert.equal(url.pathname,`/internal/agent/executions/${f.c.executionId}/runs/${f.c.runId}/business/fixture/lookup`)
    assert.equal(opts.method,'POST'); assert.equal(opts.headers['Idempotency-Key'],undefined)
    assert.deepEqual(JSON.parse(opts.body),{model:'sample',snapshotSha256:f.c.snapshotDigest,fence:{version:'9007199254740993',token:'00000000-0000-0000-0000-000000000001'}})
    const id=opts.headers['X-Request-Id']; assert.ok(id); reads++
    const res=new Response(JSON.stringify({protocolVersion:1,requestId:id,code:'E0',msg:'ok',data:{found:true}}),{headers:{'X-Request-Id':id,'content-type':'application/json'}})
    Object.defineProperty(res,'url',{value:url.href}); return res
  },runNative:async req=>{assert.deepEqual(await req.exchangeBusiness('fixture',{model:'sample'},new AbortController().signal),{found:true});return f.options.runNative(req)}})
  assert.equal((await lane.poll()).processed,1); assert.equal(reads,1)
})

test('uncertain domain commit uses receipt-only recovery; repeated intent does not submit twice', async t=>{
  const f=fixture(t), verbs=[];const lane=new SkillConversationLane({...f.options,fetchFn:async(url,opts)=>{
    if (!url.pathname.includes('/business/')) return f.options.fetchFn(url,opts)
    const verb=url.pathname.split('/').at(-1);verbs.push(verb)
    if (verb==='commit') throw new Error('committed; reply lost')
    const id=opts.headers['X-Request-Id'];const res=new Response(JSON.stringify({protocolVersion:1,requestId:id,code:'E0',msg:'ok',data:{confirmed:true}}),{headers:{'X-Request-Id':id,'content-type':'application/json'}})
    Object.defineProperty(res,'url',{value:url.href});return res
  },runNative:async req=>{for(let i=0;i<2;i++)assert.deepEqual(await req.exchangeBusiness('fixture',{model:'sample'},new AbortController().signal,'commit'),{confirmed:true});return f.options.runNative(req)}})
  assert.equal((await lane.poll()).processed,1);assert.deepEqual(verbs,['commit','receipt','receipt'])
})

test('attachment commit binds the exact metadata requestId and never uploads bytes on receipt recovery', async t=>{
  const f=fixture(t), verbs=[];const lane=new SkillConversationLane({...f.options,fetchFn:async(url,opts)=>{
    if (!url.pathname.includes('/business/')) return f.options.fetchFn(url,opts)
    const verb=url.pathname.split('/').at(-1);verbs.push(verb)
    if (verb==='commit') {
      assert.ok(opts.body instanceof FormData);assert.equal(opts.headers['Content-Type'],undefined)
      const meta=JSON.parse(await opts.body.get('metadata').text());assert.equal(meta.requestId,opts.headers['X-Request-Id']);assert.equal(meta.protocolVersion,1);assert.equal(meta.data.snapshotSha256,f.c.snapshotDigest);assert.equal(meta.data.fence.version,'9007199254740993');assert.equal(meta.data.ref,'ref');assert.equal(opts.body.get('file').size,131072)
      throw new Error('committed; reply lost')
    }
    assert.equal(typeof opts.body,'string');assert.equal(JSON.parse(opts.body).ref,'ref')
    const id=opts.headers['X-Request-Id'];const res=new Response(JSON.stringify({protocolVersion:1,requestId:id,code:'E0',msg:'ok',data:{confirmed:true}}),{headers:{'X-Request-Id':id,'content-type':'application/json'}})
    Object.defineProperty(res,'url',{value:url.href});return res
  },runNative:async req=>{for(let i=0;i<2;i++)assert.deepEqual(await req.exchangeBusiness('fixture',{ref:'ref'},new AbortController().signal,'commit',new Blob([new Uint8Array(131072)])),{confirmed:true});return f.options.runNative(req)}})
  assert.equal((await lane.poll()).processed,1);assert.deepEqual(verbs,['commit','receipt','receipt'])
})
test('reconstructed native lane derives first-turn permission only from server EXECUTE work',async t=>{
  const f=fixture(t),seen=[];const options={...f.options,runNative:async req=>{seen.push(req.mayStartTurn);throw Object.assign(Error('fixture unknown'),{code:'SKILL_RESULT_UNKNOWN'})},fetchFn:async(url,opts)=>{
    if(!url.pathname.endsWith('/resume'))return f.options.fetchFn(url,opts)
    const raw=await f.options.fetchFn(url,opts),env=await raw.json();return response(url,{...env.data,allowedWork:['QUERY_EFFECT','RECOVER_LOCAL_RESULT']})
  }};await partial(new SkillConversationLane(options).poll(),'SKILL_RESULT_UNKNOWN');await partial(new SkillConversationLane(options).poll(),'SKILL_RESULT_UNKNOWN');assert.deepEqual(seen,[true,false]);assert.equal(f.modelCalls(),0)
})

test('legacy intent: only correlated absence under a newer fence settles; never replays the commit',async t=>{
  const f=fixture(t), store=new SkillExecutionStore({rootDirectory:f.lane.root,scope:{...scope,apiOrigin:f.lane.origin},command:f.c})
  const marker={resource:'fixture',data:{op:'create'}}, key=`domain-${skillDigest(marker)}`
  store.write('attempt',{executionId:f.c.executionId});store.write(key,marker)
  let version='1',code='DOMAIN_RECEIPT_NOT_FOUND',correlated=false, commits=0
  const options={...f.options,fetchFn:async(url,opts)=>{
    if(url.pathname.endsWith('/resume'))return response(url,{phase:'RUNNING',allowedWork:['EXECUTE'],lease:{executionId:f.c.executionId,version,token:'00000000-0000-0000-0000-000000000001',expiresAt:Date.now()+60000}})
    if(url.pathname.endsWith('/inputs'))return response(url,{schemaVersion:6,executionId:f.c.executionId,leaseVersion:version,snapshotSha256:f.c.snapshotDigest,noReferencedMaterials:true,inputs:[]})
    if(!url.pathname.includes('/business/'))return f.options.fetchFn(url,opts)
    if(!url.pathname.endsWith('/receipt'))commits++
    const id=opts.headers['X-Request-Id'],res=new Response(JSON.stringify({protocolVersion:1,requestId:id,code,msg:'absent',data:null}),{status:404,headers:{'X-Request-Id':correlated?id:'other','Content-Type':'application/json'}});Object.defineProperty(res,'url',{value:url.href});return res
  }}
  await partial(new SkillConversationLane(options).poll(),'SKILL_DOMAIN_COMMIT_UNCONFIRMED');assert.equal(store.read(`${key}-fence`),null)
  correlated=true; await partial(new SkillConversationLane(options).poll(),'SKILL_DOMAIN_AWAITING_FENCE');await partial(new SkillConversationLane(options).poll(),'SKILL_DOMAIN_AWAITING_FENCE')
  version='2';code='NOT_FOUND';await partial(new SkillConversationLane(options).poll(),'SKILL_DOMAIN_COMMIT_UNCONFIRMED');assert.deepEqual(store.read(key),marker)
  code='DOMAIN_RECEIPT_NOT_FOUND';assert.equal((await new SkillConversationLane(options).poll()).processed,1);assert.equal(commits,0);assert.deepEqual(store.read(key),{settled:true,outcome:'NOT_COMMITTED',observedVersion:'2'})
})

function scheduledProgram(c) {
  const skill = { key: 'guide', version: '1.0.0', packageSha256: 'b'.repeat(64), manifestSha256: null }
  const executionBinding = { executionId: c.executionId, scopeSha256: skillDigest(c.scope), grantRevision: '1', agentId: 'agent1', skillKey: skill.key,
    skillInstallationId: 'installation1', productVersionId: 'product1', skillVersion: skill.version, packageSha256: skill.packageSha256,
    manifestSha256: null, approvedPermissionsSha256: 'c'.repeat(64) }
  return { ...c, toolPolicyRef: 'NATIVE_PROGRAM_V1', skills: [{ skill, executionBinding }],
    outputs: { ...c.outputs, dataSchema: null, artifactsRequired: true } }
}

test('slot scheduler: five agent executions leave capacity for a program behind a blocked agent', async t => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(), { lane, c } = fixture(t), started = [], gates = []
  const commands = Array.from({ length: 7 }, (_, i) => ({ ...c, executionId: 'e'+i, scope: { ...c.scope, taskId: 't'+i } }))
  commands[6] = scheduledProgram(commands[6])
  lane.request = async () => ({ items: commands.map(wireCommand) })
  lane.process = async cmd => { started.push(cmd.executionId); await new Promise(resolve => gates.push(resolve)) }
  let wakes = 0
  const live = { slots, current: () => true, wake: () => wakes++, settled() {} }
  assert.equal((await lane.poll({live})).deferred, 1)
  assert.deepEqual(started, ['e0','e1','e2','e3','e4','e6'])
  gates[5](); await lane.jobs.get('e6'); assert.equal(wakes, 0)
  gates[0](); await lane.jobs.get('e0'); assert.equal(wakes, 1)
  gates.forEach(release => release()); await Promise.all(lane.jobs.values())
  assert.equal(slots.active.size, 0); assert.equal(slots.agents.size, 0)
})

test('slot scheduler: one release wakes one eligible lane; an empty page passes on the wake', async t => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(1), token = slots.acquire(false), events = []
  const { lane } = fixture(t)
  const live = { slots, current: () => true, wake: () => events.push(1) }
  slots.wait(live, () => true, () => true)
  slots.wait({ wake: () => events.push(2) }, () => true, () => true)
  slots.release(token); slots.release(token); assert.deepEqual(events, [1])
  lane.request = async () => ({ items: [] })
  await lane.poll({live}); assert.deepEqual(events, [1,2])
})

test('uncertain input retries back off per execution and reset after success', async t => {
  const { lane, c } = fixture(t); let now = 0, attempts = 0
  lane.now = () => now; lane.random = () => 1
  lane.request = async () => ({items: [wireCommand(c)]})
  lane.process = async () => { if (++attempts <= 5) throw Object.assign(new Error(), { code: 'SKILL_INPUT_READ_UNCERTAIN' }) }
  for (const delay of [3000,6000,12000,24000,30000]) {
    await partial(lane.poll(), 'SKILL_INPUT_READ_UNCERTAIN')
    now += delay - 1; assert.equal((await lane.poll()).deferred, 1); now++
  }
  assert.equal((await lane.poll()).processed, 1); assert.equal(lane.unknownRetries.size, 0)
})

test('live skill slots: staggered arrivals share six program slots across agents, serialize one task and refill on any completion', async t => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(), gates = new Map(), started = [], errors = []
  const setup = prefix => {
    const { lane, c } = fixture(t), queued = []
    let wakes = 0
    lane.request = async () => ({ items: queued.map(wireCommand) })
    lane.process = async ({ executionId: id }) => {
      started.push(id); await new Promise(resolve => gates.set(id, resolve))
      queued.splice(queued.findIndex(c => c.executionId === id), 1)
    }
    const live = { slots, current: () => true, wake: () => wakes++, settled() {}, onError: e => errors.push(e), onIssue: e => errors.push(e) }
    return { push: (i, task = i) => queued.push(scheduledProgram({ ...c, executionId: prefix+i, scope: { ...c.scope, taskId: prefix+task } })), poll: () => lane.poll({ live }), wakes: () => wakes, lane }
  }
  const a = setup('A'), b = setup('B'); const finish = async (agent, id) => { const job = agent.lane.jobs.get(id); gates.get(id)(); await job }
  a.push(1); await a.poll(); a.push(8,1)
  for (let i=2;i<=7;i++) { a.push(i); await a.poll() }
  b.push(1); await b.poll(); await a.poll()
  assert.deepEqual(started, ['A1','A2','A3','A4','A5','A6']); assert.equal(slots.active.size, 6)
  await finish(a,'A4'); assert.ok(b.wakes()); await b.poll(); assert.equal(started.at(-1),'B1'); await a.poll(); assert.equal(started.length,7)
  await finish(b,'B1'); await a.poll(); assert.equal(started.at(-1),'A7'); await finish(a,'A1'); await a.poll(); assert.equal(started.at(-1),'A8')
  for (const id of [...a.lane.jobs.keys()]) await finish(a,id)
  assert.equal(slots.active.size,0); assert.deepEqual(errors,[])
})

function inputTransfers(t, program = true) {
  const f = fixture(t)
  if (program) f.c.toolPolicyRef = 'NATIVE_PROGRAM_V1'
  f.c.inputRefs = ['first', 'second', 'third', 'fourth']
  const inputs = f.c.inputRefs.map(inputRef => ({ inputRef, byteLength: String(inputRef.length), sha256: skillHash(Buffer.from(inputRef)) }))
  const store = new SkillExecutionStore({ rootDirectory: f.options.rootDir, scope, command: f.c })
  const execution = new AbortController()
  return { lane: f.lane, inputs, store, execution,
    run: () => f.lane.materializeInputs(store, inputs, '/test', () => ({}), () => execution.signal.throwIfAborted(), execution.signal) }
}

for (const program of [true, false]) test(`ordered bounded file transfers: program=${program}`, async t => {
  const f = inputTransfers(t, program)
  let active = 0, maximum = 0
  const finished = []
  f.lane.readInput = async (_path, _command, _fence, input) => {
    maximum = Math.max(++active, maximum)
    if (input.inputRef === 'first') await new Promise(resolve => setImmediate(resolve))
    finished.push(input.inputRef); active--
    return [Buffer.from(input.inputRef)]
  }
  const result = await f.run()
  assert.equal(maximum, program ? 2 : 1)
  assert.equal(finished[0], program ? 'second' : 'first')
  assert.deepEqual(result.map(i => readFileSync(i.path, 'utf8')), f.store.command.inputRefs)
})

test('bad input cancels and drains the other stream before rejection, never launches remaining refs', async t => {
  const f = inputTransfers(t), started = []
  let drained = false
  f.lane.readInput = async (_path, _command, _fence, input, _check, signal) => {
    started.push(input.inputRef)
    if (input.inputRef === 'first') return [Buffer.from('wrong')]
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    await new Promise(resolve => setImmediate(resolve)); drained = true; signal.throwIfAborted()
  }
  await assert.rejects(f.run(), /SKILL_INPUT_BYTES_INVALID/)
  assert.equal(drained, true)
  assert.deepEqual(started, ['first', 'second'])
  assert.equal(f.execution.signal.aborted, false)
  assert.ok(!readdirSync(f.store.directory).some(name => name.startsWith('input-')))
  assert.deepEqual(readdirSync(resolve(f.store.directory, 'inputs')), [])
})

test('lease loss while receiving inputs cannot return a sparse successful snapshot', async t => {
  const f = inputTransfers(t)
  f.lane.readInput = async () => {
    f.execution.abort(Object.assign(new Error('SKILL_LEASE_UNCERTAIN'), {code: 'SKILL_LEASE_UNCERTAIN'}))
    return [Buffer.from('first')]
  }
  await assert.rejects(f.run(), /SKILL_LEASE_UNCERTAIN/)
  assert.deepEqual(readdirSync(resolve(f.store.directory, 'inputs')), [])
})

test('full host coalesces a burst, delivers usage and rediscovers without a lease', async t => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(1), token = slots.acquire(true), { lane } = fixture(t)
  let reads = 0, usage = 0, wakes = 0
  const live = { slots, current: () => true, wake: () => wakes++ }
  lane.request = async () => { reads++; return { items: [] } }
  lane.deliverPendingUsage = async () => { usage++; return [] }
  for (let i = 0; i < 100; i++) assert.equal((await lane.poll({ live })).status, 'DEFERRED')
  assert.equal(reads, 0); assert.equal(usage, 100); assert.equal(slots.waiters.size, 1)
  assert.equal(slots.waiters.get(live.wake).suppressed, 100)
  slots.release(token); assert.equal(wakes, 1)
  await lane.poll({ live }); assert.equal(reads, 1); assert.equal(slots.waiters.size, 0)
})

test('an idle lane can bypass the eligible FIFO head only once even after duplicate notifications', async () => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(), events = []
  const add = (name, idle) => {
    const live = { wake: () => events.push(name) }
    const queue = () => slots.wait(live, () => true, () => idle)
    queue(); return queue
  }
  const repeat = add('busy', false); add('idle1', true); add('idle2', true)
  slots.wakeOne(); repeat(); slots.wakeOne(); slots.wakeOne()
  assert.deepEqual(events, ['idle1','busy','idle2'])
})

test('release while delivering usage is not lost; recovery-only polls do not erase inbox retry state', async t => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(1), token = slots.acquire(true), { lane } = fixture(t)
  let wakes = 0
  const live = { slots, current: () => true, wake: () => wakes++ }
  lane.deliverPendingUsage = async () => { slots.release(token); return [] }
  lane.unknownRetries.set('pending', { nextAt: Infinity })
  await lane.poll({ live }); await lane.poll({ live, discover: false })
  assert.equal(wakes, 1); assert.equal(lane.unknownRetries.size, 1)
})

test('program saturation does not hide Agent work on the same lane; mixed contexts remain bounded', async t => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(), { lane, c } = fixture(t), gates = new Map()
  const commands = Array.from({ length: 12 }, (_, i) => ({ ...c, executionId: 'mix'+i, scope: { ...c.scope, taskId: 'scope'+i } }))
  const queue = commands.slice(0, 7).map(scheduledProgram)
  lane.request = async () => ({ items: queue.map(wireCommand) })
  lane.process = cmd => new Promise(resolve => gates.set(cmd.executionId, resolve))
  let wakes = 0
  const live = { slots, current: () => true, wake: () => wakes++, settled() {}, onError: assert.fail }
  assert.equal((await lane.poll({ live })).processed, 6)
  queue.push(...commands.slice(7))
  assert.equal((await lane.poll({ live })).processed, 4)
  assert.equal(slots.active.size, 10); assert.equal(slots.agents.size, 4)
  assert(!gates.has('mix6')); assert(!gates.has('mix11'))
  gates.get('mix0')(); await lane.jobs.get('mix0'); assert.equal(wakes, 1)
  queue.shift(); await lane.poll({ live }); assert(gates.has('mix6'))
  for (const finish of gates.values()) finish()
  await Promise.all(lane.jobs.values()); assert.equal(slots.active.size, 0)
})

test('live resize wakes newly eligible lanes and never revokes or overfills on shrink', async () => {
  const { SkillExecutionSlots } = await import('../skill-conversation.mjs')
  const slots = new SkillExecutionSlots(3,1,1), held = [slots.acquire(false), slots.acquire(true)], wakes = []
  for (const program of [false,true]) slots.wait({wake: () => wakes.push(program)}, () => slots.available(program), () => true)
  slots.resize({total:3,agent:2,program:1}); assert.deepEqual(wakes,[false]); held.push(slots.acquire(false))
  slots.resize({total:4,agent:2,program:2}); assert.deepEqual(wakes,[false,true]); held.push(slots.acquire(true))
  slots.resize({total:1,agent:1,program:1}); assert.equal(slots.active.size,4)
  for (const token of held) { assert.equal(slots.canDiscover(),false); slots.release(token) }
  assert.equal(slots.canDiscover(),true)
})

for (const invalid of [false,true]) test(`cancelled resume closes only an inert bound attempt (invalid=${invalid})`,async t=>{
  const f=fixture(t)
  const store=new SkillExecutionStore({rootDirectory:resolve(f.options.rootDir,'skill-runs'),scope:{...scope,apiOrigin:f.options.apiOrigin},command:f.c})
  store.write('attempt',{schemaVersion:1,executionId:f.c.executionId})
  let count=0
  const options={...f.options,fetchFn:async url=>{
    assert.ok(url.pathname.endsWith('/resume'));count++
    return response(url,{phase:'CANCELLED',allowedWork:invalid?['EXECUTE']:[],effects:{},lease:null,resultManifest:null})
  }}
  const lane=new SkillConversationLane(options)
  const result=await lane.poll({discover:false})
  if(invalid)assert.equal(result.executionErrors[0].code,'SKILL_RESUME_INVALID')
  const restarted=new SkillConversationLane(options)
  assert.equal(restarted.pendingCommands().length,invalid?1:0)
  if(!invalid){assert.equal(store.read('cancellation-receipt').state,'CANCELLED');await restarted.poll({discover:false})}
  assert.equal(f.modelCalls(),0);assert.equal(count,1)
})

for (const scenario of ['commit', 'lost-response', 'bad-digest', 'adapter-error', 'changed-copy', 'changed-output']) {
  test(`release only unchanged selected tool copies after confirmed commit and adapter release: ${scenario}`, async t => {
    let copy, other, output
    const f = fixture(t, null, (store, bytes) => {
      store.exposeToolFile('output_1', bytes)
      store.writeBlob('output_2', bytes); store.exposeToolFile('output_2', bytes)
      copy = resolve(store.directory, 'inputs/.tool-results/output_1')
      other = resolve(store.directory, 'inputs/.tool-results/output_2')
      output = resolve(store.directory, 'outputs/output_1')
    })
    f.c.outputs.artifactsRequired = true
    let releases = 0
    f.options.onCommitted = () => {
      releases++
      assert.ok(existsSync(copy))
      if (scenario === 'adapter-error') throw Error('still active')
      if (scenario === 'changed-copy') writeFileSync(copy, Buffer.alloc(12))
      if (scenario === 'changed-output') writeFileSync(output, Buffer.alloc(12))
    }
    if (scenario === 'lost-response') f.loseCommit()
    if (scenario === 'bad-digest') f.corruptDigest()
    const report = await new SkillConversationLane(f.options).poll()
    assert.equal(releases, scenario === 'bad-digest' ? 0 : 1)
    assert.equal(report.processed, releases)
    assert.equal(existsSync(copy), !['commit', 'lost-response'].includes(scenario))
    assert.ok(existsSync(output) && existsSync(other))
  })
}

test('async effect: release the only slot, recover on a fresh lane, never submit twice', async t => {
  const f = fixture(t), slots = new SkillExecutionSlots(1, 1, 1)
  let now = Date.now(), submitted = 0, queries = 0, remote, flight, lose = true
  const errors = []
  const live = { slots, current: () => true, wake() {}, settled() {}, track: job => { flight = job },
    onIssue: error => errors.push(error), onError: error => errors.push(error) }
  const options = { ...f.options, now: () => now,
    fetchFn: async (url, opts) => {
      if (url.pathname.endsWith('/resume')) {
        const data = (await (await f.options.fetchFn(url, opts)).json()).data
        return response(url, { ...data, phase: 'WAITING_PROVIDER', allowedWork: ['QUERY_EFFECT','RECOVER_LOCAL_RESULT'], effects: { job: remote } })
      }
      if (!url.pathname.includes('/effects/job/')) return f.options.fetchFn(url, opts)
      const b = JSON.parse(opts.body), start = url.pathname.endsWith('/start')
      assert.equal(b.executionId, f.c.executionId); assert.equal(b.snapshotSha256, f.c.snapshotDigest)
      assert.equal(b.fence.version, '9007199254740993'); assert.equal(b.providerBindingRevision, null)
      if (start) assert.equal(remote, undefined)
      if (b.status === 'ACCEPTED') assert.equal(b.resumeAfterSeconds, 60)
      remote = { effectSha256: b.effectSha256, bindingRevision: null, status: b.status ?? 'START_RECORDED',
        providerRequestId: b.providerRequestId ?? null, resumeAt: now + 60000 }
      if (lose && b.status === 'ACCEPTED') { lose = false; throw new Error('lost response after commit') }
      return response(url, { schemaVersion: 1, disposition: start ? 'NEW' : 'KNOWN', status: remote.status,
        providerRequestId: remote.providerRequestId, resultSha256: b.resultSha256 ?? null })
    },
    runNative: async ({ effects, store }) => {
      const pending = { status: 'PENDING', providerRequestId: 'provider_1', resumeAfterSeconds: 60 }
      const result = await effects.invokeAsync('job', { input: 'x' }, {
        submit: async () => { submitted++; return pending },
        lookup: async id => { assert.equal(id, 'provider_1'); queries++; return queries === 1 ? pending : { status:'SUCCEEDED',providerRequestId:id } }
      })
      return store.persistNativeResult({ data: { summary: result.status }, artifacts: [], inputReceipts: [], effectDependencies: [] })
    } }
  const tick = async lane => {
    flight = null; await lane.poll({ live }); await flight
    assert.equal(slots.active.size, 0); assert.equal(lane.busyScopes.size, 0)
  }
  await tick(new SkillConversationLane(options)); assert.equal(errors.shift()?.code, 'SKILL_TRANSPORT_UNKNOWN')
  const lane = new SkillConversationLane(options); await tick(lane)
  assert.equal(lane.nextRecoveryAt(), now + 65000); assert.equal(queries, 0)
  now += 60000; await tick(lane); assert.equal(queries, 1); assert.equal(f.serverManifest(), null)
  now += 60000; await tick(lane); assert.equal(queries, 2); assert.equal(submitted, 1)
  assert.deepEqual(errors, []); assert.equal(f.serverManifest()?.data.summary, 'SUCCEEDED')
})

async function dualInbox(t, { isolated = false, agentId = 'agent' } = {}) {
  const { options, c } = fixture(t)
  const origin = 'http://127.0.0.1:18122'
  const fence = { installationId: `installation_${agentId}`, hostId: 'host', runtimeInstanceId: 'runtime', sessionGeneration: '1' }
  const lane = new SkillConversationLane({ ...options, apiOrigin: origin, teamSyntheticOrigin: origin,
    agentId, scope: { ...scope, agentId, ownerJiacn: `owner_${agentId}` },
    getRuntimeHeaders: () => ({ ...headers(), 'X-Agent-Id': agentId, 'X-Agent-Installation-Id': fence.installationId }),
    installationId: fence.installationId, registry: { ...options.registry, fence }, runNative: isolated ? null : options.runNative })
  const requests = [], started = [], errors = []
  const ordinary = wireCommand(c)
  const team = { schema: 'team-node-1', executionId: 'team_1', messageId: 'msg', commandId: 'cmd', runId: 'run', actorAgentId: agentId }
  const pages = { ordinary: () => ({ items: [ordinary] }), team: () => ({ items: [team] }) }
  const live = { current: () => true, slots: new SkillExecutionSlots(1), settled() {}, wake() {},
    onError: e => errors.push(e), onIssue: e => errors.push(e) }
  lane.request = async (path, method, body, statuses, call) => {
    assert.equal(path, '/internal/agent/executions/commands')
    assert.equal(method, 'GET')
    const name = call?.teamNode ? 'team' : 'ordinary'
    requests.push(name)
    return pages[name]()
  }
  await lane.poll({ discover: false })
  assert.deepEqual(requests, [])
  lane.process = async c => { started.push(c.executionId) }
  lane.teamNode.readiness = { fence, until: Infinity, ready: true }
  lane.teamNode.execute = async c => { started.push(c.executionId) }
  return { lane, live, pages, requests, started, errors, ordinary, team }
}

test('one live team attempt per Agent; other Agents and v6 can start while a second order waits', async t => {
  const { lane, live, pages, team, started, errors, ordinary } = await dualInbox(t)
  const other = await dualInbox(t, { agentId: 'other' })
  const slots = live.slots = other.live.slots = new SkillExecutionSlots(4, 4, 1)
  const second = { ...team, executionId: 'team_2', runId: 'run_2', commandId: 'cmd_2', messageId: 'msg_2' }
  pages.team = () => ({ items: [team, second] })
  other.pages.ordinary = () => ({ items: [] })
  const first = Promise.withResolvers(), parallel = Promise.withResolvers()
  let wakes = 0
  live.wake = () => { wakes++ }
  lane.teamNode.execute = async c => {
    started.push(c.executionId)
    if (c.executionId === team.executionId) await first.promise
  }
  other.lane.teamNode.execute = async c => { other.started.push(c.actorAgentId); await parallel.promise }
  assert.deepEqual(await lane.poll({ live }), { status: 'PROGRESSED', processed: 2, deferred: 1, executionErrors: [] })
  assert.deepEqual(started, [ordinary.executionId, team.executionId])
  pages.ordinary = () => ({ items: [] })
  assert.equal((await lane.poll({ live })).status, 'DEFERRED')
  assert.equal((await other.lane.poll({ live: other.live })).processed, 1)
  assert.deepEqual(other.started, ['other'])
  assert.equal(slots.active.size, 2)
  parallel.resolve(); await Promise.all(other.lane.jobs.values())
  assert.equal(wakes, 0)
  assert.equal(slots.waiters.size, 1)
  first.resolve(); await Promise.all(lane.jobs.values())
  assert.equal(wakes, 1)
  assert.deepEqual(started, [ordinary.executionId, team.executionId])
  pages.team = () => ({ items: [second] })
  assert.equal((await lane.poll({ live })).processed, 1)
  await Promise.all(lane.jobs.values())
  assert.deepEqual(started, [ordinary.executionId, team.executionId, second.executionId])
  assert.deepEqual([...errors, ...other.errors], [])
  assert.equal(slots.active.size + slots.waiters.size + lane.busyScopes.size + lane.jobs.size, 0)
})

test('team failure wakes discovery without claiming a cancelled order; receipt recovery does not take the team scope', async t => {
  const { lane, live, pages, team, started, errors } = await dualInbox(t)
  live.slots = new SkillExecutionSlots(4, 4, 1)
  const saved = { ...team, executionId: 'saved' }, cancelled = { ...team, executionId: 'cancelled' }
  const node = lane.teamNode, receipt = Promise.withResolvers(), first = Promise.withResolvers()
  delete node.execute // use the real journal and claim path; stop before sandbox startup
  assert.ok(node.journal.claim(saved))
  node.journal.remember(saved, { bindingDigest: 'a'.repeat(64), workEpoch: '1', nativeEpoch: '1' })
  const request = lane.request
  lane.request = (path, ...args) => path.endsWith('/team/receipt') ? receipt.promise : request(path, ...args)
  node.attempt = async c => { started.push(c.executionId); await first.promise }
  let wakes = 0
  live.wake = () => { wakes++ }
  pages.ordinary = () => ({ items: [] })
  pages.team = () => ({ items: [saved, team, cancelled] })
  assert.deepEqual(await lane.poll({ live }), { status: 'PROGRESSED', processed: 2, deferred: 1, executionErrors: [] })
  assert.deepEqual(started, [team.executionId])
  assert.equal(lane.jobs.has(saved.executionId), true)
  pages.team = () => ({ items: [] })
  first.reject(Object.assign(new Error(), { code: 'SKILL_TEAM_INACTIVE' }))
  await lane.jobs.get(team.executionId)
  assert.equal(wakes, 1)
  assert.equal((await lane.poll({ live })).status, 'IDLE')
  receipt.resolve({ disposition: 'STAGED', receiptId: 'receipt' })
  await Promise.all(lane.jobs.values())
  assert.deepEqual(errors, [{ executionId: team.executionId, code: 'SKILL_TEAM_INACTIVE' }])
  assert.deepEqual(started, [team.executionId])
  assert.deepEqual(node.journal.unresolved(), [])
  assert.ok(node.journal.claim(cancelled), 'waiting must not have written a no-replay marker')
  assert.equal(live.slots.active.size + live.slots.waiters.size + lane.busyScopes.size + lane.jobs.size, 0)
})

function discoveryClock(lane, live) {
  let now = 0, timer = null, current = true
  const errors = []
  lane.now = () => now
  const loop = new NativeConversationWakeup({
    eventDriven: true, now: lane.now, current: () => current,
    nextRecoveryAt: () => lane.nextRecoveryAt(), nextTeamDiscoveryAt: () => lane.teamDiscoveryAt ?? Infinity,
    poll: options => lane.poll({ ...options, live }), onError: error => errors.push(error),
    schedule(fn, delay) {
      assert.equal(timer, null, 'only one timer per session')
      timer = { fn, at: now + delay }
      return timer
    },
    cancel(handle) { assert.equal(handle, timer); timer = null }
  })
  if (live) { live.wake = () => loop.wake(); live.current = loop.current }
  return { loop, errors, timer: () => timer, replace: () => { current = false }, async tick(at) {
    assert.equal(timer?.at, at)
    const { fn } = timer
    timer = null; now = at; fn()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(errors, [])
  } }
}

test('idle team declarations renew by real GET past five minutes, without polling the ordinary inbox', async t => {
  const { lane, live, pages, requests, errors } = await dualInbox(t)
  pages.ordinary = pages.team = () => ({ items: [] })
  const clock = discoveryClock(lane, live)
  await clock.loop.start()
  assert.deepEqual(requests, ['ordinary', 'team'])
  clock.loop.arm(15000)
  await clock.tick(15000)
  assert.equal(requests.length, 2, 'recovery must not renew or discover')
  for (const at of [120000, 240000, 360000]) await clock.tick(at)
  assert.deepEqual(requests, ['ordinary', 'team', 'team', 'team', 'team'])
  assert.deepEqual(errors, [])
  const queued = clock.timer()
  clock.loop.stop(); queued.fn()
  assert.equal(clock.timer(), null)
  assert.equal(requests.length, 5)

  const plain = fixture(t)
  plain.emptyInbox()
  const idle = discoveryClock(plain.lane)
  await idle.loop.start()
  assert.deepEqual(plain.calls, ['/internal/agent/executions/commands'])
  assert.deepEqual(idle.errors, [])
  assert.equal(idle.timer(), null)
})

test('full host and repeated ordinary hints cannot starve a team GET or bypass slot admission', async t => {
  const { lane, live, requests, started, errors } = await dualInbox(t)
  const clock = discoveryClock(lane, live)
  const token = live.slots.acquire(false)
  await clock.loop.start()
  assert.deepEqual(requests, ['team'])
  const waiter = live.slots.waiters.get(live.wake)
  assert.ok(waiter)
  // An incoming team page and ordinary hints coalesce under slot pressure.
  clock.loop.wake(); await clock.tick(0)
  lane.active = true
  await clock.tick(120000)
  assert.equal(requests.length, 1)
  lane.active = false
  for (const at of [123000, 243000, 363000]) {
    await clock.tick(at)
    await clock.tick(at) // late page wake while full
  }
  assert.deepEqual(requests, ['team', 'team', 'team', 'team'])
  assert.deepEqual(started, [])
  assert.deepEqual(errors, [])
  assert.equal(live.slots.waiters.get(live.wake), waiter)
  live.slots.release(token)
  await clock.tick(363000)
  assert.deepEqual(requests.slice(4), ['ordinary', 'team'])
  assert.deepEqual(started, ['pwe_1'])
  clock.loop.stop()
})

test('a stalled team GET is replaced at renewal; session stop aborts it and stale timers cannot discover', async t => {
  const { lane, live, pages, requests, started } = await dualInbox(t)
  const clock = discoveryClock(lane, live)
  const gate = Promise.withResolvers(), signals = []
  pages.ordinary = () => ({ items: [] })
  pages.team = () => gate.promise
  const request = lane.request
  lane.request = (...args) => {
    if (args[4]?.teamNode) signals.push(args[4].signal)
    return request(...args)
  }
  await clock.loop.start()
  await clock.tick(120000)
  assert.equal(signals[0].aborted, true)
  assert.equal(signals[1].aborted, false)
  clock.replace(); lane.teamNode.stop()
  assert.equal(signals[1].aborted, true)
  await clock.tick(240000)
  gate.resolve({ items: [] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests, ['ordinary', 'team', 'team'])
  assert.deepEqual(started, [])
  assert.equal(clock.timer(), null)
})

test('fence-only canary cannot take a valid ordinary page, checkpoint, or usage delivery', async t => {
  const { lane, pages, requests, started, ordinary } = await dualInbox(t, { isolated: true })
  lane.pendingCommands = lane.deliverPendingUsage = () => assert.fail('ordinary recovery')
  pages.team = () => ({ items: [ordinary] })
  await partial(lane.poll(), 'SKILL_COMMAND_INVALID')
  assert.equal(lane.nextRecoveryAt(), Infinity)
  await lane.poll({ discover: false })
  assert.deepEqual(requests, ['team'])
  assert.deepEqual(started, [])
})

test('two full negotiated inboxes share one slot fairly; a full host and recovery never rediscover', async t => {
  const { lane, live, pages, requests, started, errors, team, ordinary } = await dualInbox(t)
  for (const [name, cmd] of Object.entries({ team, ordinary })) {
    pages[name] = () => ({ items: Array.from({ length: 16 }, (_, i) => ({ ...cmd, executionId: name + i })) })
  }
  const token = live.slots.acquire(false)
  assert.equal((await lane.poll({ live })).status, 'DEFERRED')
  assert.equal(requests.length, 0)
  live.slots.release(token)
  for (let i = 0; i < 4; i++) {
    const result = await lane.poll({ live })
    assert.equal(result.processed, 1)
    assert.equal(result.deferred, 31)
    assert.equal(lane.discoveryHasMore, true)
    await Promise.all(lane.jobs.values())
  }
  assert.deepEqual(started, ['ordinary0','team0','ordinary0','team0'])
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 8)
})

test('a stalled inbox cannot hold a live poll or multiply GETs; a late page wakes only its session', async t => {
  for (const slow of ['ordinary', 'team']) {
    const { lane, live, pages, requests, started, team, ordinary } = await dualInbox(t)
    const gate = Promise.withResolvers(), wake = Promise.withResolvers()
    pages[slow] = () => gate.promise
    live.wake = wake.resolve
    for (let i = 0; i < 2; i++) {
      assert.equal((await lane.poll({ live })).processed, 1)
      await Promise.all(lane.jobs.values())
    }
    assert.equal(requests.filter(name => name === slow).length, 1)
    const late = slow === 'team' ? team : ordinary
    gate.resolve({ items: [late] })
    await wake.promise
    await lane.poll({ live })
    await Promise.all(lane.jobs.values())
    assert.equal(started.at(-1), late.executionId)
    assert.equal(requests.length, 3)
  }
})

test('mixed page transport, size or decoder failure does not divert or suppress the healthy queue', async t => {
  const { lane, pages, started, team, ordinary } = await dualInbox(t)
  const healthy = { ...pages }
  for (const bad of ['ordinary','team']) {
    const good = bad === 'team' ? ordinary : team
    for (const invalid of [() => { throw Error('lost page') }, () => ({ items: Array(17).fill(good) }),
      () => ({ items: [{ ...good, executionId: 'wrong_protocol' }] })]) {
      Object.assign(pages, healthy, { [bad]: invalid })
      const result = await lane.poll()
      assert.equal(result.status, 'PARTIAL')
      assert.deepEqual(started.splice(0), [good.executionId])
    }
  }
  Object.assign(pages, healthy, { team: () => ({ items: [{ ...team, executionId: ordinary.executionId }] }) })
  await assert.rejects(lane.poll(), { code: 'SKILL_STORE_IDENTITY_CONFLICT' })
  assert.deepEqual(started, [])
})

test('mixed discovery defers late wake until idle and drops both blocked reads on session stop', async t => {
  const { lane, pages, team, live, started } = await dualInbox(t)
  const gate = Promise.withResolvers(), usage = Promise.withResolvers(), delivering = Promise.withResolvers()
  let wakes = 0
  live.wake = () => { assert.equal(lane.active, false); wakes++ }
  pages.team = () => gate.promise
  lane.deliverPendingUsage = () => { delivering.resolve(); return usage.promise }
  const first = lane.poll({ live })
  await delivering.promise
  gate.resolve({ items: [team] })
  await new Promise(resolve => setImmediate(resolve))
  usage.resolve([])
  await first
  assert.equal(wakes, 1)
  lane.teamNode.stop()
  const blocked = Promise.withResolvers(), reading = Promise.withResolvers()
  pages.ordinary = pages.team = () => { reading.resolve(); return blocked.promise }
  const pending = lane.poll({ live })
  await reading.promise
  lane.teamNode.stop()
  await assert.rejects(pending, { code: 'SKILL_TEAM_INACTIVE' })
  blocked.resolve({ items: [team] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(started, ['pwe_1'])
  assert.equal(wakes, 1)
})

test('a last-millisecond ordinary hint cannot extend either team readiness result', async t => {
  for (const initial of [true, false]) {
    const { lane, live, pages, requests, started, errors } = await dualInbox(t)
    const clock = discoveryClock(lane, live), node = lane.teamNode
    const advertised = [], probes = []
    pages.ordinary = pages.team = () => ({ items: [] })
    const request = lane.request
    lane.request = (...args) => {
      if (args[4]?.teamNode) advertised.push(args[4].teamReady)
      return request(...args)
    }
    node.readiness = null
    node.probeIsolation = async () => {
      const ready = probes.length ? !initial : initial
      probes.push(lane.now())
      node.rememberReadiness(ready, lane.now())
      return ready
    }
    await clock.loop.start()
    clock.loop.arm(119999)
    await clock.tick(119999)
    clock.loop.wake()
    await clock.tick(119999)
    assert.deepEqual(probes, [0])
    assert.deepEqual(advertised, [initial, initial])
    await clock.tick(120000)
    assert.deepEqual(probes, [0, 120000])
    assert.deepEqual(advertised, [initial, initial, !initial])
    assert.deepEqual(requests, ['ordinary', 'team', 'ordinary', 'team', 'team'])
    assert.deepEqual(started, [])
    assert.deepEqual(errors.map(e => e.code), Array(initial ? 1 : 2).fill('SKILL_TEAM_ISOLATION_UNAVAILABLE'))
    assert.equal(clock.timer().at, 240000)
    clock.loop.stop()
  }
})

test('a delayed team page cannot claim after expiry or withdrawal but saved receipts still reconcile', async t => {
  for (const expired of [true, false]) {
    const { lane, live, pages, started, errors, team } = await dualInbox(t)
    const node = lane.teamNode, late = Promise.withResolvers(), wake = Promise.withResolvers()
    const saved = { ...team, executionId: 'saved' }
    let now = 0, receipts = 0
    lane.now = () => now
    node.rememberReadiness(true, now)
    live.wake = wake.resolve
    pages.ordinary = () => ({ items: [] })
    pages.team = () => late.promise
    delete node.execute
    node.attempt = async c => started.push(c.executionId)
    const request = lane.request
    lane.request = (path, ...args) => {
      if (!path.endsWith('/team/receipt')) return request(path, ...args)
      receipts++
      return { disposition: 'STAGED', receiptId: 'receipt' }
    }
    assert.equal((await lane.poll({ live })).status, 'IDLE')
    assert.ok(node.journal.claim(saved))
    node.journal.remember(saved, { bindingDigest: 'a'.repeat(64), workEpoch: '1', nativeEpoch: '1' })
    if (expired) now = 120000
    else node.rememberReadiness(false, now)
    late.resolve({ items: [team, saved] })
    await wake.promise
    const report = await lane.poll({ live })
    await Promise.all(lane.jobs.values())
    assert.equal(report.processed, 1)
    assert.equal(report.deferred, 1)
    assert.equal(receipts, 1)
    assert.deepEqual(node.journal.unresolved(), [])
    assert.deepEqual(started, [])
    assert.equal(live.slots.active.size + live.slots.waiters.size, 0)
    node.rememberReadiness(true, now)
    pages.team = () => ({ items: [team] })
    assert.equal((await lane.poll({ live })).processed, 1)
    await Promise.all(lane.jobs.values())
    assert.deepEqual(started, [team.executionId], 'the stale page must not burn the claim')
    assert.deepEqual(errors, [])
  }
})
