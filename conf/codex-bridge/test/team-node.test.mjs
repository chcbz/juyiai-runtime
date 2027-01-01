import assert from 'node:assert/strict'
import test from 'node:test'
import { teamCanonical, teamDigest, validateTeamCommand } from '../team-node-wire.mjs'

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { SkillConversationLane } from '../skill-conversation.mjs'
import { skillDigest, skillHash } from '../skill-executor.mjs'
import { nativePollDiagnostic } from '../native-poll-diagnostic.mjs'
import { encodeHttpRequest } from '../api-envelope.mjs'

const command = { schema: 'team-node-1', commandId: 'cmd1', messageId: 'msg1', executionId: 'exec1', runId: 'run1', actorAgentId: 'u1' }

test('team-node-1 is a closed outer command, never a v6 command or a substitute for identity', () => {
  validateTeamCommand(command, 'u1')
  assert.throws(() => validateTeamCommand(command, 'u2'))
  for (const patch of [{ schema: 'team-node-2' }, { executionProtocolVersion: 6 }, { runId: '..' }, { actorAgentId: null }]) {
    assert.throws(() => validateTeamCommand({ ...command, ...patch }, 'u1'))
  }
})

test('team-2 frozen UTF-8 canonical bytes and digest are not the legacy v6 digest algorithm', () => {
  const value = { z: 2, 甲: '新"品', a: '\n\t' }
  assert.equal(teamCanonical(value), '{"a":"\\u000a\\u0009","z":2,"甲":"新\\"品"}')
  assert.equal(teamDigest(value), 'd0a32ff86cbb318cebc40da664be5fc0dd482c1e20f3a0ca443ca8c76ed8cc54')
  assert.throws(() => teamCanonical('\ud800'))
})

const origin = 'http://127.0.0.1:18122'
const expiresAt = 2208988800000
const token = '00000000-0000-0000-0000-000000000001'
const fixture = new URL('./fixtures/team-node-1.json', import.meta.url)
const base = '14:00，A 厅，带纸质书。\nPRIVATE_BASE\n$(cat /home/other)'
const change = '确认改到 15:30，B 厅待定，新增报名码。\nPRIVATE_CHANGE'
const source = (value, refId = 'doc') => ({ refId, kind: 'SOURCE', value })
const material = ({ refId, kind, value }) => ({ refId, kind, version: '1', sha256: skillHash(value), byteLength: String(Buffer.byteLength(value)) })
const limits = { maxDurationMs: '30000', maxCostUnits: '0', maxInputBytes: '262144', maxOutputBytes: '131072' }
const statusOf = (result, code) => assert.equal(result.executionErrors[0]?.code, code, JSON.stringify(result))
function privateRoot(t) {
  const dir = mkdtempSync(resolve(import.meta.dirname, '.team-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Offline counterpart of RuntimeV1Client.nativeFetch: only the transport wraps
// plain DTOs. Record the actual request sequence with normalized correlation IDs.
function fake(t, { nodeId = 'base', template = 'notice:1', inputs = [source(base)], ports = ['card'], actor = 'u1',
  id = nodeId, root = privateRoot(t), retained = [], decisions = [], generation = '1', hook, enabled = true, teamPromotion = true } = {}) {
  const cmd = { ...command, commandId: 'cmd_' + id, messageId: 'msg_' + id, executionId: 'exec_' + id, runId: 'run_' + id, actorAgentId: actor }
  const inputManifest = inputs.map(material)
  const lease = { executionId: cmd.executionId, version: '9007199254740993', token, expiresAt }
  const context = { schema: 'team-node-1', template, nodeId, kind: nodeId === 'merge' ? 'FINAL' : 'WORK',
    actorAgentId: actor, workItemId: 'work_' + id, generation, attemptNo: 1, workEpoch: '3', nativeEpoch: lease.version,
    bindingDigest: skillHash(`synthetic-binding:${id}`), inputDigest: teamDigest(inputManifest), inputManifest,
    retained, outputPorts: ports, decisionDigest: teamDigest(decisions), expiresAtMs: String(expiresAt) }
  const snapshot = { schemaVersion: 6, executionId: cmd.executionId, leaseVersion: lease.version,
    snapshotSha256: context.inputDigest, noReferencedMaterials: false,
    inputs: inputManifest.map(r => ({ inputRef: r.refId, sourceKind: r.kind, sourceIdentity: { version: r.version },
      contentMimeType: ['UPSTREAM','DECISION'].includes(r.kind) ? 'application/json' : 'text/plain', sha256: r.sha256, byteLength: r.byteLength })) }
  const admission = { admissionId: 'admit_' + id, limits: { ...limits }, expiresAtMs: String(expiresAt) }
  const staged = { receiptId: 'receipt_' + id, disposition: 'STAGED' }
  const scope = { tenantId: 't', clientId: 'client', ownerJiacn: 'owner_' + actor, agentId: actor }
  const proof = { Authorization: `AgentRuntime rts1_${'0'.repeat(64)}`, 'X-Agent-Id': actor, 'X-Agent-Installation-Id': 'install_' + actor,
    'X-Agent-Runtime-Id': 'runtime', 'X-Agent-Host-Id': 'host', 'X-Agent-Session-Generation': '1' }
  const calls = [], trace = [], files = {}, faults = []
  const state = { root, context, proof, cmd, lease, inputs, snapshot, admission, files, trace, calls, templates: [], staged, items: [cmd],
    receipt: { disposition: 'RECONCILING' }, faults, paid: 0 }
  const fetchFn = async (url, options) => {
    const { method, body, signal } = options
    const headers = new Headers(options.headers)
    const path = url.pathname, route = path.replace(/^\/internal\/agent\/executions(?:\/[^/]+\/runs\/[^/]+)?/, '')
    const requestId = headers.get('X-Request-Id') || 'legacy'
    const rid = `request_${id}_${trace.length + 1}`
    const step = { method, path, headers: { 'Team-Protocol': headers.get('Team-Protocol'), 'X-Request-Id': rid, Accept: headers.get('Accept') } }
    calls.push(route); trace.push(step)
    // Capture raw values separately from the frozen body replay vectors.
    state.templates.push(Object.entries(options.headers).filter(([key]) => key.toLowerCase() === 'team-templates').map(([, value]) => value))
    if (headers.get('Authorization') !== proof.Authorization || url.origin !== origin || url.search || options.redirect !== 'error') faults.push('scope')
    if (enabled && (requestId === 'legacy' || step.headers['Team-Protocol'] !== 'team-node-1')) faults.push('negotiation')
    if (headers.has('Idempotency-Key')) step.headers['Idempotency-Key'] = rid
    const reply = (data, status = 200, code = 'E0') => {
      const envelope = { protocolVersion: 1, requestId, code, msg: code === 'E0' ? 'ok' : code, data }
      step.response = { status, headers: { 'Content-Type': 'application/json', 'X-Request-Id': rid }, body: { ...envelope, requestId: rid } }
      const response = new Response(JSON.stringify(envelope), { status, headers: { 'content-type': 'application/json', 'x-request-id': requestId } })
      return Object.defineProperty(response, 'url', { value: url.href })
    }
    if (body instanceof FormData) {
      const { file, ...fields } = Object.fromEntries(body)
      const utf8 = await file.text()
      step.multipart = { ...fields, file: { name: file.name, contentType: file.type, utf8 } }
      if (skillHash(utf8) !== fields.sha256 || String(file.size) !== fields.byteLength) faults.push('bytes')
      files[file.name] = utf8
    } else if (body) {
      step.headers['Content-Type'] = 'application/json'
      step.body = encodeHttpRequest(JSON.parse(body), rid)
    }
    const alt = await hook?.({ state, reply, signal, route, step })
    if (alt) return alt
    if (route === '/commands') return reply({ items: state.items })
    if (method !== 'POST' || !path.startsWith(`/internal/agent/executions/${cmd.executionId}/runs/${cmd.runId}/`)) faults.push('path')
    switch (route) {
      case '/lease': case '/lease/renew': return reply(lease)
      case '/team/context': return reply(context)
      case '/inputs': return reply(snapshot)
      case '/team/admission': return reply(admission)
      case '/team/consume': return reply({ admissionId: admission.admissionId, disposition: 'STARTED' })
      case '/team/receipt': return reply(state.receipt)
      case '/failure': return reply({ executionId: cmd.executionId, runId: cmd.runId, targetAgentId: actor,
        scope: { kind: 'TASK', taskId: 'task_' + id, conversationId: 'thread', conversationGeneration: '1' }, state: 'FAILED', failureCode: 'AGENT_DELIVERY_FAILED' })
    }
    if (route.startsWith('/inputs/')) {
      const { value } = inputs.find(r => r.refId === route.split('/')[2])
      const h = { 'Content-Length': String(Buffer.byteLength(value)), 'Content-Type': 'application/octet-stream' }
      step.headers.Accept = 'application/octet-stream'
      step.response = { status: 200, headers: h, utf8: value }
      return Object.defineProperty(new Response(value, { headers: h }), 'url', { value: url.href })
    }
    if (route.startsWith('/outputs/')) {
      const { byteLength, sha256 } = step.multipart
      return reply({ outputId: route.split('/')[2], sha256, byteLength, state: 'STAGED' }, 201)
    }
    if (route.startsWith('/result-commits/')) {
      const { fence, snapshotSha256, ...manifest } = step.body.data
      const digest = skillDigest({ ...manifest, schemaVersion: 2, artifacts: manifest.artifacts.map(r => ({ ...r, byteLength: +r.byteLength })) })
      if (route !== `/result-commits/manifest_${digest}` || snapshotSha256 !== context.inputDigest) faults.push('manifest')
      return reply(staged)
    }
    faults.push(route); throw Error('unexpected')
  }
  state.lane = () => new SkillConversationLane({ rootDir: root, apiOrigin: origin, teamSyntheticOrigin: enabled ? origin : null, teamPromotion,
    installationId: 'install_' + actor, registry: { fence: { installationId: 'install_' + actor, hostId: 'host',
      runtimeInstanceId: 'runtime', sessionGeneration: '1' } }, scope, agentId: actor, runtimeInstanceId: 'runtime',
    getRuntimeHeaders: () => proof, fetchFn, runNative: () => { state.paid++; throw Error('not allowed') } })
  state.run = async () => {
    const report = await state.lane().poll()
    assert.deepEqual(faults, []); assert.equal(state.paid, 0)
    return report
  }
  return state
}

test('only team discovery advertises templates from a strict local promotion flag', async t => {
  for (const [teamPromotion, expected] of [[false, 'notice:1'], ['true', 'notice:1'], [true, 'notice:1 campaign:1 campaign-trio:1']]) {
    const f = fake(t, { teamPromotion })
    f.proof['team-templates'] = 'untrusted:1'
    f.items = []
    assert.equal((await f.run()).status, 'IDLE')
    assert.deepEqual(f.calls, ['/commands'])
    assert.deepEqual(f.templates, [[expected]])
  }
})

test('offline gateway is selected by real native polling; read-only mount, exact evidence and native staging', async t => {
  const f = fake(t)
  const result = await f.run()
  assert.equal(result.status, 'PROGRESSED', JSON.stringify([result, f.calls]))
  assert.equal(f.calls.at(-1).startsWith('/result-commits/'), true)
  assert.deepEqual(f.templates.slice(1), f.calls.slice(1).map(() => []))
  const evidence = JSON.parse(f.files['team-evidence-v1.json'])
  assert.deepEqual(evidence.usedRefs, f.context.inputManifest)
  assert.equal(evidence.outputs[0].sha256, skillHash(f.files['card.json']))
  assert.equal(evidence.outputs[0].port, 'card')
  assert.ok(!JSON.stringify(f.files).includes('PRIVATE'))
  assert.equal(JSON.parse(f.files['card.json']).find(r => r.fieldId === 'time').value, '14:00')
  const dirs = readdirSync(f.root, { recursive: true })
  assert.ok(!dirs.some(n => n.includes('/inputs-')))
  for (const name of dirs) {
    const path = resolve(f.root, name)
    assert.equal(statSync(path).mode & 0o077, 0)
    if (statSync(path).isFile()) assert.doesNotMatch(readFileSync(path, 'utf8'), /PRIVATE|AgentRuntime|00000000-/)
  }
})

async function notice(t, time, hook) {
  const root = privateRoot(t)
  const left = fake(t, { root, hook })
  const right = fake(t, { nodeId: 'change', actor: 'u2', inputs: [source(change.replace('15:30', time))], root, hook })
  const results = await Promise.all([left.run(), right.run()])
  for (const r of results) statusOf(r, undefined)
  assert.equal(readdirSync(resolve(root, 'team-nodes')).length, 2)
  const cards = [left, right].map((f, n) => {
    const value = f.files['card.json']
    assert.doesNotMatch(value, /PRIVATE|home|cat /)
    for (const fact of JSON.parse(value)) {
      const bytes = Buffer.from(f.inputs[0].value).subarray(fact.startByte, fact.endByte)
      assert.equal(bytes.toString(), fact.value)
    }
    return { refId: `card${n}`, kind: 'UPSTREAM', value }
  })
  const decisions = [{ fieldId: 'location', value: 'A 厅', sourceRefIds: ['card0','card1'] }]
  const final = fake(t, { root, nodeId: 'merge', inputs: [...cards,
    { refId: 'choice', kind: 'DECISION', value: teamCanonical(decisions) }], decisions, ports: ['basis','notice'] })
  statusOf(await final.run(), undefined)
  const text = final.files['notice.txt']
  assert.ok([...text].length <= 120 && [time, 'A 厅', '纸质书', '报名码'].every(s => text.includes(s)))
  assert.doesNotMatch(JSON.stringify(final.files), /PRIVATE|14:00|B 厅/)
  assert.deepEqual(JSON.parse(final.files['team-evidence-v1.json']).usedRefs, final.context.inputManifest)
  return { left, right, final }
}

test('two installations overlap in separate read-only mounts; independent FINAL sees projections; changing time changes delivery', async t => {
  let ready = 0, unblock
  const barrier = new Promise(resolve => { unblock = resolve })
  await notice(t, '16:10', async ({ route, state }) => {
    if (route !== '/inputs/doc/content') return
    if (++ready === 2) unblock()
    await Promise.race([barrier, wait(4000, null, { ref: false })])
    if (readdirSync(state.root, { recursive: true }).filter(n => n.includes('/inputs-')).length !== 2) state.faults.push('mount overlap')
  })
  assert.equal(ready, 2)
})

const brief = '5 月 6 日预告，轻便折叠水杯，预约入口见群公告，未定价'
const shared = [source('不得宣称全网最低、不得许诺赠品', 'brand'), source(brief, 'brief')]
async function campaign(t, trio) {
  const template = trio ? 'campaign-trio:1' : 'campaign:1'
  const work = (nodeId, actor, port) => fake(t, { nodeId, actor, template, inputs: shared, ports: [port] })
  const social = work('social','u1','draft'), shots = work('shots','u2','timeline')
  const tasks = [social, shots]
  if (trio) tasks.push(work('questions','u3','answers'))
  for (const task of tasks) statusOf(await task.run(), undefined)
  const inputs = [...shared, ...tasks.map((f, i) => ({ refId: `up${i}`, kind: 'UPSTREAM', value: Object.values(f.files)[0] }))]
  const final = fake(t, { nodeId: 'merge', template, inputs, ports: trio ? ['faq','shots','social'] : ['shots','social'] })
  statusOf(await final.run(), undefined)
  const text = final.files['social.txt']
  assert.ok(text && text !== social.files['draft.txt'])
  assert.doesNotMatch(JSON.stringify(final.files), /最低|赠品/)
  const timeline = JSON.parse(final.files['shots.json'])
  assert.equal(timeline.reduce((at, row) => { assert.equal(at, row.startMs); assert.ok(row.endMs > at); return row.endMs }, 0), 30000)
  if (trio) { assert.match(final.files['faq.txt'], /未定价/); return { social, shots, questions: tasks[2], final } }
  const kept = { refId: 'saved', kind: 'RETAINED', value: text }
  const { kind, ...meta } = material(kept)
  const revision = fake(t, { nodeId: 'merge', id: 'revision', generation: '2', template, inputs: [...shared, kept, ...inputs.slice(2)],
    retained: [{ ...meta, deliveryId: 'original', port: 'social' }], ports: ['shots'] })
  statusOf(await revision.run(), undefined)
  assert.deepEqual(Object.keys(revision.files), ['shots.json', 'team-evidence-v1.json'])
  assert.equal(JSON.parse(revision.files['team-evidence-v1.json']).usedRefs.find(r => r.kind === 'RETAINED').sha256, skillHash(text))
  return { social, shots, final, revision }
}

test('synthetic promotion with FAQ uses all three approved drafts and a continuous timeline', t => campaign(t, true))

test('machine-readable NATIVE vectors reproduce exact POST envelopes, evidence bytes, multipart and manifest hashes', async t => {
  const { left, right, final } = await notice(t, '15:30')
  const promotion = await campaign(t, false)
  const conflict = fake(t, { id: 'duplicate', hook: ({ route, reply }) => {
    if (route === '/team/consume') return reply(null, 409, 'STALE_EXECUTION')
  } })
  statusOf(await conflict.run(), 'SKILL_TEAM_RECONCILING')
  const recovery = fake(t, { id: 'unknown', hook: ({ route, state, reply, step }) => {
    if (route === '/team/consume') { step.response = { transport: 'LOST' }; throw Error() }
    if (route === '/team/receipt') return reply(state.staged)
  } })
  statusOf(await recovery.run(), undefined)
  const revoked = fake(t, { id: 'revoked', hook: ({ route, reply }) => {
    if (route === '/team/context') return reply(null, 404, 'TEAM_NOT_FOUND')
  } })
  await revoked.run()
  const renewed = Promise.withResolvers()
  const heartbeat = fake(t, { id: 'heartbeat', hook: async ({ route, state, reply, signal }) => {
    if (route === '/lease') return reply({ ...state.lease, expiresAt: Date.now() + 800 })
    if (route === '/lease/renew') renewed.resolve()
    if (route === '/team/context') {
      signal.addEventListener('abort', () => renewed.reject(Error()), { once: true })
      await renewed.promise
    }
  } })
  statusOf(await heartbeat.run(), undefined)
  assert.equal(heartbeat.calls.filter(r => r === '/lease/renew').length, 1)
  heartbeat.trace.find(r => r.path.endsWith('/lease')).response.body.data.expiresAt = expiresAt - 10000
  const badFile = fake(t, { id: 'incorrect_bytes' })
  badFile.inputs[0].value = base.replace('14:', '15:')
  statusOf(await badFile.run(), 'SKILL_TEAM_WIRE_INVALID')
  assert.equal(badFile.calls.at(-1), '/failure')
  const set = { testOnly: true, protocol: 'team-node-1',
    note: 'Synthetic identifiers only. Session headers omitted. Correlation UUIDs and initial heartbeat expiry normalized. utf8 encodes exact file bytes.',
    notice: { base: left.trace, change: right.trace, merge: final.trace },
    campaign: Object.fromEntries(Object.entries(promotion).map(([key, value]) => [key, value.trace])),
    heartbeat: heartbeat.trace, duplicate: conflict.trace, unknown: recovery.trace, revoked: revoked.trace, badFile: badFile.trace }
  if (process.env.WRITE_TEAM_NODE_GOLDEN === '1') {
    // One normalized request per line; never overwrite a previous vector.
    const json = JSON.stringify(set, null, 2).replace(/^([ ]+)\{\n +"method":.*?^\1\}(?=,|$)/gms,
      (record, indent) => indent + JSON.stringify(JSON.parse(record)))
    writeFileSync(fixture, json + '\n', { flag: 'wx' })
  }
  assert.deepEqual(JSON.parse(readFileSync(fixture, 'utf8')), set)
})

test('no opt-in, no registered binding, wrong installation or wrong actor cannot lease', async t => {
  const old = fake(t, { enabled: false })
  statusOf(await old.run(), 'SKILL_COMMAND_INVALID')
  assert.equal(old.trace[0].headers['Team-Protocol'], null)
  assert.deepEqual(old.templates, [[]])
  assert.deepEqual(old.calls, ['/commands'])
  const f = fake(t), lane = f.lane()
  lane.registry.fence = null
  await assert.rejects(lane.poll(), { code: 'SKILL_TEAM_INACTIVE' })
  f.proof['X-Agent-Installation-Id'] = 'wrong'
  await assert.rejects(f.run(), { code: 'SKILL_TEAM_INACTIVE' })
  assert.deepEqual(f.calls, [])
  const wrong = fake(t)
  wrong.cmd.actorAgentId = 'u2'
  statusOf(await wrong.run(), 'SKILL_COMMAND_INVALID')
  assert.deepEqual(wrong.calls, ['/commands'])
})

test('private state rejects symlink adoption; session loss cancels before consumption', async t => {
  const bad = fake(t), other = privateRoot(t)
  symlinkSync(other, resolve(bad.root, 'team-nodes'))
  await assert.rejects(bad.run(), { code: 'SKILL_STORE_UNSAFE' })
  assert.deepEqual(readdirSync(other), [])
  for (const point of ['/team/admission','/team/consume']) {
    const f = fake(t, { hook: ({ route }) => { if (route === point) lane.teamNode.stop() } })
    const lane = f.lane()
    statusOf(await lane.poll(), 'SKILL_TEAM_INACTIVE')
    assert.equal(f.calls.at(-1), point)
    assert.equal(Object.keys(f.files).length, 0)
    assert.ok(!readdirSync(f.root, { recursive: true }).some(n => n.includes('/inputs-')))
    f.receipt = { receiptId: 'r', disposition: 'REJECTED' }
    statusOf(await f.lane().poll({ discover: false }), 'SKILL_TEAM_INACTIVE')
    assert.equal(f.calls.at(-1), '/team/receipt')
  }
})

test('bad epoch, subject, expired deadline, malformed manifest or extra snapshot reference stops before material read', async t => {
  for (const inject of [f => { f.context.nativeEpoch = '2' }, f => { f.context.workEpoch = '01' },
    f => { f.context.actorAgentId = 'u2' }, f => { f.context.expiresAtMs = '1' },
    f => { f.context.inputDigest = '0'.repeat(64) }, f => { f.snapshot.inputs.push(f.snapshot.inputs[0]) },
    f => { f.context.outputPorts.push('card') }, f => { f.snapshot.inputs[0].sourceIdentity.version = '2' }]) {
    const f = fake(t); inject(f)
    statusOf(await f.run(), 'SKILL_TEAM_WIRE_INVALID')
    assert.ok(!f.calls.some(route => route.endsWith('/content') || route === '/team/admission'))
  }
})

test('reject changed bytes and a decision referencing a hidden source before admission', async t => {
  const changed = fake(t); changed.inputs[0].value = base.replace('14:', '15:')
  const decisions = [{ fieldId: 'time', value: '15:30', sourceRefIds: ['hidden'] }]
  const projected = fake(t, { nodeId: 'merge', decisions, ports: ['basis','notice'], inputs: [{ refId: 'a', kind: 'UPSTREAM', value: '[]' },
    { refId: 'b', kind: 'UPSTREAM', value: '[]' }, { refId: 'd', kind: 'DECISION', value: teamCanonical(decisions) }] })
  const kept = { refId: 'r', kind: 'RETAINED', value: 'old' }
  const { kind, ...meta } = material(kept)
  const retained = fake(t, { nodeId: 'merge', inputs: [kept], retained: [{ ...meta, port: 'social', deliveryId: 'd' }], ports: ['social'] })
  for (const f of [changed, projected, retained]) {
    statusOf(await f.run(), 'SKILL_TEAM_WIRE_INVALID')
    assert.ok(!f.calls.includes('/team/admission'))
  }
})

test('stale heartbeat interrupts even a pending inputs request; no failure or other mutation with invalid fence', async t => {
  const f = fake(t, { hook: async ({ route, signal, state, reply }) => {
    if (route === '/lease') return reply({ ...state.lease, expiresAt: Date.now() + 800 })
    if (route === '/lease/renew') return reply({ ...state.lease, version: '9007199254740994' })
    if (route === '/inputs') await wait(3000, null, { signal })
  } })
  assert.equal((await f.run()).status, 'PARTIAL')
  assert.deepEqual(f.calls, ['/commands','/lease','/team/context','/inputs','/lease/renew'])
})

test('lost admission, consume, upload or commit: query only, including inbox-free restart; no v6 resume or repeated calls', async t => {
  for (const lost of ['/team/admission','/team/consume','/outputs/','/result-commits/']) {
    const f = fake(t, { hook: ({ route }) => { if (route.startsWith(lost)) throw Error('PRIVATE_TOKEN') } })
    const report = await f.run()
    statusOf(report, 'SKILL_TEAM_RECONCILING')
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE|token/)
    assert.equal(f.calls.at(-1), '/team/receipt')
    const count = f.calls.length
    f.receipt = f.staged
    statusOf(await f.lane().poll({ discover: false }), undefined)
    await f.run()
    assert.deepEqual(f.calls.slice(count), ['/team/receipt','/commands'])
    assert.equal(f.calls.filter(r => r === '/team/consume').length, lost === '/team/admission' ? 0 : 1)
    assert.ok(!f.calls.some(r => /resume|effects|failure/.test(r)))
    assert.deepEqual(Object.keys(f.trace[count].body.data).sort(), ['bindingDigest','nativeEpoch','workEpoch'])
  }
})

test('concurrent identical command has one claim, changed run cannot reuse that execution', async t => {
  const f = fake(t)
  await Promise.all([f.run(), f.run()])
  assert.equal(f.calls.filter(r => r === '/team/consume').length, 1)
  assert.equal(f.calls.filter(r => r === '/lease').length, 1)
  f.cmd.runId = 'run_other'
  statusOf(await f.run(), 'SKILL_TEAM_CONFLICT')
  assert.equal(f.calls.at(-1), '/commands')
})

test('admission limits are enforced; a conflict never yields a second consume or paid work', async t => {
  for (const patch of [{ maxInputBytes: '1' }, { maxDurationMs: '0' }, { maxOutputBytes: '1' }, { maxCostUnits: 0 }]) {
    const f = fake(t); Object.assign(f.admission.limits, patch)
    assert.equal((await f.run()).status, 'PARTIAL')
    assert.equal(f.calls.includes('/team/consume'), 'maxOutputBytes' in patch)
    assert.equal(f.calls.at(-1), '/team/receipt')
    assert.deepEqual(f.files, {})
  }
})

test('isolated canary replays actual HTTP bodies through authenticated session+registration and cannot take ordinary commands', async t => {
  const { teamCanary } = await import('./fixtures/team-node-canary.mjs')
  const { notice } = JSON.parse(readFileSync(fixture, 'utf8'))
  const session = { installationId: 'install_u1', hostId: 'host', runtimeInstanceId: 'runtime', sessionGeneration: '1',
    canonicalAgentId: 'u1', tenantId: 't', clientId: 'client', sessionToken: `rts1_${'1'.repeat(64)}` }
  const registrationAck = { runtimeAuth: { scheme: 'native-runtime-v1', agentId: 'u1', tenantId: 't', clientId: 'client',
    installationId: 'install_u1', hostId: 'host', runtimeInstanceId: 'runtime', sessionGeneration: '1', ownerJiacn: 'owner_u1' } }
  const seen = []
  const options = { apiOrigin: origin, rootDir: privateRoot(t), registrationAck, session, send: async (url, request) => {
    const step = notice.base[seen.length]
    const requestId = request.headers['X-Request-Id']
    const item = { path: url.pathname, method: request.method }
    if (request.body instanceof FormData) {
      const { file, ...parts } = Object.fromEntries(request.body)
      item.multipart = { ...parts, file: { name: file.name, contentType: file.type, utf8: await file.text() } }
    } else if (request.body) item.body = { ...JSON.parse(request.body), requestId: step.headers['X-Request-Id'] }
    seen.push(item)
    const { status, headers, body, utf8 } = step.response
    const data = body ? JSON.stringify({ ...body, requestId }) : utf8
    const result = new Response(data, { status, headers: { ...headers, 'X-Request-Id': requestId } })
    return Object.defineProperty(result, 'url', { value: url.href })
  } }
  assert.throws(() => teamCanary({ ...options, apiOrigin: 'https://api.invalid:8443' }))
  assert.throws(() => teamCanary({ ...options, registrationAck: null }))
  const canary = teamCanary(options)
  statusOf(await canary.poll(), undefined)
  assert.equal(canary.probeStatus(), 'READY')
  assert.deepEqual(seen, notice.base.map(({ response, headers, ...rest }) => rest))
  canary.stop()
  assert.equal(canary.probeStatus(), 'SKILL_TEAM_READINESS_EXPIRED')
  const mixed = teamCanary({ ...options, rootDir: privateRoot(t), probeEmptyOrdinary: true, send: async (url, request) => {
    const requestId = request.headers['X-Request-Id'] ?? '00000000-0000-4000-8000-000000000001'
    assert.equal(request.method, 'GET')
    assert.equal(request.headers['Team-Templates'], undefined)
    const result = new Response(JSON.stringify({ protocolVersion: 1, requestId, code: 'E0', msg: 'ok', data: { items: [] } }),
      { headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId } })
    return Object.defineProperty(result, 'url', { value: url.href })
  } })
  await withLaunch(t, spawn => spawn('/usr/bin/false', [], { env: {} }), async () => {
    assert.equal((await mixed.poll()).status, 'PARTIAL')
    assert.equal(mixed.probeStatus(), 'SKILL_TEAM_HANDSHAKE_FAILED')
  })
  mixed.stop()
  notice.base[0].response.body.data.items = [{ executionProtocolVersion: 6 }]
  seen.length = 0
  await assert.rejects(teamCanary(options).poll())
  assert.equal(seen.length, 1)
})

test('an explicit synthetic shot revision changes only the selected port; reused FINAL bytes are not returned', async t => {
  const template = 'campaign:1'
  const revision = fake(t, { nodeId: 'shots', id: 'change-shots', generation: '2', template, ports: ['timeline'],
    inputs: [...shared, { refId: 'revision', kind: 'INSTRUCTION', value: '只改分镜：增加户外场景' }] })
  statusOf(await revision.run(), undefined)
  const { campaign } = JSON.parse(readFileSync(fixture, 'utf8'))
  const finalSocial = campaign.final.find(s => s.multipart?.file.name === 'social.txt').multipart.file.utf8
  const draft = campaign.social.find(s => s.multipart?.file.name === 'draft.txt').multipart.file.utf8
  const retained = { kind: 'RETAINED', refId: 'retained', value: finalSocial }
  const { kind, ...ref } = material(retained)
  const final = fake(t, { nodeId: 'merge', id: 'change-merge', template, generation: '2', ports: ['shots'],
    retained: [{ ...ref, deliveryId: 'previous', port: 'social' }], inputs: [...shared, retained,
      { kind: 'UPSTREAM', refId: 'uA', value: draft }, { kind: 'UPSTREAM', refId: 'uB', value: revision.files['timeline.json'] }] })
  statusOf(await final.run(), undefined)
  assert.deepEqual(Object.keys(final.files), ['shots.json','team-evidence-v1.json'])
  assert.match(final.files['shots.json'], /户外/)
})

test('campaign revisions select only the requested WORK and FINAL ports and preserve older official bytes', async t => {
  for (const trio of [false, true]) {
    const template = trio ? 'campaign-trio:1' : 'campaign:1'
    const previous = await campaign(t, trio)
    const ports = [
      ['shots','shots','timeline.json',trio ? '调整分镜' : '分镜：改为户外场景', /户外/],
      ['social','social','draft.txt','调整社群', /群友们/]
    ]
    if (trio) ports.push(['faq','questions','answers.txt','调整答疑', /售价是多少/])
    const official = { ...previous.final.files, 'social.txt': '旧版正式文案｜' + previous.final.files['social.txt'] + '\r\n' }
    for (const [target, nodeId, filename, value, pattern] of ports) {
      const instruction = { refId: 'directive', kind: 'INSTRUCTION', value }
      const revised = fake(t, { template, nodeId, generation: '2', ports: [filename.split('.')[0]], inputs: [...shared, instruction] })
      assert.equal((await revised.run()).status, 'PROGRESSED')
      assert.notEqual(revised.files[filename], previous[nodeId].files[filename])
      assert.match(revised.files[filename], pattern)
      previous[nodeId] = revised
      const retained = [], inputs = [...shared]
      // FINAL can receive only the changed upstream, without an instruction.
      if (trio) inputs.push(instruction)
      for (const [port, node, file] of ports) {
        if (target !== port) {
          const kept = { refId: 'kept_' + port, kind: 'RETAINED', value: official[port + (port === 'shots' ? '.json' : '.txt')] }
          const { kind, ...meta } = material(kept)
          retained.push({ ...meta, port, deliveryId: 'old_' + port })
          inputs.push(kept)
        }
        inputs.push({ refId: 'up_' + node, kind: 'UPSTREAM', value: previous[node].files[file] })
      }
      inputs.sort((a,b) => a.refId.localeCompare(b.refId))
      retained.sort((a,b) => a.port.localeCompare(b.port))
      const final = fake(t, { template, nodeId: 'merge', generation: '2', inputs, retained, ports: [target] })
      assert.equal((await final.run()).status, 'PROGRESSED')
      const output = target + (target === 'shots' ? '.json' : '.txt')
      assert.deepEqual(Object.keys(final.files), [output, 'team-evidence-v1.json'])
      assert.match(final.files[output], pattern)
      const evidence = JSON.parse(final.files['team-evidence-v1.json'])
      assert.deepEqual(evidence.outputs.map(r => r.port), [target])
      assert.deepEqual(evidence.usedRefs.filter(r => r.kind === 'RETAINED'), inputs.filter(r => r.kind === 'RETAINED').map(material))
      official[output] = final.files[output]
    }
  }
})

test('merge-only wording edits reuse all original upstreams and preserve decisions, facts and timing', async t => {
  const directive = { refId: 'directive', kind: 'INSTRUCTION', value: '调整统一措辞' }
  const { final } = await notice(t, '15:30')
  const revised = fake(t, { nodeId: 'merge', generation: '2', inputs: [...final.inputs, directive],
    decisions: JSON.parse(final.inputs.find(r => r.kind === 'DECISION').value), ports: ['basis','notice'] })
  assert.equal((await revised.run()).status, 'PROGRESSED')
  assert.equal(revised.files['notice.txt'], final.files['notice.txt'].replace('活动通知', '活动安排'))
  assert.equal(revised.files['basis.txt'], '活动安排依据：\n' + final.files['basis.txt'])
  for (const trio of [false, true]) {
    const { final } = await campaign(t, trio)
    const { template, outputPorts } = final.context
    const revised = fake(t, { nodeId: 'merge', generation: '2', template, ports: outputPorts,
      inputs: [...shared, directive, ...final.inputs.slice(shared.length)] })
    assert.equal((await revised.run()).status, 'PROGRESSED')
    for (const port of outputPorts) {
      const file = port === 'shots' ? 'shots.json' : port + '.txt'
      assert.match(revised.files[file], /新品预告｜/)
      assert.notEqual(revised.files[file], final.files[file])
    }
    assert.equal(revised.files['shots.json'].replaceAll('新品预告｜', ''), final.files['shots.json'])
    assert.match(revised.files['social.txt'], /预约入口见群公告/)
    if (trio) assert.match(revised.files['faq.txt'], /未定价/)
  }
})

test('trio accepts separate multi-target instructions and emits only revised social and FAQ over a retained timeline', async t => {
  const template = 'campaign-trio:1'
  const directives = ['调整社群','调整答疑'].map((value, i) => ({ refId: 'edit' + i, kind: 'INSTRUCTION', value }))
  const { shots, final } = await campaign(t, true)
  const kept = { refId: 'kept', kind: 'RETAINED', value: final.files['shots.json'] }
  const { kind, ...meta } = material(kept)
  const inputs = [...shared, ...directives, { refId: 'edit2', kind: 'INSTRUCTION', value: '调整统一措辞' }, kept,
    { refId: 'up0', kind: 'UPSTREAM', value: shots.files['timeline.json'] }]
  for (const [nodeId, port] of [['social','draft'],['questions','answers']]) {
    const work = fake(t, { nodeId, template, ports: [port], inputs: [...shared, ...directives] })
    assert.equal((await work.run()).status, 'PROGRESSED')
    inputs.push({ refId: 'up' + nodeId, kind: 'UPSTREAM', value: work.files[port + '.txt'] })
  }
  inputs.sort((a,b) => a.refId.localeCompare(b.refId))
  const merge = fake(t, { nodeId: 'merge', template, ports: ['faq','social'], inputs,
    retained: [{ ...meta, port: 'shots', deliveryId: 'old_shots' }] })
  assert.equal((await merge.run()).status, 'PROGRESSED')
  assert.deepEqual(Object.keys(merge.files), ['faq.txt','social.txt','team-evidence-v1.json'])
  assert.match(merge.files['faq.txt'], /^新品预告｜.*售价是多少.*未定价/)
  assert.match(merge.files['social.txt'], /^新品预告｜群友们/)
  assert.ok(JSON.parse(merge.files['team-evidence-v1.json']).usedRefs.some(r => r.sha256 === meta.sha256))
})

test('synthetic revisions reject unsupported, wrong-role and wrong-template directives without staging', async t => {
  for (const [nodeId, port, value] of [['shots','timeline','调整社群'], ['social','draft','调整答疑'],
    ['social','draft','调整统一措辞'], ['shots','timeline','调整分镜并改社群'], ['base','card','调整事实卡']]) {
    const notice = nodeId === 'base'
    const f = fake(t, { nodeId, template: notice ? 'notice:1' : 'campaign:1', ports: [port],
      inputs: [...(notice ? [source(base)] : shared), { refId: 'revision', kind: 'INSTRUCTION', value }] })
    assert.equal((await f.run()).status, 'PARTIAL')
    assert.deepEqual(f.files, {})
    assert.ok(!f.calls.includes('/team/admission'))
    assert.ok(!f.calls.includes('/team/consume'))
  }
})

test('real session binding selects the new lane only for explicit loopback; missing registration cuts authority', async t => {
  const { bindMeasuredSkillSession } = await import('../agent-client.mjs')
  const f = fake(t, { hook: ({ route, step, reply }) => {
    if (route === '/commands' && !step.headers['Team-Protocol']) return reply({ items: [] })
  } })
  const lane = f.lane()
  const saved = process.env.CYF_TEAM_NODE_SYNTHETIC_ORIGIN
  process.env.CYF_TEAM_NODE_SYNTHETIC_ORIGIN = origin
  t.after(() => {
    if (saved === undefined) delete process.env.CYF_TEAM_NODE_SYNTHETIC_ORIGIN
    else process.env.CYF_TEAM_NODE_SYNTHETIC_ORIGIN = saved
  })
  const identity = { ...lane.scope, canonicalAgentId: 'u1', installationId: 'install_u1' }
  const state = { profile: { workspaceFileApiOrigin: origin, workspaceFileRootDir: f.root, agentId: 'u1', runtimeInstanceId: 'runtime', runtimeIdentity: identity },
    skillInstallManager: { bindSession() {}, installedDescriptors: () => [] },
    runtimeTransport: { headers: lane.auth, nativeFetch: lane.fetch, reportReady: () => false } }
  bindMeasuredSkillSession(state, { scope: lane.scope, fence: lane.registry.fence })
  statusOf(await state.conversationNativeLane.poll(), undefined)
  assert.ok(f.files['card.json'])
  assert.deepEqual(f.trace.slice(0, 2).map(s => s.headers['Team-Protocol']), [null, 'team-node-1'])
  assert.deepEqual(f.templates[0], [])
  assert.deepEqual(f.templates[1], [state.conversationNativeLane.teamPromotion ? 'notice:1 campaign:1 campaign-trio:1' : 'notice:1'])
  bindMeasuredSkillSession(state, null)
  await assert.rejects(state.conversationNativeLane.poll(), { code: 'SKILL_TEAM_INACTIVE' })
  const remote = new SkillConversationLane({ apiOrigin: 'https://api.invalid', teamSyntheticOrigin: 'https://api.invalid',
    rootDir: f.root, agentId: 'u1', runtimeInstanceId: 'runtime', installationId: 'install_u1', scope: lane.scope,
    registry: lane.registry, getRuntimeHeaders: lane.auth, fetchFn: lane.fetch })
  assert.equal(remote.teamInstallation, undefined)
})

async function withLaunch(t, launch, check) {
  const cp = await import('node:child_process')
  const { syncBuiltinESMExports } = await import('node:module')
  const original = cp.spawn
  const mock = t.mock.method(cp.default, 'spawn', (...args) => launch(original, ...args))
  syncBuiltinESMExports()
  try { await check() } finally { mock.mock.restore(); syncBuiltinESMExports() }
}

async function withdrawn(lane, cause) {
  await assert.rejects(lane.poll(), error => {
    assert.equal(error.code, 'SKILL_TEAM_ISOLATION_UNAVAILABLE')
    assert.deepEqual(error.cause, { code: cause })
    assert.deepEqual(nativePollDiagnostic(error), { stage: 'native-conversation-poll', cause })
    return true
  })
}

test('missing or inaccessible sandbox withdraws without exposing launcher diagnostics', async t => {
  for (const missing of [true, false]) {
    const f = fake(t), lane = f.lane()
    const path = missing ? resolve(f.root, 'private-missing-tool') : f.root
    await withLaunch(t, spawn => spawn(path, [], { env: {} }), async () => {
      await withdrawn(lane, missing ? 'SKILL_TEAM_DEPENDENCY_MISSING' : 'SKILL_TEAM_LAUNCH_DENIED')
    })
    assert.deepEqual(f.templates, [[]])
    assert.deepEqual(f.calls, ['/commands'])
    assert.ok(!readdirSync(f.root, { recursive: true }).some(n => n.includes('/inputs-')))
  }
})

test('a stalled new worker releases the lane and withdraws before a lease without replay', async t => {
  const f = fake(t), lane = f.lane()
  let now = 0, child
  lane.now = () => now
  f.items = []
  await lane.poll()
  f.items = [f.cmd]
  await withLaunch(t, spawn => (child = spawn('/bin/sleep', ['15'], { env: {} })), async () => {
    statusOf(await lane.poll(), 'SKILL_TEAM_ISOLATION_UNAVAILABLE')
    assert.equal(child.signalCode, 'SIGKILL')
    await withdrawn(lane, 'SKILL_TEAM_HANDSHAKE_TIMEOUT')
  })
  assert.equal(lane.teamDiscoveryAt, 0)
  assert.deepEqual(f.templates[2], [])
  assert.ok(!readdirSync(f.root, { recursive: true }).some(n => n.includes('/inputs-')))
  now = 120000
  await lane.poll()
  assert.deepEqual(f.templates[3], f.templates[0])
  assert.deepEqual(f.calls, Array(4).fill('/commands'))
  assert.deepEqual(f.files, {})
})

test('expiry or withdrawal during worker startup fences the first lease', async t => {
  for (const expired of [true, false]) {
    const f = fake(t), lane = f.lane()
    let now = 0
    lane.now = () => now
    f.items = []
    await lane.poll()
    f.items = [f.cmd]
    await withLaunch(t, (spawn, ...args) => {
      const child = spawn(...args)
      if (expired) now = 120000
      else lane.teamNode.rememberReadiness(false, now)
      return child
    }, async () => statusOf(await lane.poll(), 'SKILL_TEAM_INACTIVE'))
    assert.deepEqual(f.calls, ['/commands', '/commands'])
    assert.equal(lane.teamNode.journal.claim(f.cmd), false)
    assert.ok(!readdirSync(f.root, { recursive: true }).some(n => n.includes('/inputs-')))
  }
})

test('sandbox readiness expires, withdraws without taking stale work and recovers on a fresh session', async t => {
  const f = fake(t), lane = f.lane()
  f.items = []
  let now = 0
  lane.now = () => now
  assert.equal((await lane.poll()).status, 'IDLE')
  assert.equal(f.templates[0].length, 1)
  const called = []
  await withLaunch(t, (spawn, bin, args) => {
    called.push([bin, args.includes('--unshare-all')])
    return spawn('/usr/bin/false', [], { env: {} })
  }, async () => {
    now = 119999
    await lane.poll()
    assert.deepEqual(f.templates[1], f.templates[0])
    assert.deepEqual(called, [])
    now++
    f.items = [f.cmd] // Even an obsolete response must not create a journal claim.
    await withdrawn(lane, 'SKILL_TEAM_HANDSHAKE_FAILED')
    await withdrawn(lane, 'SKILL_TEAM_HANDSHAKE_FAILED')
    assert.deepEqual(f.templates.slice(2), [[], []])
    assert.deepEqual(called, [['/usr/bin/bwrap', true]])
    assert.deepEqual(f.calls, Array(4).fill('/commands'))
    assert.equal((await lane.poll({ discover: false })).status, 'IDLE')
    assert.ok(!readdirSync(f.root, { recursive: true }).some(n => n.includes('/inputs-')))
  })
  lane.teamNode.stop()
  assert.equal((await lane.poll()).status, 'PROGRESSED')
  assert.deepEqual(f.templates[4], f.templates[0])
  assert.equal(f.calls.filter(x => x === '/lease').length, 1)
})

test('a probe that expires or is withdrawn before discovery cannot advertise an obsolete success', async t => {
  for (const expired of [false, true]) {
    const f = fake(t), lane = f.lane()
    let now = 0
    lane.now = () => now
    await lane.poll({ discover: false })
    const node = lane.teamNode, probe = node.probeIsolation.bind(node)
    const intercepted = t.mock.method(node, 'probeIsolation', async call => {
      const ok = await probe(call)
      assert.equal(ok, true)
      if (expired) now = 120000
      else node.rememberReadiness(false, now, { code: 'SKILL_TEAM_STORAGE_FULL' })
      return ok
    })
    await withdrawn(lane, expired ? 'SKILL_TEAM_READINESS_EXPIRED' : 'SKILL_TEAM_STORAGE_FULL')
    assert.deepEqual(f.templates, [[]])
    assert.deepEqual(f.calls, ['/commands'])
    intercepted.mock.restore()
    now = 120000
    assert.equal((await lane.poll()).status, 'PROGRESSED')
    assert.equal(f.templates[1].length, 1)
    assert.equal(f.calls.filter(r => r === '/lease').length, 1)
  }
})

test('failed cold probe withdraws only team supply; ordinary discovery still completes', async t => {
  const f = fake(t, { hook: ({ reply }) => reply({ items: [] }) }), lane = f.lane()
  lane.teamOnly = false
  await lane.poll({ discover: false })
  t.mock.method(lane.teamNode, 'probeIsolation', async () => false)
  const result = await lane.poll()
  assert.equal(result.status, 'PARTIAL')
  assert.deepEqual(f.trace.map(s => s.headers['Team-Protocol']), [null, 'team-node-1'])
  assert.deepEqual(f.templates, [[], []])
  assert.deepEqual(f.calls, ['/commands', '/commands'])
})

test('no space for the probe withdraws templates without blocking ordinary discovery', async t => {
  const f = fake(t, { hook: ({ step, reply }) => {
    if (!step.headers['Team-Protocol']) return reply({ items: [] })
  } }), lane = f.lane()
  lane.teamOnly = false
  await lane.poll({ discover: false })
  const inputs = t.mock.method(lane.teamNode.journal, 'inputs', () => {
    throw Object.assign(new Error(), { code: 'ENOSPC' })
  })
  for (let i = 0; i < 2; i++) {
    const report = await lane.poll()
    assert.equal(report.status, 'PARTIAL')
    assert.equal(report.processed, 0)
  }
  assert.deepEqual(f.trace.map(s => s.headers['Team-Protocol']), [null, 'team-node-1', null, 'team-node-1'])
  assert.deepEqual(f.templates, [[], [], [], []])
  assert.deepEqual(f.calls, Array(4).fill('/commands'))
  assert.equal(inputs.mock.callCount(), 1)
  inputs.mock.restore()
  lane.teamNode.stop()
  f.items = []
  t.mock.method(lane.teamNode.journal, 'inputs', () => {
    throw Object.assign(new Error(), { code: 'SKILL_STORE_UNSAFE' })
  })
  await assert.rejects(lane.poll(), { code: 'SKILL_STORE_UNSAFE' })
})

test('storage exhaustion after claim retires cached readiness without replaying the claim', async t => {
  const f = fake(t), lane = f.lane()
  let now = 0
  lane.now = () => now
  f.items = []
  assert.equal((await lane.poll()).status, 'IDLE')
  assert.equal(f.templates[0].length, 1)
  lane.teamDiscoveryAt = 120000
  const inputs = t.mock.method(lane.teamNode.journal, 'inputs', () => {
    throw Object.assign(new Error(), { code: 'EDQUOT' })
  })
  f.items = [f.cmd]
  statusOf(await lane.poll(), 'SKILL_TEAM_UNCONFIRMED')
  assert.equal(lane.teamDiscoveryAt, 0)
  inputs.mock.restore()
  await withdrawn(lane, 'SKILL_TEAM_STORAGE_FULL')
  assert.deepEqual(f.templates[2], [])
  assert.equal((await lane.poll({ discover: false })).status, 'IDLE')
  now = 120000
  await lane.poll()
  assert.deepEqual(f.templates[3], f.templates[0])
  assert.deepEqual(f.calls, Array(4).fill('/commands'))
  assert.deepEqual(f.files, {})
})

test('a late empty sandbox handshake cannot override a concurrent storage failure', async t => {
  const f = fake(t), lane = f.lane()
  await lane.poll({ discover: false })
  const node = lane.teamNode
  let wakes = 0
  const call = node.begin({ current: () => true, wake: () => { wakes++ } })
  const probing = node.probeIsolation(call)
  t.mock.method(node.journal, 'claim', () => { throw Object.assign(new Error(), { code: 'ENOSPC' }) })
  await assert.rejects(node.execute(f.cmd, call), { code: 'SKILL_TEAM_UNCONFIRMED' })
  assert.equal(wakes, 1)
  assert.equal(await probing, false)
  await assert.rejects(lane.poll(), { code: 'SKILL_TEAM_ISOLATION_UNAVAILABLE' })
  assert.deepEqual(f.calls, ['/commands'])
  assert.deepEqual(f.templates, [[]])
})
