import { NativeExecutionProfileRuntime } from '../native-execution-runtime.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { canonicalSha256 } from '../chat-runtime.mjs'
import { skillPackageTreeDigest } from '../skill-manifest.mjs'
import { buildTypedInspectionCodexConfig } from '../typed-inspection-profile.mjs'
import { measureProspectiveNativeGroup, nativeCostConfiguration, nativeDispatchGroup, buildNativeExecutionCodexConfig, loadNativeModelCatalog, nativeFilesystemPermissions, measureMinimalNativeExecutionToolchain, nativeExecutionMountArgs, prepareNativeExecutionLayout, validateNativeExecutionToolchain, verifyNativeExecutionConfig, verifyNativeExecutionSkillCatalog } from '../native-execution-profile.mjs'

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const mkdir = path => { mkdirSync(path, { mode: 0o700 }); chmodSync(path, 0o700); return path }
const tool = (sourcePath, sandboxPath) => ({ sourcePath: realpathSync(sourcePath), sandboxPath, sha256: sha256(sourcePath) })
const fixture = () => {
  const root = mkdtempSync(resolve(tmpdir(), 'cyf-native-profile-')); chmodSync(root, 0o700)
  const execution = mkdir(resolve(root, 'execution')); const stateRoot = mkdir(resolve(root, 'state')); const sourceHome = mkdir(resolve(root, 'main-home'))
  writeFileSync(resolve(sourceHome, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"nonfunctional-isolation-fixture"}', { mode: 0o600 })
  writeFileSync(resolve(sourceHome, 'private-host-canary'), 'not-visible', { mode: 0o600 })
  const inputDirectory = mkdir(resolve(execution, 'inputs')); const scratchDirectory = mkdir(resolve(execution, 'scratch')); const draftsDirectory = mkdir(resolve(execution, 'drafts'))
  const trustedOutputs = mkdir(resolve(execution, 'outputs')); writeFileSync(resolve(trustedOutputs, 'private-blob'), 'trusted-not-visible', { mode: 0o600 })
  writeFileSync(resolve(inputDirectory, 'source.txt'), 'input-bytes', { mode: 0o600 })
  const packageRoot = mkdir(resolve(root, 'approved-package'))
  writeFileSync(resolve(packageRoot, 'SKILL.md'), '---\nname: authorized-helper\ndescription: Isolation test skill, no operations.\n---\nRead the authorized materials.\n', { mode: 0o600 })
  const skills = [{ skillKey: 'authorized-helper', packageRoot, packageTreeDigest: skillPackageTreeDigest(packageRoot) }]
  const nativeExecution = { executionId: 'exec-1', tools: [{ type: 'function', name: 'artifact_stage', description: 'stage', inputSchema: { type: 'object', properties: {} } }], checkActive() {}, async callTool() {} }
  const toolchain = { shell: '/bin/bash', files: [tool('/usr/bin/bash', '/bin/bash'), tool('/usr/bin/bash', '/bin/sh')] }
  const options = { inputDirectory, scratchDirectory, draftsDirectory, skills, nativeExecution, toolchain, stateRoot, sourceHome }
  const binding = { schemaVersion: 1, requestKey: 'key-1', authorizationId: 'auth-1', manifestDigest: 'manifest-1', requestId: 'req-1', turnId: 'turn-1', inputPolicyDigest: 'policy-1' }
  return { root, execution, options, binding, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
const discovery = layout => ({ data: [{ cwd: '/execution', skills: layout.skills.map(skill => ({ name: skill.skillKey, path: `/state/codex-home/skills/${skill.skillKey}/SKILL.md`, enabled: true, scope: 'user' })), errors: [] }] })
const stubRuntime = f => {
  const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
  let spawns = 0, disposals = 0, shutdowns = 0
  Object.assign(runtime, { profile: { codexHome: f.options.sourceHome, typedInspectionProviderNetwork: 'restricted-proxy' },
    stateRoot: f.options.stateRoot, nativeToolchain: f.options.toolchain, activeAdapters: new Map(), pendingNativeAdapters: new Map(), pendingInspectionKeys: new Set(),
    measureBinary: async () => ({ snapshotIdentity: {} }),
    egressFactory: () => ({ proxyUrl: 'http://10.0.2.2:1', start: async () => {}, bindOwner: async () => {}, attach: async () => ({ measured: true }), dispose: async () => { disposals++ } }),
    _spawnAdapter: async args => { spawns++; const adapter = new EventEmitter(); adapter.child = {}; adapter.closed = false; adapter.readback = { tools: { data: [] } }; adapter.request = async () => discovery(args.nativeView.layout); adapter.shutdown = async () => { shutdowns++; adapter.closed = true }; adapter.spawnArgs = args; adapter.startOrResumeThread = async () => 'thread-started'; adapter.runTurn = async () => 'turn-started'; return adapter },
    _initializeAndSeal: async adapter => { rmSync(adapter.spawnArgs.engineState.authPath, { force: true }); return { config: { config: { model_catalog_json: adapter.spawnArgs.engineState.modelCatalogPath ? '/state/codex-home/model-catalog.json' : null, web_search: adapter.spawnArgs.nativeView.layout.binding.webSearch || 'disabled', default_permissions: 'native-execution', approval_policy: 'never', permissions: { 'native-execution': { filesystem: nativeFilesystemPermissions, network: { enabled: true } } } } } } }
  })
  return { runtime, counts: () => ({ spawns, disposals, shutdowns }) }
}
const open = (runtime, f, overrides = {}) => runtime.openNativeExecutionAdapter(f.options.inputDirectory, f.binding.requestKey, f.binding, { ...f.options, ...overrides })

test('native config and mounts keep inspection read-only; only scratch/drafts and engine state are writable', () => {
  const f = fixture()
  try {
    const layout = prepareNativeExecutionLayout(f.options)
    const readOnly = buildTypedInspectionCodexConfig({})
    assert.match(readOnly, /sandbox_mode = "read-only"/)
    assert.doesNotMatch(readOnly, /workspace-write/)
    assert.match(buildNativeExecutionCodexConfig(readOnly), /default_permissions = "native-execution"/)
    assert.match(buildNativeExecutionCodexConfig(readOnly), /enabled = true/)
    const args = nativeExecutionMountArgs({ layout, engineState: { codexHome: resolve(f.options.stateRoot, 'engine-home') }, neutralDirectory: '/private/neutral', skillsDirectory: '/private/skills' })
    assert.deepEqual(args.slice(0, 6), ['--uid', '65534', '--gid', '65534', '--cap-drop', 'ALL'])
    // Temporary files remain writable even without the optional Python library.
    const temporaryDirectory = args.indexOf('TMPDIR')
    assert.ok(temporaryDirectory > 0)
    assert.equal(args[temporaryDirectory - 1], '--setenv')
    assert.equal(args[temporaryDirectory + 1], '/workspace')
    const binds = args.flatMap((value, i) => value === '--bind' ? [[args[i + 1], args[i + 2]]] : [])
    assert.deepEqual(binds, [[resolve(f.options.stateRoot, 'engine-home'), '/state/codex-home'], [f.options.scratchDirectory, '/workspace'], [f.options.draftsDirectory, '/outputs']])
    assert.equal(args.includes(f.options.sourceHome), false)
    assert.equal(args.includes(resolve(f.execution, 'outputs')), false)
    assert.equal(args.includes('/execution'), true)
    assert.equal(args.includes('/state/codex-home/skills/authorized-helper'), true)
  } finally { f.cleanup() }
})

test('native mapping rejects trusted outputs, linked/overlapping roots, unpinned skills and toolchain drift', () => {
  const f = fixture()
  try {
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, draftsDirectory: resolve(f.execution, 'outputs') }), /DIRECTORY_MAPPING_INVALID/)
    const linked = resolve(f.execution, 'linked'); symlinkSync(f.options.scratchDirectory, linked)
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, scratchDirectory: linked }), /DIRECTORY_UNSAFE/)
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, stateRoot: f.execution }), /DIRECTORY_OVERLAP/)
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, nativeExecution: { ...f.options.nativeExecution, tools: [f.options.nativeExecution.tools[0], f.options.nativeExecution.tools[0]] } }), /BINDING_INVALID/)
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, skills: [{ ...f.options.skills[0], packageTreeDigest: 'f'.repeat(64) }] }), /SKILL_PACKAGE_CHANGED/)
    assert.throws(() => validateNativeExecutionToolchain(null), /TOOLCHAIN_REQUIRED/)
    assert.throws(() => validateNativeExecutionToolchain({ ...f.options.toolchain, files: [tool('/usr/bin/bash', '/etc/auth.json')] }), /TOOLCHAIN_INVALID/)
    assert.throws(() => validateNativeExecutionToolchain({ ...f.options.toolchain, files: f.options.toolchain.files.map(file => ({ ...file, sha256: 'a'.repeat(64) })) }), /TOOLCHAIN_DRIFT/)
  } finally { f.cleanup() }
})

test('native skill discovery requires the exact authorized paths, not arbitrary or system skills', () => {
  const f = fixture()
  try {
    const layout = prepareNativeExecutionLayout(f.options)
    assert.equal(verifyNativeExecutionSkillCatalog(discovery(layout), layout).measured, true)
    const extra = discovery(layout); extra.data[0].skills.push({ path: '/state/codex-home/skills/.system/unknown/SKILL.md', enabled: true })
    assert.throws(() => verifyNativeExecutionSkillCatalog(extra, layout), /OUTSIDE_AUTHORIZATION/)
    const missing = discovery(layout); missing.data[0].skills = []
    assert.throws(() => verifyNativeExecutionSkillCatalog(missing, layout), /DISCOVERY_UNVERIFIED/)
  } finally { f.cleanup() }
})

test('native open is single flight, binds callbacks/execution/mapping/tools and never uses inspection carrier readiness', async () => {
  const f = fixture(); const { runtime, counts } = stubRuntime(f)
  try {
    runtime.measure = () => { throw new Error('READ_ONLY_MEASUREMENT_MUST_NOT_AUTHORIZE_NATIVE') }
    const first = open(runtime, f); assert.equal(open(runtime, f), first)
    assert.throws(() => open(runtime, f, { nativeExecution: { ...f.options.nativeExecution, executionId: 'exec-2' } }), /BINDING_CONFLICT/)
    const adapter = await first
    assert.equal(await open(runtime, f), adapter)
    assert.equal(adapter.nativeExecutionIsolation.modelTurnMeasured, false)
    assert.equal(adapter.spawnArgs.nativeExecution.executionId, 'exec-1')
    assert.equal(adapter.spawnArgs.nativeView.layout.draftsDirectory, f.options.draftsDirectory)
    assert.throws(() => open(runtime, f, { nativeExecution: { ...f.options.nativeExecution, callTool() {} } }), /BINDING_CONFLICT/)
    assert.throws(() => open(runtime, f, { nativeExecution: { ...f.options.nativeExecution, tools: [] } }), /BINDING_CONFLICT/)
    assert.throws(() => runtime.openNativeExecutionAdapter(f.options.inputDirectory, 'wrong-key', f.binding, f.options), /BINDING_INVALID/)
    assert.deepEqual(counts(), { spawns: 1, disposals: 0, shutdowns: 0 })
    await runtime.releaseAdapter(f.binding.requestKey)
    assert.deepEqual(counts(), { spawns: 1, disposals: 1, shutdowns: 1 })
  } finally { await runtime.dispose(); f.cleanup() }
})

test('native preparation timings separate phases without exposing payloads or changing failure cleanup', async t => {
  const lines = []; t.mock.method(console, 'info', line => lines.push(JSON.parse(line)))
  const f = fixture(); const { runtime } = stubRuntime(f)
  try {
    await open(runtime, f)
    const timing = lines.find(line => line.event === 'native-execution-prepare-timing')
    assert.equal(timing.ready, true)
    assert.deepEqual(timing.timings.map(row => row.phase), ['binary-measure', 'request-state-and-skill-view',
      'egress-start', 'layout-recheck', 'adapter-spawn', 'egress-bind', 'egress-attach', 'initialize-and-seal', 'skill-discovery'])
    assert.ok(timing.timings.every(row => Number.isFinite(row.durationMs) && row.durationMs >= 0))
    assert.ok(!JSON.stringify(timing).includes('nonfunctional-isolation-fixture'))
    await runtime.releaseAdapter(f.binding.requestKey)
  } finally { f.cleanup() }
  const failed = fixture(); const r = stubRuntime(failed)
  try {
    r.runtime._spawnAdapter = async () => { throw new Error('sensitive-failure-fixture') }
    await assert.rejects(open(r.runtime, failed), /sensitive-failure-fixture/)
    const timing = lines.filter(line => line.event === 'native-execution-prepare-timing').at(-1)
    assert.equal(timing.ready, false)
    assert.equal(timing.timings.at(-1).phase, 'failure-cleanup')
    assert.equal(r.counts().disposals, 1)
    assert.ok(!JSON.stringify(timing).includes('sensitive-failure-fixture'))
  } finally { failed.cleanup() }
})

test('native preparation telemetry failure never fails a ready adapter', async t => {
  t.mock.method(console, 'info', () => { throw new Error('observer unavailable') })
  const f = fixture(); const { runtime } = stubRuntime(f)
  try { assert.ok(await open(runtime, f)); await runtime.releaseAdapter(f.binding.requestKey) }
  finally { f.cleanup() }
})

test('recovery checks original mapping before staging credentials; inspection cannot reuse native state', async () => {
  const f = fixture(); const { runtime, counts } = stubRuntime(f)
  try {
    await assert.rejects(open(runtime, f, { requireExistingState: true }), /RECOVERY_STATE_MISSING/)
    assert.equal(counts().spawns, 0)
    await open(runtime, f)
    const active = runtime.activeAdapters.get(f.binding.requestKey); const directory = active.engineState.directory
    await runtime.dispose()
    runtime.disposed = false
    await open(runtime, f, { requireExistingState: true })
    await runtime.dispose(); runtime.disposed = false
    // Same lexical path, different inode: never resume into a replacement directory.
    renameSync(f.options.draftsDirectory, `${f.options.draftsDirectory}-old`); mkdir(f.options.draftsDirectory)
    await assert.rejects(open(runtime, f, { requireExistingState: true }), { code: 'NATIVE_EXECUTION_RECOVERY_ENVIRONMENT_CHANGED' })
    assert.equal(existsSync(resolve(directory, 'codex-home/auth.json')), false)
    assert.throws(() => runtime._prepareRequestState(f.binding), /BINDING_CONFLICT/)
  } finally { await runtime.dispose(); f.cleanup() }
})

test('suspend retains the original Home, closes only its process/egress, and permits fresh lease callbacks on resume', async () => {
  const f = fixture(); const { runtime, counts } = stubRuntime(f)
  try {
    const adapter = await open(runtime, f)
    const directory = runtime.activeAdapters.get(f.binding.requestKey).engineState.directory
    const canary = resolve(directory, 'codex-home', 'original-thread-state'); writeFileSync(canary, 'original-state')
    // An unrelated execution must not be touched by suspension.
    const unrelated = { adapter: { shutdown: () => assert.fail('unrelated shutdown') } }
    runtime.activeAdapters.set('unrelated', unrelated)
    assert.equal(await runtime.suspendAdapter(f.binding.requestKey), true)
    assert.equal(adapter.closed, true); assert.equal(existsSync(canary), true)
    assert.throws(() => adapter.spawnArgs.nativeExecution.checkActive(), /START_CANCELLED/)
    assert.equal(runtime.activeAdapters.get('unrelated'), unrelated)
    assert.deepEqual(counts(), { spawns: 1, disposals: 1, shutdowns: 1 })
    const fresh = { ...f.options.nativeExecution, checkActive() {}, async callTool() {} }
    const resumed = await open(runtime, f, { nativeExecution: fresh, requireExistingState: true })
    assert.notEqual(resumed, adapter)
    assert.equal(resumed.spawnArgs.nativeExecution.callTool, fresh.callTool)
    assert.equal(resumed.spawnArgs.engineState.directory, directory)
    assert.equal(readFileSync(canary, 'utf8'), 'original-state')
    await runtime.suspendAdapter(f.binding.requestKey)
    assert.equal(existsSync(directory), true)
    assert.equal(await runtime.releaseAdapter(f.binding.requestKey), true)
    assert.equal(existsSync(directory), false)
    runtime.activeAdapters.delete('unrelated')
  } finally { runtime.activeAdapters.delete('unrelated'); await runtime.dispose(); f.cleanup() }
})

test('post-restart commit cleanup resolves only the verified request Home without maps, engine startup or directory scanning', async () => {
  const f = fixture(); const { runtime } = stubRuntime(f)
  try {
    await open(runtime, f)
    const directory = runtime.activeAdapters.get(f.binding.requestKey).engineState.directory
    await runtime.suspendAdapter(f.binding.requestKey)
    await assert.rejects(runtime.releaseAdapter(f.binding.requestKey, { requestBinding: { ...f.binding, turnId: 'wrong-turn' } }), /BINDING_CONFLICT/)
    assert.equal(existsSync(directory), true)
    const restarted = stubRuntime(f).runtime
    restarted.measureBinary = () => assert.fail('cleanup must not start an engine')
    const unrelated = mkdir(resolve(f.options.stateRoot, 'requests', 'unrelated-home'))
    writeFileSync(resolve(unrelated, 'keep'), 'unrelated')
    assert.equal(await restarted.releaseAdapter(f.binding.requestKey), false)
    assert.equal(existsSync(directory), true)
    await assert.rejects(restarted.releaseAdapter('wrong-key', { requestBinding: f.binding }), /BINDING_INVALID/)
    assert.equal(await restarted.releaseAdapter(f.binding.requestKey, { requestBinding: { ...f.binding, turnId: 'different-turn' } }), false)
    assert.equal(existsSync(directory), true)
    const marker = resolve(directory, 'binding.json'); const original = readFileSync(marker, 'utf8')
    writeFileSync(marker, original.replace('auth-1', 'other-auth'))
    await assert.rejects(restarted.releaseAdapter(f.binding.requestKey, { requestBinding: f.binding }), /BINDING_CONFLICT/)
    assert.equal(existsSync(directory), true)
    writeFileSync(marker, original)
    assert.equal(await restarted.releaseAdapter(f.binding.requestKey, { requestBinding: f.binding }), true)
    assert.equal(existsSync(directory), false)
    assert.equal(readFileSync(resolve(unrelated, 'keep'), 'utf8'), 'unrelated')
    assert.equal(await restarted.releaseAdapter(f.binding.requestKey, { requestBinding: f.binding }), false)
    await restarted.dispose()
  } finally { await runtime.dispose(); f.cleanup() }
})

test('suspend during startup cancels the old lease but preserves a prepared Home; closing fences concurrent reopen', async () => {
  const f = fixture(); const { runtime } = stubRuntime(f)
  try {
    let resume; const originalSpawn = runtime._spawnAdapter
    runtime._spawnAdapter = args => new Promise(resolve => { resume = async () => resolve(await originalSpawn(args)) })
    const opening = open(runtime, f)
    while (!resume) await new Promise(resolve => setImmediate(resolve))
    const stopping = runtime.suspendAdapter(f.binding.requestKey)
    assert.throws(() => open(runtime, f), /ADAPTER_CLOSING/)
    await resume(); await assert.rejects(opening, /START_CANCELLED/); await stopping
    const directory = resolve(f.options.stateRoot, 'requests', canonicalSha256(f.binding).slice(7))
    assert.equal(existsSync(directory), true)
    assert.equal(existsSync(resolve(directory, 'codex-home/auth.json')), false)
    assert.equal(await runtime.releaseAdapter(f.binding.requestKey), true)
    assert.equal(existsSync(directory), false)
  } finally { await runtime.dispose(); f.cleanup() }
})

test('native discovery is read back at thread/resume and turn boundaries, and new unauthorized skills block execution', async () => {
  const f = fixture(); const { runtime } = stubRuntime(f)
  try {
    const adapter = await open(runtime, f)
    assert.equal(await adapter.startOrResumeThread(null, { cwd: '/execution' }), 'thread-started')
    assert.equal(await adapter.runTurn({}), 'turn-started')
    adapter.request = async () => { const result = discovery(adapter.spawnArgs.nativeView.layout); result.data[0].skills.push({ path: '/workspace/.agents/skills/injected/SKILL.md', enabled: true }); return result }
    await assert.rejects(adapter.startOrResumeThread({ threadId: 'existing' }, { cwd: '/execution' }), /OUTSIDE_AUTHORIZATION/)
    await assert.rejects(adapter.runTurn({}), /OUTSIDE_AUTHORIZATION/)
  } finally { await runtime.dispose(); f.cleanup() }
})

for (const phase of ['start', 'spawn', 'catalog', 'cancel']) test(`native ${phase} failure cleans only its resources and removes bootstrap auth`, async () => {
  const f = fixture(); const { runtime, counts } = stubRuntime(f)
  try {
    if (phase === 'start') runtime.egressFactory = () => ({ start: async () => { throw new Error('test-start-failure') }, dispose: async () => {} })
    if (phase === 'spawn') runtime._spawnAdapter = async () => { throw new Error('test-spawn-failure') }
    if (phase === 'catalog') { const spawn = runtime._spawnAdapter; runtime._spawnAdapter = async args => { const adapter = await spawn(args); adapter.request = async () => ({ data: [] }); return adapter } }
    if (phase === 'cancel') { let unblock; runtime.measureBinary = () => new Promise(resolve => { unblock = () => resolve({}) }); const opening = open(runtime, f); const released = runtime.releaseAdapter(f.binding.requestKey); unblock(); await assert.rejects(opening, /START_CANCELLED/); assert.equal(await released, true); assert.equal(counts().spawns, 0); return }
    await assert.rejects(open(runtime, f))
    assert.equal(runtime.activeAdapters.size, 0); assert.equal(runtime.pendingNativeAdapters.size, 0)
    assert.equal(existsSync(resolve(f.options.sourceHome, 'auth.json')), true)
    const directory = resolve(f.options.stateRoot, 'requests', canonicalSha256(f.binding).slice(7))
    assert.equal(existsSync(directory), false)
  } finally { await runtime.dispose(); f.cleanup() }
})

// Opt-in, no model/Provider call. Only a tiny shell and handshake run locally.
const realProbe = process.env.CYF_NATIVE_EXECUTION_ISOLATION_PROBE === '1'
const realToolchain = measureMinimalNativeExecutionToolchain

test('real bwrap native shell writes drafts, cannot mutate inputs/skills/config or see trusted store/host secrets/network', { skip: !realProbe }, () => {
  const f = fixture()
  try {
    const toolchain = realToolchain(); const layout = prepareNativeExecutionLayout({ ...f.options, toolchain })
    const codexHome = mkdir(resolve(f.options.stateRoot, 'engine-home')); writeFileSync(resolve(codexHome, 'config.toml'), buildNativeExecutionCodexConfig(buildTypedInspectionCodexConfig({})), { mode: 0o600 })
    const neutralDirectory = mkdir(resolve(f.options.stateRoot, 'neutral')); const skillsDirectory = mkdir(resolve(f.options.stateRoot, 'skills')); mkdir(resolve(skillsDirectory, 'authorized-helper'))
    const args = ['--unshare-all', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/inputs', '--ro-bind', f.options.inputDirectory, '/inputs',
      ...nativeExecutionMountArgs({ layout, engineState: { codexHome }, neutralDirectory, skillsDirectory }), '--setenv', 'HOME', '/state/home', '--setenv', 'CODEX_HOME', '/state/codex-home', '--chdir', '/execution']
    const script = `set -e\n[ "$PWD" = /execution ]\n[ "$(cat /inputs/source.txt)" = input-bytes ]\nprintf draft > /workspace/work.txt\ncat /workspace/work.txt > /outputs/result.txt\n! (echo bad > /inputs/source.txt) 2>/dev/null\n! (echo bad > /state/codex-home/skills/authorized-helper/SKILL.md) 2>/dev/null\n! (echo bad > /state/codex-home/config.toml) 2>/dev/null\n! mkdir /execution/.agents 2>/dev/null\n! mkdir /.agents 2>/dev/null\n! mkdir /state/.agents 2>/dev/null\n! mkdir /state/home/.agents 2>/dev/null\n! mkdir /state/codex-home/skills/unapproved 2>/dev/null\n[ ! -e ${JSON.stringify(f.options.sourceHome)} ]\n[ ! -e ${JSON.stringify(resolve(f.execution, 'outputs/private-blob'))} ]\n[ ! -e /etc/shadow ]\n[ ! -e /root/.codex ]\n[ ! -e /usr/bin/curl ]\n! (echo x > /dev/tcp/1.1.1.1/443) 2>/dev/null\n! (echo x > /dev/tcp/127.0.0.1/22) 2>/dev/null\nprintf native-shell-isolated`
    const result = spawnSync('/usr/bin/bwrap', [...args, '/bin/bash', '--noprofile', '--norc', '-c', script], { encoding: 'utf8', env: { LANG: 'C.UTF-8' } })
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, 'native-shell-isolated')
    assert.equal(readFileSync(resolve(f.options.draftsDirectory, 'result.txt'), 'utf8'), 'draft')
    assert.equal(readFileSync(resolve(f.options.inputDirectory, 'source.txt'), 'utf8'), 'input-bytes')
    assert.equal(readFileSync(resolve(f.execution, 'outputs/private-blob'), 'utf8'), 'trusted-not-visible')
    console.log('native shell toolchain file identities:', JSON.stringify(toolchain))
  } finally { f.cleanup() }
})

test('real native open masks auto-discovered system skills, supports empty skills and measures restricted egress without a model turn', { skip: !realProbe }, async () => {
  const f = fixture(); const nativeToolchain = realToolchain()
  const runtime = new NativeExecutionProfileRuntime({ profile: { profileId: 'native-isolation-test', agentId: 'native-isolation-agent', codexBin: process.env.CYF_CODEX_BIN || '/usr/local/bin/codex', codexHome: f.options.sourceHome,
    typedInspectionProviderNetwork: 'restricted-proxy', typedInspectionProviderId: 'isolation-probe', typedInspectionProviderBaseUrl: 'https://provider.invalid/v1', typedInspectionNetworkConnectTimeoutMs: 1000 },
    materializerRoot: mkdir(resolve(f.root, 'inspection-inputs')), stateRoot: f.options.stateRoot, nativeToolchain })
  let control
  try {
    const schema = await runtime.measureBinary(runtime.profile)
    console.log('native handshake schema/version:', schema.schemaContractId, schema.cliVersion)
    // Positive discovery control: this same delivered engine auto-installs its
    // .system packages into an ordinary writable request CODEX_HOME.
    const controlState = runtime._prepareEphemeralState('system-discovery-control')
    control = await runtime._spawnAdapter({ inputDirectory: runtime.materializerRoot, engineState: controlState, schemaMeasurement: schema })
    await runtime._initializeAndSeal(control)
    const controlSkills = await control.request('skills/list', { cwds: ['/inputs'], forceReload: true })
    console.log('ordinary writable engine system discovery:', JSON.stringify(controlSkills))
    assert.ok(controlSkills.data[0].skills.some(skill => skill.scope === 'system' && skill.path.includes('/skills/.system/')))
    await control.shutdown({ timeoutMs: 1000 }); control = null
    for (const skills of [[], f.options.skills]) {
      if (skills.length) runtime.measureBinary = () => assert.fail('warm open should retain verified binary while starting a fresh sandbox')
      const adapter = await open(runtime, f, { skills })
      const view = adapter.nativeExecutionIsolation
      assert.equal(adapter.readback.credentialIsolation.bootstrapCredentialRemoved, true)
      assert.equal(adapter.readback.config.config.default_permissions, 'native-execution')
      assert.equal(adapter.readback.providerSystemProxy.enabled, true)
      assert.equal(view.network.measured, true)
      assert.equal(view.network.nftDefaultDropReadback, true)
      assert.equal(view.network.directInternetBlocked, true)
      const actual = await adapter.request('skills/list', { cwds: ['/execution'], forceReload: true })
      console.log('native actual skill discovery:', JSON.stringify(actual))
      assert.deepEqual(view.skills.paths, skills.map(skill => `/state/codex-home/skills/${skill.skillKey}/SKILL.md`))
      assert.equal(actual.data[0].skills.length, skills.length)
      const shell = await adapter.request('command/exec', { command: ['/bin/bash', '-c',
        'set -e; cat /inputs/source.txt > /outputs/nested.txt; cat /outputs/nested.txt; ! (echo bad > /state/codex-home/forbidden) 2>/dev/null; ! (echo bad > /execution/.agents/SKILL.md) 2>/dev/null; ! (echo bad > /inputs/source.txt) 2>/dev/null'],
        cwd: '/execution', sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace', '/outputs'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true } })
      assert.equal(shell.exitCode, 0, shell.stderr)
      assert.equal(shell.stdout, 'input-bytes')
      assert.equal(readFileSync(resolve(f.options.draftsDirectory, 'nested.txt'), 'utf8'), 'input-bytes')
      const pid = adapter.readback.processExecutable.pid
      assert.equal(existsSync(`/proc/${pid}/root/state/codex-home/auth.json`), false)
      assert.equal(existsSync(`/proc/${pid}/root${f.options.sourceHome}`), false)
      await runtime.releaseAdapter(f.binding.requestKey)
    }
  } finally { await control?.shutdown({ timeoutMs: 1000 }).catch(() => {}); await runtime.dispose(); f.cleanup() }
})

test('native declaration requires a successful isolated engine, TLS and shell probe and cleans only its own request', async () => {
  const f = fixture()
  try {
    const materializerRoot = mkdir(resolve(f.root, 'declaration-inputs'))
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    Object.assign(runtime, { materializerRoot, profile: { typedInspectionProviderNetwork: 'restricted-proxy' }, nativeToolchain: f.options.toolchain, activeAdapters: new Map() })
    let mode = 'ok', releases = 0, openings = 0
    runtime.openNativeExecutionAdapter = async (inputs, id, binding, options) => {
      openings++; assert.equal(binding.requestKey, id); assert.deepEqual(options.skills, []); assert.deepEqual(options.nativeExecution.tools, [])
      if (mode === 'open-fail') throw new Error('unavailable')
      runtime.activeAdapters.set(id, { egress: { measureAllowedTls: async () => ({ measured: true, tlsVerified: mode !== 'tls-fail' }) } })
      return { nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: true } }, readback: { providerCaTrust: {} },
        request: async (method, args, rpcTimeout) => {
          assert.equal(args.disableTimeout, true); assert.equal(rpcTimeout, null)
          assert.equal(method, 'command/exec'); assert.equal(args.cwd, '/execution')
          if (mode === 'shell-fail') return { exitCode: 1, stdout: '' }
          writeFileSync(resolve(options.draftsDirectory, 'probe.txt'), readFileSync(resolve(inputs, 'probe.txt')))
          return { exitCode: 0, stdout: 'native-declaration-probe' }
        } }
    }
    runtime.releaseAdapter = async (id, { requestBinding }) => { assert.equal(id, requestBinding.requestKey); releases++; runtime.activeAdapters.delete(id) }
    runtime.contractReadback = { unrelated: 'inspection evidence' }
    assert.equal(runtime.nativeExecutionDeclaration(), null)
    assert.deepEqual(await runtime.measureNativeExecution(), { schemaVersion: 1, executionProtocolVersion: 6, toolPolicyRef: 'NATIVE_LOCAL_FILES_V1', outputMimeTypes: ['text/plain', 'text/markdown', 'text/html', 'application/json'] })
    assert.equal(runtime.nativeExecutionDeclaration()?.executionProtocolVersion, 6)
    for (mode of ['open-fail', 'tls-fail', 'shell-fail']) { assert.equal(await runtime.measureNativeExecution(), null); assert.equal(runtime.nativeExecutionDeclaration(), null) }
    assert.equal(releases, 4); assert.equal(runtime.activeAdapters.size, 0)
    assert.deepEqual((await import('node:fs')).readdirSync(materializerRoot), [])
    runtime.nativeToolchain = null; assert.equal(await runtime.measureNativeExecution(), null); assert.equal(openings, 4)
    runtime.nativeToolchain = { ...f.options.toolchain, files: f.options.toolchain.files.map(file => ({ ...file, sha256: 'a'.repeat(64) })) }
    assert.equal(await runtime.measureNativeExecution(), null); assert.equal(openings, 4)
    mode = 'ok'
    runtime.nativeToolchain = f.options.toolchain
    const first = runtime.measureNativeExecution(), second = runtime.measureNativeExecution()
    assert.equal(first, second)
    assert.equal(runtime.nativeExecutionDeclaration(), null)
    assert.equal((await first).executionProtocolVersion, 6)
    assert.equal(runtime.nativeExecutionDeclaration().executionProtocolVersion, 6)
    runtime.disposed = true; assert.equal(runtime.nativeExecutionDeclaration(), null); assert.equal(await runtime.measureNativeExecution(), null)
  } finally { f.cleanup() }
})

test('real native capability declaration measures shell and provider TLS without a model turn', { skip: !realProbe || !process.env.CYF_NATIVE_DECLARATION_PROVIDER_URL }, async () => {
  const f = fixture()
  const runtime = new NativeExecutionProfileRuntime({ profile: { profileId: 'native-declaration-test', agentId: 'native-declaration-agent',
    codexBin: process.env.CYF_CODEX_BIN || '/usr/local/bin/codex', codexHome: f.options.sourceHome,
    typedInspectionProviderNetwork: 'restricted-proxy', typedInspectionProviderId: 'isolation-probe',
    typedInspectionProviderBaseUrl: process.env.CYF_NATIVE_DECLARATION_PROVIDER_URL, typedInspectionNetworkConnectTimeoutMs: 10000 },
    materializerRoot: mkdir(resolve(f.root, 'declaration-inputs')), stateRoot: f.options.stateRoot, nativeToolchain: realToolchain() })
  try {
    assert.equal(runtime.nativeExecutionDeclaration(), null)
    const declaration = await runtime.measureNativeExecution()
    if (!declaration) console.log('native declaration failure:', JSON.stringify(runtime.nativeExecutionMeasurementFailure))
    assert.deepEqual(declaration, { schemaVersion: 1, executionProtocolVersion: 6, toolPolicyRef: 'NATIVE_LOCAL_FILES_V1',
      outputMimeTypes: ['text/plain', 'text/markdown', 'text/html', 'application/json'] })
    assert.equal(runtime.nativeExecutionDeclaration(), declaration)
    assert.equal(runtime.activeAdapters.size, 0)
    console.log('native declaration real engine/TLS/shell passed; model turn and API commit: NOT_RUN')
  } finally { await runtime.dispose(); f.cleanup() }
})

test('minimal toolchain keeps shell-only default and optionally pins the running Node and dependencies', t => {
  const shell = measureMinimalNativeExecutionToolchain()
  assert.equal(shell.files.some(file => file.sandboxPath === '/usr/bin/node'), false)
  try { validateNativeExecutionToolchain({ ...shell, files: [...shell.files, tool(process.execPath, '/usr/bin/node')] }) }
  catch (error) { if (error.code !== 'NATIVE_EXECUTION_TOOLCHAIN_UNSAFE') throw error; t.skip('running Node is not trusted for this UID'); return }
  const withNode = measureMinimalNativeExecutionToolchain({ nodeBin: process.execPath })
  const node = withNode.files.find(file => file.sandboxPath === '/usr/bin/node')
  assert.equal(node.sourcePath, realpathSync(process.execPath))
  assert.equal(node.sha256, sha256(process.execPath))
  assert.ok(shell.files.every(file => withNode.files.some(candidate => candidate.sandboxPath === file.sandboxPath && candidate.sha256 === file.sha256)))
  assert.throws(() => measureMinimalNativeExecutionToolchain({ nodeBin: '/usr/bin/bash' }), /TOOLCHAIN_NODE_INVALID/)
  assert.throws(() => measureMinimalNativeExecutionToolchain({ nodeBin: 'node' }), /TOOLCHAIN_NODE_INVALID/)
  assert.throws(() => measureMinimalNativeExecutionToolchain({ nodeBin: '/no/such/node' }))
  assert.throws(() => validateNativeExecutionToolchain({ ...withNode, files: withNode.files.map(file => file === node ? { ...file, sha256: 'a'.repeat(64) } : file) }), /TOOLCHAIN_DRIFT/)
})

test('real isolated native Node runs package mjs and reads inputs and writes outputs', { skip: process.env.CYF_NATIVE_NODE_ISOLATION_PROBE !== '1' }, () => {
  const f = fixture()
  try {
    const packageRoot = f.options.skills[0].packageRoot
    writeFileSync(resolve(packageRoot, 'run.mjs'), "import { readFileSync, writeFileSync } from 'node:fs'; writeFileSync('/outputs/node.txt', readFileSync('/inputs/source.txt')); console.log('node-package-ok')\n", { mode: 0o600 })
    const skills = [{ ...f.options.skills[0], packageTreeDigest: skillPackageTreeDigest(packageRoot) }]
    const layout = prepareNativeExecutionLayout({ ...f.options, skills, toolchain: measureMinimalNativeExecutionToolchain({ nodeBin: process.execPath }) })
    const codexHome = mkdir(resolve(f.options.stateRoot, 'engine-home')); writeFileSync(resolve(codexHome, 'config.toml'), buildNativeExecutionCodexConfig(buildTypedInspectionCodexConfig({})), { mode: 0o600 })
    const neutralDirectory = mkdir(resolve(f.options.stateRoot, 'neutral')); const skillsDirectory = mkdir(resolve(f.options.stateRoot, 'skills')); mkdir(resolve(skillsDirectory, 'authorized-helper'))
    const args = ['--unshare-all', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/inputs', '--ro-bind', f.options.inputDirectory, '/inputs',
      ...nativeExecutionMountArgs({ layout, engineState: { codexHome }, neutralDirectory, skillsDirectory }), '--setenv', 'HOME', '/state/home', '--setenv', 'CODEX_HOME', '/state/codex-home', '--chdir', '/execution',
      '/usr/bin/node', '/state/codex-home/skills/authorized-helper/run.mjs']
    const result = spawnSync('/usr/bin/bwrap', args, { encoding: 'utf8', env: { LANG: 'C.UTF-8' } })
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'node-package-ok')
    assert.equal(readFileSync(resolve(f.options.draftsDirectory, 'node.txt'), 'utf8'), 'input-bytes')
  } finally { f.cleanup() }
})

test('multiple selected packages bind to one execution, not separate skill principals', () => {
  const f = fixture()
  try {
    const secondRoot = mkdir(resolve(f.root, 'second-package'))
    writeFileSync(resolve(secondRoot, 'SKILL.md'), 'Second fixture')
    const skills = [...f.options.skills, { skillKey: 'second', packageRoot: secondRoot, packageTreeDigest: skillPackageTreeDigest(secondRoot) }]
    const skillConfiguration = skills.map(({ skillKey }) => ({ skillKey, configuration: { marker: `private-${skillKey}` }, networkOrigins: [`https://${skillKey}.invalid`] }))
    const options = { ...f.options, nativeExecution: { ...f.options.nativeExecution, networkAccess: true }, skills, skillConfiguration }
    const layout = prepareNativeExecutionLayout(options)
    assert.deepEqual(layout.binding.networkOrigins, ['https://authorized-helper.invalid', 'https://second.invalid'])
    assert.deepEqual(layout.binding.skillConfiguration.map(row => row.skillKey), ['authorized-helper', 'second'])
    assert.ok(!JSON.stringify(layout.binding).includes('private-second'))
    assert.throws(() => prepareNativeExecutionLayout({ ...options, skills: skills.slice(0, 1) }), /CONFIG_BINDING_INVALID/)
  } finally { f.cleanup() }
})

test('selected skill configuration is read-only and binds network and configuration digests without persisting secrets in mapping', () => {
  const f = fixture()
  try {
    const skillConfiguration = [{ skillKey: 'authorized-helper', configuration: { apiKey: 'synthetic-secret' }, networkOrigins: ['https://service.invalid'] }]
    const nativeExecution = { ...f.options.nativeExecution, networkAccess: true }
    const layout = prepareNativeExecutionLayout({ ...f.options, nativeExecution, skillConfiguration })
    assert.deepEqual(layout.binding.networkOrigins, ['https://service.invalid'])
    assert.equal(layout.binding.networkAccess, true)
    assert.equal(JSON.stringify(layout.binding).includes('synthetic-secret'), false)
    const engineState = { directory: '/private/request', codexHome: '/private/request/codex-home' }
    const args = nativeExecutionMountArgs({ layout, engineState, neutralDirectory: '/private/neutral', skillsDirectory: '/private/skills', skillConfigurationDirectory: '/private/request/skill-config' })
    const at = args.indexOf('/private/request/skill-config')
    assert.equal(args[at - 1], '--ro-bind'); assert.equal(args[at + 1], '/skill-config')
    assert.ok(args.includes('CYF_SKILL_CONFIG_DIR'))
    assert.match(buildNativeExecutionCodexConfig(buildTypedInspectionCodexConfig({}), { networkAccess: true }), /enabled = true/)
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, skillConfiguration }), /NETWORK_BINDING_INVALID/)
    assert.throws(() => prepareNativeExecutionLayout({ ...f.options, nativeExecution, skillConfiguration: [{ ...skillConfiguration[0], skillKey: 'unselected' }] }), /CONFIG_BINDING_INVALID/)
    const changed = prepareNativeExecutionLayout({ ...f.options, nativeExecution, skillConfiguration: [{ ...skillConfiguration[0], configuration: { apiKey: 'rotated' } }] })
    assert.notEqual(layout.digest, changed.digest)
  } finally { f.cleanup() }
})

test('native skill configuration is removed on suspend, process exit and profile disposal', async () => {
  for (const close of ['suspend', 'exit', 'dispose']) {
    const f = fixture(); const { runtime } = stubRuntime(f)
    try {
      const skillConfiguration = [{ skillKey: 'authorized-helper', configuration: { apiKey: 'synthetic-secret' }, networkOrigins: [] }]
      const adapter = await open(runtime, f, { skillConfiguration })
      const directory = adapter.spawnArgs.nativeView.skillConfigurationDirectory
      assert.equal(JSON.parse(readFileSync(resolve(directory, 'authorized-helper.json'), 'utf8')).apiKey, 'synthetic-secret')
      if (close === 'suspend') await runtime.suspendAdapter(f.binding.requestKey)
      if (close === 'exit') adapter.emit('exit')
      if (close === 'dispose') await runtime.dispose()
      assert.equal(existsSync(directory), false)
      assert.equal(existsSync(adapter.spawnArgs.engineState.directory), true)
    } finally { await runtime.dispose(); f.cleanup() }
  }
})

test('SCRIPT declaration requires its own successful configured package and restricted network probe; failures retain LOCAL', async () => {
  const f = fixture()
  try {
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    const node = tool('/usr/bin/bash', '/usr/bin/node') // The adapter is mocked; no program is executed.
    Object.assign(runtime, { materializerRoot: mkdir(resolve(f.root, 'script-measurements')), profile: { typedInspectionProviderNetwork: 'restricted-proxy', typedInspectionNetworkConnectTimeoutMs: 1000 }, nativeToolchain: { ...f.options.toolchain, files: [...f.options.toolchain.files, node] }, activeAdapters: new Map() })
    let mode = 'ok', releases = 0, scriptOpens = 0
    runtime.openNativeExecutionAdapter = async (inputs, id, binding, options) => {
      assert.equal(id, binding.requestKey)
      if (options.nativeExecution.networkAccess) {
        scriptOpens++
        assert.equal(options.skills[0].skillKey, 'probe-skill')
        const syntax = spawnSync(process.execPath, ['--check', resolve(options.skills[0].packageRoot, 'probe.mjs')], { encoding: 'utf8' })
        assert.equal(syntax.status, 0, syntax.stderr)
        assert.equal(options.skillConfiguration[0].configuration.marker, 'synthetic-config')
        assert.match(options.skillConfiguration[0].networkOrigins[0], /^https:\/\/127\.0\.0\.1:\d+$/)
        if (mode === 'script-open-fail') throw Error('no script adapter')
        return { nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: mode !== 'script-network-fail' } },
          request: async (method, args) => { assert.equal(method, 'command/exec'); assert.equal(args.command[0], '/usr/bin/node'); assert.equal(args.sandboxPolicy.networkAccess, true)
            if (mode === 'script-exec-fail') return { exitCode: 1 }
            writeFileSync(resolve(options.draftsDirectory, 'script-probe.txt'), 'script-ok'); return { exitCode: 0, stdout: 'script-ok\n' } } }
      }
      runtime.activeAdapters.set(id, { egress: { measureAllowedTls: async () => ({ measured: true, tlsVerified: true }) } })
      return { nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: true } }, readback: { providerCaTrust: {} },
        request: async () => { writeFileSync(resolve(options.draftsDirectory, 'probe.txt'), readFileSync(resolve(inputs, 'probe.txt'))); return { exitCode: 0, stdout: 'native-declaration-probe' } } }
    }
    runtime.releaseAdapter = async id => { releases++; runtime.activeAdapters.delete(id); if (mode === 'script-cleanup-fail' && id.startsWith('native-script-')) throw Error('cleanup') }
    const declaration = await runtime.measureNativeExecution()
    assert.deepEqual(declaration.supportedToolPolicyRefs, ['NATIVE_SKILL_SCRIPT_V1'])
    assert.deepEqual(declaration.outputMimeTypes, ['text/plain', 'text/markdown', 'text/html', 'application/json', 'image/png'])
    for (mode of ['script-open-fail', 'script-network-fail', 'script-exec-fail', 'script-cleanup-fail']) {
      const local = await runtime.measureNativeExecution()
      assert.equal(local.toolPolicyRef, 'NATIVE_LOCAL_FILES_V1'); assert.equal(Object.hasOwn(local, 'supportedToolPolicyRefs'), false)
      assert.deepEqual(local.outputMimeTypes, ['text/plain', 'text/markdown', 'text/html', 'application/json'])
      assert.ok(runtime.nativeScriptMeasurementFailure)
    }
    assert.equal(scriptOpens, 5); assert.equal(releases, 10)
    assert.deepEqual((await import('node:fs')).readdirSync(runtime.materializerRoot), [])
  } finally { f.cleanup() }
})

test('DOMAIN declaration requires the challenge from the current lookup socket', async () => {
  const { request } = await import('node:http')
  const { open } = await import('node:fs/promises')
  const f = fixture()
  try {
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    Object.assign(runtime, { materializerRoot: f.root, nativeToolchain: { files: [tool('/usr/bin/python3', '/usr/bin/python3')] } })
    let echo = true, released = 0
    runtime.openNativeExecutionAdapter = async (_inputs, _id, _binding, { nativeExecution }) => ({
      nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: true } },
      request: async () => {
        const dir = await open(resolve(nativeExecution.businessSocket, '..'), 'r')
        const challenge = await new Promise((ok, fail) => {
          const req = request({ socketPath: `/proc/self/fd/${dir.fd}/api.sock`, path: '/probe/lookup', method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
            let text = ''; res.on('data', chunk => { text += chunk }); res.on('end', () => ok(JSON.parse(text).challenge)); res.on('error', fail)
          }); req.on('error', fail); req.end('{}')
        }).finally(() => dir.close())
        return { exitCode: 0, stdout: echo ? challenge : 'stale-challenge' }
      }
    })
    runtime.releaseAdapter = async () => { released++ }
    assert.equal(await runtime._measureNativeDomainApi(), true)
    echo = false
    assert.equal(await runtime._measureNativeDomainApi(), false)
    assert.equal(released, 2)
  } finally { f.cleanup() }
})

test('real SCRIPT declaration uses Node package, read-only config and additional-origin proxy without a model turn', { skip: !realProbe || !process.env.CYF_NATIVE_DECLARATION_PROVIDER_URL }, async () => {
  const f = fixture()
  const runtime = new NativeExecutionProfileRuntime({ profile: { profileId: 'native-script-declaration-test', agentId: 'native-script-declaration-agent',
    codexBin: process.env.CYF_CODEX_BIN || '/usr/local/bin/codex', codexHome: f.options.sourceHome,
    typedInspectionProviderNetwork: 'restricted-proxy', typedInspectionProviderId: 'isolation-probe',
    typedInspectionProviderBaseUrl: process.env.CYF_NATIVE_DECLARATION_PROVIDER_URL, typedInspectionNetworkConnectTimeoutMs: 10000 },
    materializerRoot: mkdir(resolve(f.root, 'script-declaration-inputs')), stateRoot: f.options.stateRoot, nativeToolchain: realToolchain({ nodeBin: process.execPath }) })
  // This fixture has only synthetic auth/config; log syscall, path and callsite, never file contents.
  const openMeasured = runtime._openNativeExecutionAdapter.bind(runtime)
  runtime._openNativeExecutionAdapter = async (...args) => {
    try { return await openMeasured(...args) } catch (error) {
      console.log('fixture engine-open failure:', JSON.stringify({ code: error.code, syscall: error.syscall, path: error.path, stack: error.stack?.split('\n').slice(1, 5) }))
      throw error
    }
  }
  try {
    const declaration = await runtime.measureNativeExecution()
    console.log('local measurement failure:', JSON.stringify(runtime.nativeExecutionMeasurementFailure))
    console.log('script measurement failure:', JSON.stringify(runtime.nativeScriptMeasurementFailure))
    assert.equal(declaration?.toolPolicyRef, 'NATIVE_LOCAL_FILES_V1')
    assert.deepEqual(declaration?.supportedToolPolicyRefs, ['NATIVE_SKILL_SCRIPT_V1'])
    assert.deepEqual(declaration?.outputMimeTypes, ['text/plain', 'text/markdown', 'text/html', 'application/json', 'image/png'])
    assert.equal(runtime.activeAdapters.size, 0)
    console.log('real SCRIPT declaration passed; model turn, real credential and paid API: NOT_RUN')
  } finally { await runtime.dispose(); f.cleanup() }
})

test('Office declaration requires actual document reopens; document failure retains existing text/image capability', async () => {
  const { DOCUMENT_PROBE, DOCUMENT_MIMES } = await import('../native-document-toolchain.mjs')
  const f = fixture()
  try {
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    Object.assign(runtime, { materializerRoot: mkdir(resolve(f.root, 'document-measurements')), profile: { typedInspectionProviderNetwork: 'restricted-proxy' },
      nativeToolchain: { ...f.options.toolchain, files: [...f.options.toolchain.files, tool('/usr/bin/bash', DOCUMENT_PROBE)] }, activeAdapters: new Map() })
    let success = true
    runtime._measureNativeSkillScript = async () => true
    runtime.openNativeExecutionAdapter = async (inputs, id, binding, options) => {
      runtime.activeAdapters.set(id, { egress: { measureAllowedTls: async () => ({ measured: true, tlsVerified: true }) } })
      return { nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: true } }, readback: { providerCaTrust: {} },
        request: async (_method, args, rpcTimeout) => {
          assert.equal(args.disableTimeout, true); assert.equal(Object.hasOwn(args, 'timeoutMs'), false); assert.equal(rpcTimeout, null)
          if (args.command[0] === '/usr/bin/python3') {
            assert.deepEqual(args.command, ['/usr/bin/python3', '-I', '-B', DOCUMENT_PROBE])
            assert.equal(args.sandboxPolicy.networkAccess, false)
            return { exitCode: success ? 0 : 1, stdout: success ? 'native-documents-ready\n' : '' }
          }
          writeFileSync(resolve(options.draftsDirectory, 'probe.txt'), readFileSync(resolve(inputs, 'probe.txt')))
          return { exitCode: 0, stdout: 'native-declaration-probe' }
        } }
    }
    runtime.releaseAdapter = async id => { runtime.activeAdapters.delete(id) }
    const ready = await runtime.measureNativeExecution()
    assert.deepEqual(ready.outputMimeTypes.slice(-DOCUMENT_MIMES.length), DOCUMENT_MIMES)
    assert.ok(ready.outputMimeTypes.includes('image/png'))
    runtime._measureNativeSkillScript = async () => false
    runtime._measureNativeDomainApi = async () => true
    assert.deepEqual((await runtime.measureNativeExecution()).supportedToolPolicyRefs,['NATIVE_DOMAIN_API_V1'])
    runtime._measureNativeSkillScript = async () => true
    runtime._measureNativeDomainApi = async () => false
    success = false
    const failed = await runtime.measureNativeExecution()
    assert.deepEqual(failed.outputMimeTypes, ['text/plain', 'text/markdown', 'text/html', 'application/json', 'image/png'])
    assert.equal(runtime.nativeDocumentMeasurementFailure.code, 'NATIVE_DOCUMENT_PROBE_FAILED')
    assert.equal(runtime.activeAdapters.size, 0)
  } finally { f.cleanup() }
})

test('browser readiness requires a successful process probe and retains text/Office when it fails', async () => {
  const { BROWSER_PROBE } = await import('../native-browser-toolchain.mjs')
  const { DOCUMENT_PROBE, DOCUMENT_MIMES } = await import('../native-document-toolchain.mjs')
  const f = fixture()
  try {
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    Object.assign(runtime, { materializerRoot: mkdir(resolve(f.root, 'browser-measurements')), profile: { typedInspectionProviderNetwork: 'restricted-proxy' },
      nativeToolchain: { ...f.options.toolchain, files: [...f.options.toolchain.files, tool('/usr/bin/bash', BROWSER_PROBE), tool('/usr/bin/bash', DOCUMENT_PROBE)] }, activeAdapters: new Map() })
    let success = true
    runtime._measureNativeSkillScript = async () => false
    runtime.openNativeExecutionAdapter = async (inputs, id, binding, options) => {
      runtime.activeAdapters.set(id, { egress: { measureAllowedTls: async () => ({ measured: true, tlsVerified: true }) } })
      return { nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: true } }, readback: { providerCaTrust: {} },
        request: async (_method, args, rpcTimeout) => {
          assert.equal(args.disableTimeout, true); assert.equal(Object.hasOwn(args, 'timeoutMs'), false); assert.equal(rpcTimeout, null)
          if (args.command[0] === '/usr/bin/python3') return { exitCode: 0, stdout: 'native-documents-ready' }
          if (args.command[1] === BROWSER_PROBE) {
            assert.equal(args.permissionProfile, 'native-execution')
            return { exitCode: success ? 0 : 1, stdout: success ? 'native-browser-ready' : '' }
          }
          writeFileSync(resolve(options.draftsDirectory, 'probe.txt'), readFileSync(resolve(inputs, 'probe.txt')))
          return { exitCode: 0, stdout: 'native-declaration-probe' }
        } }
    }
    runtime.releaseAdapter = async id => { runtime.activeAdapters.delete(id) }
    const ready = await runtime.measureNativeExecution()
    assert.equal(runtime.nativeBrowserReady, true)
    assert.ok(ready.outputMimeTypes.includes('image/png'))
    assert.deepEqual(ready.outputMimeTypes.slice(-DOCUMENT_MIMES.length), DOCUMENT_MIMES)
    success = false
    const failed = await runtime.measureNativeExecution()
    assert.equal(runtime.nativeBrowserReady, false)
    assert.deepEqual(failed.outputMimeTypes, ['text/plain', 'text/markdown', 'text/html', 'application/json', ...DOCUMENT_MIMES])
    assert.equal(runtime.nativeBrowserMeasurementFailure.code, 'NATIVE_BROWSER_PROBE_FAILED')
    assert.equal(runtime.activeAdapters.size, 0)
  } finally { f.cleanup() }
})

test('native inner permissions allow socket IPC while retaining filesystem boundaries', () => {
  const config = { web_search: 'disabled', approval_policy: 'never', default_permissions: 'native-execution', permissions: { 'native-execution': { filesystem: { ...nativeFilesystemPermissions }, network: { enabled: true } } } }
  verifyNativeExecutionConfig({ config: { config } })
  config.permissions['native-execution'].network.enabled = false
  assert.throws(() => verifyNativeExecutionConfig({ config: { config } }), /CONFIG_READBACK_MISMATCH/)
  config.permissions['native-execution'].network.enabled = true
  config.permissions['native-execution'].filesystem['/state/codex-home'] = 'write'
  assert.throws(() => verifyNativeExecutionConfig({ config: { config } }), /CONFIG_READBACK_MISMATCH/)
  delete config.permissions['native-execution'].filesystem['/state/codex-home']
  config.permissions['native-execution'].filesystem['/'] = 'write'
  assert.throws(() => verifyNativeExecutionConfig({ config: { config } }), /CONFIG_READBACK_MISMATCH/)
})

test('PDF capability requires its real render/reopen probe; failure retains Office and browser', async () => {
  const { BROWSER_PROBE } = await import('../native-browser-toolchain.mjs')
  const { DOCUMENT_PROBE, PDF_PROBE, DOCUMENT_MIMES } = await import('../native-document-toolchain.mjs')
  const f = fixture()
  try {
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    Object.assign(runtime, { materializerRoot: mkdir(resolve(f.root, 'pdf-measurements')), profile: { typedInspectionProviderNetwork: 'restricted-proxy' },
      nativeToolchain: { ...f.options.toolchain, files: [...f.options.toolchain.files, ...[BROWSER_PROBE, DOCUMENT_PROBE, PDF_PROBE].map(path => tool('/usr/bin/bash', path))] }, activeAdapters: new Map() })
    let success = true, legacy = false, fallbackCalls = 0
    runtime._measureNativeSkillScript = async () => false
    runtime.openNativeExecutionAdapter = async (inputs, id, binding, options) => {
      runtime.activeAdapters.set(id, { egress: { measureAllowedTls: async () => ({ measured: true, tlsVerified: true }) } })
      return { nativeExecutionIsolation: { network: { measured: true, nftDefaultDropReadback: true, directInternetBlocked: true } }, readback: { providerCaTrust: {} },
        request: async (_method, args, rpcTimeout) => {
          assert.equal(args.disableTimeout, true); assert.equal(Object.hasOwn(args, 'timeoutMs'), false); assert.equal(rpcTimeout, null)
          if (args.command.includes(DOCUMENT_PROBE)) return { exitCode: 0, stdout: 'native-documents-ready' }
          if (args.command.includes(PDF_PROBE)) {
            fallbackCalls++
            assert.equal(legacy, true)
            return { exitCode: 0, stdout: 'native-pdf-ready' }
          }
          if (args.command.includes(BROWSER_PROBE)) {
            assert.equal(args.command.at(-1), '--with-pdf')
            assert.equal(args.permissionProfile, 'native-execution')
            return { exitCode: 0, stdout: legacy ? 'native-browser-ready' : success ? 'native-browser-ready\nnative-pdf-ready' : 'native-browser-ready\nnative-pdf-unavailable' }
          }
          writeFileSync(resolve(options.draftsDirectory, 'probe.txt'), readFileSync(resolve(inputs, 'probe.txt')))
          return { exitCode: 0, stdout: 'native-declaration-probe' }
        } }
    }
    runtime.releaseAdapter = async id => { runtime.activeAdapters.delete(id) }
    assert.ok((await runtime.measureNativeExecution()).outputMimeTypes.includes('application/pdf'))
    success = false
    assert.deepEqual((await runtime.measureNativeExecution()).outputMimeTypes, ['text/plain', 'text/markdown', 'text/html', 'application/json', 'image/png', ...DOCUMENT_MIMES])
    assert.equal(runtime.nativeBrowserReady, true)
    assert.equal(runtime.nativePdfMeasurementFailure.code, 'NATIVE_PDF_PROBE_FAILED')
    assert.equal(fallbackCalls, 0)
    legacy = true
    assert.ok((await runtime.measureNativeExecution()).outputMimeTypes.includes('application/pdf'))
    assert.equal(fallbackCalls, 1)
    assert.equal(runtime.activeAdapters.size, 0)
  } finally { f.cleanup() }
})

test('hosted live search stays in the selected skill binding, separate from shell egress and read-only inspection', async () => {
  const f = fixture(); const { runtime } = stubRuntime(f)
  try {
    const disabled = prepareNativeExecutionLayout(f.options)
    assert.equal(disabled.binding.webSearch, undefined)
    const skillConfiguration = [{ skillKey: 'authorized-helper', configuration: {}, networkOrigins: [], webSearch: 'live' }]
    const enabled = prepareNativeExecutionLayout({ ...f.options, skillConfiguration })
    assert.equal(enabled.binding.webSearch, 'live')
    assert.equal(enabled.binding.networkAccess, false)
    assert.deepEqual(enabled.binding.networkOrigins, [])
    assert.notEqual(enabled.digest, disabled.digest)
    const inspection = buildTypedInspectionCodexConfig({})
    assert.match(inspection, /web_search = "disabled"/)
    assert.match(buildNativeExecutionCodexConfig(inspection), /web_search = "disabled"/)
    assert.match(buildNativeExecutionCodexConfig(inspection, { webSearch: 'live' }), /web_search = "live"/)
    const adapter = await open(runtime, f, { skillConfiguration })
    assert.match(readFileSync(resolve(adapter.spawnArgs.engineState.codexHome, 'config.toml'), 'utf8'), /web_search = "live"/)
    const config = { web_search: 'disabled', approval_policy: 'never', default_permissions: 'native-execution', permissions: { 'native-execution': { filesystem: nativeFilesystemPermissions, network: { enabled: true } } } }
    assert.throws(() => verifyNativeExecutionConfig({ config: { config } }, 'live'), /CONFIG_READBACK_MISMATCH/)
    config.web_search = 'live'
    verifyNativeExecutionConfig({ config: { config } }, 'live')
    assert.throws(() => verifyNativeExecutionConfig({ config: { config } }), /CONFIG_READBACK_MISMATCH/)
    await runtime.dispose(); runtime.disposed = false
    await assert.rejects(open(runtime, f, { requireExistingState: true }), { code: 'NATIVE_EXECUTION_RECOVERY_ENVIRONMENT_CHANGED' })
  } finally { await runtime.dispose(); f.cleanup() }
})

test('operator model catalog is snapshotted, mounted read-only and bound across native recovery', async () => {
  const f = fixture(); const { runtime } = stubRuntime(f)
  try {
    const path = resolve(f.root, 'models.json')
    writeFileSync(path, JSON.stringify({ models: [{ slug: 'fixture-model', supports_tools: true, supports_search_tool: true }] }), { mode: 0o600 })
    runtime.nativeModelCatalog = loadNativeModelCatalog(path)
    const first = runtime.nativeModelCatalog.sha256
    const adapter = await open(runtime, f)
    const { engineState, nativeView } = adapter.spawnArgs
    assert.equal(nativeView.layout.binding.modelCatalogSha256, first)
    assert.match(readFileSync(resolve(engineState.codexHome, 'config.toml'), 'utf8'), /^model_catalog_json = "\/state\/codex-home\/model-catalog.json"/)
    assert.equal(sha256(engineState.modelCatalogPath), first)
    const args = nativeExecutionMountArgs({ layout: nativeView.layout, engineState, neutralDirectory: '/neutral', skillsDirectory: '/skills' })
    assert.equal(args[args.indexOf(engineState.modelCatalogPath) - 1], '--ro-bind')
    writeFileSync(path, JSON.stringify({ models: [{ slug: 'fixture-model', supports_search_tool: false }] }))
    assert.equal(runtime.nativeModelCatalog.sha256, first)
    await runtime.dispose(); runtime.disposed = false
    runtime.nativeModelCatalog = loadNativeModelCatalog(path)
    await assert.rejects(open(runtime, f, { requireExistingState: true }), { code: 'NATIVE_EXECUTION_RECOVERY_ENVIRONMENT_CHANGED' })
    chmodSync(path, 0o666)
    assert.throws(() => loadNativeModelCatalog(path), /CATALOG_UNSAFE/)
  } finally { await runtime.dispose(); f.cleanup() }
})

test('native model catalog path survives the actual agent profile normalization', async () => {
  const { normalizeProfile } = await import('../agent-client.mjs')
  assert.equal(normalizeProfile({ nativeModelCatalogPath: '/private/models.json' }, {}, 0, { isolated: true }).nativeModelCatalogPath, '/private/models.json')
  assert.equal(normalizeProfile({}, {}, 0, { isolated: true }).nativeModelCatalogPath, '')
})


test('native startup retries only a cleaned engine-open RPC timeout, once and single-flight', async () => {
  const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
  let calls = 0, release
  const cleaned = new Promise(resolve => { release = resolve })
  const declaration = Object.freeze({ executionProtocolVersion: 6 })
  runtime._measureNativeExecution = async () => {
    calls++
    if (calls === 1) {
      runtime.nativeExecutionMeasurementFailure = { stage: 'engine-open', code: 'APP_SERVER_RPC_TIMEOUT' }
      await cleaned
      return null
    }
    return declaration
  }
  const first = runtime.measureNativeExecution()
  assert.equal(first, runtime.measureNativeExecution())
  assert.equal(calls, 1)
  release()
  assert.equal(await first, declaration)
  assert.equal(calls, 2)
  assert.equal(runtime.nativeExecutionDeclaration(), declaration)
  assert.equal(runtime.nativeExecutionMeasurementPending, null)
})

test('native startup does not loop or retry permanent, cleanup, execution or disposed failures', async () => {
  for (const [stage, code, disposed, expected] of [
    ['engine-open', 'APP_SERVER_RPC_TIMEOUT', false, 2],
    ['engine-open', 'CODEX_APP_SERVER_BINARY_UNTRUSTED', false, 1],
    ['cleanup', 'NATIVE_EXECUTION_CLEANUP_FAILED', false, 1],
    ['shell', 'APP_SERVER_RPC_TIMEOUT', false, 1],
    ['engine-open', 'APP_SERVER_RPC_TIMEOUT', true, 1]
  ]) {
    const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
    let calls = 0
    runtime._measureNativeExecution = async () => {
      calls++
      runtime.nativeExecutionMeasurementFailure = { stage, code }
      runtime.disposed = disposed
      return null
    }
    assert.equal(await runtime.measureNativeExecution(), null)
    assert.equal(calls, expected)
    assert.equal(runtime.nativeExecutionDeclaration(), null)
    assert.equal(runtime.nativeExecutionMeasurementPending, null)
    assert.deepEqual(runtime.nativeExecutionMeasurementFailure, { stage, code })
  }
})

test('prospective comparison measures actual installed policy without starting or requiring an execution', () => {
  const f = fixture()
  try {
    const { skills, toolchain, stateRoot, nativeExecution } = f.options
    const settings = { model:'model', effort:'medium', engineVersion:'engine', instructionsSha256:'instructions',
      toolPolicyRef:'policy', binarySha256:'binary', channelNamespace:'namespace',coveragePolicyVersion:'unverified' }
    const skillConfiguration = [{skillKey:skills[0].skillKey, configuration:{key:'synthetic-private'}, networkOrigins:[]}]
    const launch = prepareNativeExecutionLayout({...f.options,skillConfiguration})
    const expected = nativeDispatchGroup(launch.binding,settings)
    rmSync(f.execution,{recursive:true})
    const options = {skills,toolchain,stateRoot,skillConfiguration,tools:nativeExecution.tools,networkAccess:false,modelCatalogSha256:null}
    const before = measureProspectiveNativeGroup(options,settings)
    const composite = {...settings,childRouteSha256:'a'.repeat(64)}
    assert.deepEqual(measureProspectiveNativeGroup(options,composite),nativeDispatchGroup(launch.binding,composite))
    assert.notEqual(nativeDispatchGroup(launch.binding,composite).routeSha256,expected.routeSha256)
    assert.notEqual(nativeDispatchGroup(launch.binding,composite).executionConfigSha256,expected.executionConfigSha256)
    assert.equal(nativeDispatchGroup(launch.binding,{...settings,childRouteSha256:null}),null)
    assert.deepEqual(before,expected); assert.deepEqual(Object.keys(before).sort(),['executionConfigSha256','routeSha256','toolConfigSha256','version'])
    for (const key of ['skills','skillConfiguration','networkAccess','modelCatalogSha256']) assert.equal(measureProspectiveNativeGroup({...options,[key]:undefined},settings),null)
    for (const key of Object.keys(settings).filter(key=>key!=='effort')) assert.equal(measureProspectiveNativeGroup(options,{...settings,[key]:undefined}),null)
    const defaultPolicy=measureProspectiveNativeGroup(options,{...settings,effort:undefined})
    assert.ok(defaultPolicy);assert.notEqual(defaultPolicy.executionConfigSha256,expected.executionConfigSha256)
    assert.notDeepEqual(measureProspectiveNativeGroup({...options,tools:[]},settings),expected)
    assert.notDeepEqual(measureProspectiveNativeGroup({...options,skillConfiguration:[]},settings),expected)
    writeFileSync(resolve(skills[0].packageRoot,'SKILL.md'),'changed')
    assert.throws(() => measureProspectiveNativeGroup(options,settings),/SKILL_PACKAGE_CHANGED/)
    assert.equal(existsSync(f.execution),false)
  } finally { f.cleanup() }
})

test('prospective profile refuses an unverified binary and never warms up on a budget read', () => {
  const f=fixture()
  try {
    const { runtime,counts }=stubRuntime(f)
    runtime.profile.typedInspectionProviderId='provider';runtime.profile.typedInspectionProviderBaseUrl='https://provider.invalid'
    runtime.nativeExecutionReadback={schemaVersion:1};runtime.nativeBinaryMeasurement={ measured:true, binarySha256:'a'.repeat(64), cliVersion:'1.2.3' }
    runtime.measureBinary=()=>assert.fail('no executable measurement on budget read');runtime.egressFactory=()=>assert.fail('no provider call')
    assert.equal(runtime.prospectiveNativeGroup({}),null);assert.equal(counts().spawns,0)
  } finally { f.cleanup() }
})

test('task pre-dispatch uses the artifact owner output tool contract and rejects unresolved or private selections',async()=>{
  const {compareProspectiveTaskConfiguration}=await import('../native-execution.mjs')
  const {NativeArtifactSession}=await import('../native-artifact-session.mjs')
  const call={prospectiveNativeGroup: input=>input}, intent={scopeKind:'TASK',outputs:{dataSchema:null},entries:[],skillConfiguration:[],privateTools:null,toolPolicyRef:'NATIVE_LOCAL_FILES_V1'}
  for(const dataSchema of [null,{type:'string'}]) {
    const outputs={dataSchema}, session=new NativeArtifactSession({store:{command:{executionProtocolVersion:6,outputs}},checkActive(){},validateSnapshot(){}})
    const inputs=compareProspectiveTaskConfiguration(call,{...intent,outputs});assert.deepEqual(inputs.tools,session.policy().tools)
    assert.match(inputs.instructionsSha256,/^[0-9a-f]{64}$/);assert.equal(inputs.networkAccess,false)
  }
  for(const change of [{scopeKind:'PRIVATE'},{outputs:{}},{entries:undefined},{skillConfiguration:undefined},{privateTools:undefined},{privateTools:{tools:[]}}, {toolPolicyRef:'NATIVE_SKILL_SCRIPT_V1'}])
    assert.equal(compareProspectiveTaskConfiguration(call,{...intent,...change}),null)
})

test('prepared pinned image measures the same mounted or substituted tool group as launch without execution',async()=>{
  const {comparePreparedInstructionConfiguration}=await import('../native-execution.mjs');
  const comparePreparedImage=(runtime,outputs,entry,...args)=>comparePreparedInstructionConfiguration(runtime ?? {prospectiveNativeGroup:()=>assert.fail()},outputs,entry,[],...args);
  const {nativeImageRouteDigest,nativeImageToolDefinition}=await import('../native-image-tool.mjs');
  const {nativeArtifactOutputTools}=await import('../native-artifact-session.mjs');
  const f=fixture();try {
    const descriptor={...f.options.skills[0],skillKey:'image-generate',skillInstallationId:'installed',packageSha256:'a'.repeat(64)};
    const outputs={mimeTypes:['image/png'],dataSchema:null};
    const provider={id:'gateway',wireApi:'responses',baseUrl:'https://example.invalid/v1'};
    const config={config:{cli_auth_credentials_store:'file',model_provider:'gateway',model_providers:{gateway:{base_url:provider.baseUrl,wire_api:'responses',requires_openai_auth:true}}}};
    const toolchain=validateNativeExecutionToolchain(f.options.toolchain);
    for(const mountPinnedSkill of [true,false]) {
      const settings={generatePackageSha256:descriptor.packageSha256,model:'image',channel:'standard',tier:'base',priceVersion:'v1',mountPinnedSkill};
      const p=comparePreparedImage({prospectiveNativeGroup:p=>p},outputs,{descriptor},settings,provider,config);
      const route={model:'model',effort:'medium',engineVersion:'codex-cli-0.167.0',channelNamespace:'provider',binarySha256:'binary',coveragePolicyVersion:'NATIVE_PINNED_IMAGE_V1',childRouteSha256:nativeImageRouteDigest('generate',settings,provider),toolPolicyRef:p.toolPolicyRef,instructionsSha256:p.instructionsSha256};
      const group=measureProspectiveNativeGroup({...p,stateRoot:f.options.stateRoot,toolchain,modelCatalogSha256:null,verifiedOnly:true},route);
      const q=comparePreparedImage({prospectiveNativeGroup:p=>p},outputs,{descriptor},settings,provider,config,true);
      const portable=(params={},settingsChange={})=>measureProspectiveNativeGroup({...q,stateRoot:f.options.stateRoot,toolchain,modelCatalogSha256:null,verifiedOnly:true,...params},
        {...route,binarySha256:'d'.repeat(64),...settingsChange});
      const proof=portable();assert.equal(proof.routeRefs[1].component,'generate');assert.equal(proof.routeRefs[1].modelOrTool,settings.model);assert.equal(proof.routeRefs[0].modelOrTool,route.model);
      const moved=portable({},{channelNamespace:'different-private-route'});
      assert.equal(moved.contextPolicyVersion,proof.contextPolicyVersion);assert.equal(moved.toolPolicyVersion,proof.toolPolicyVersion);assert.notDeepEqual(moved.routeRefs,proof.routeRefs);
      assert.notEqual(portable({},{effort:'high'}).contextPolicyVersion,proof.contextPolicyVersion);
      assert.notEqual(portable({profileTools:[...q.profileTools,{name:'changed-tool'}]}).toolPolicyVersion,proof.toolPolicyVersion);
      assert.deepEqual(Object.keys(proof).sort(),['capturePolicyVersion','contextPolicyId','contextPolicyVersion','executionStrategyVersion','routeRefs','toolPolicyVersion']);
      assert.equal(proof.routeRefs.some(r=>'channel' in r || 'tier' in r || 'priceVersion' in r),false);
      assert.equal(portable({},{coveragePolicyVersion:'NATIVE_EXECUTION_UNVERIFIED_V1'}),null);
      for(const text of [f.options.stateRoot,provider.baseUrl,descriptor.packageRoot,'developerInstructions'])assert.ok(!JSON.stringify(proof).includes(text));
      const skills=mountPinnedSkill?[{...f.options.skills[0],skillKey:descriptor.skillKey}]:[];
      const actual=prepareNativeExecutionLayout({...f.options,skills,nativeExecution:{...f.options.nativeExecution,tools:[...nativeArtifactOutputTools(outputs),nativeImageToolDefinition('generate')]}});
      const fullRoute={...route,binarySha256:'d'.repeat(64)}
      // Cost metadata no longer supplies four precomputed dispatch claims. The real
      // execution comparison still binds each exact output/tool contract independently.
      for(const artifactsRequired of [false,true])for(const multiple of [false,true]){
        const out={...outputs,artifactsRequired,multiple};
        const measured=comparePreparedImage({prospectiveNativeGroup:p=>p},out,{descriptor},settings,provider,config);
        const observed=measureProspectiveNativeGroup({...measured,stateRoot:f.options.stateRoot,toolchain,modelCatalogSha256:null,verifiedOnly:true},fullRoute);
        const frozen=nativeDispatchGroup({...actual.binding,tools:[...nativeArtifactOutputTools(out),nativeImageToolDefinition('generate')]},fullRoute);
        assert.equal(observed.executionConfigSha256,frozen.executionConfigSha256);assert.equal(observed.toolConfigSha256,frozen.toolConfigSha256)
      }
      const {profileSha256,...observed}=group;assert.match(profileSha256,/^[a-f0-9]{64}$/);assert.deepEqual(observed,nativeDispatchGroup(actual.binding,route));
      assert.equal(comparePreparedImage(null,outputs,{descriptor},{...settings,priceVersion:null},provider,config),null);
      assert.throws(()=>comparePreparedImage(null,outputs,{descriptor},settings,provider,{}),/CONFIG_INVALID/);
    }
  }finally{f.cleanup()}
});

test('terminal capture seals under the joined writer fence while retaining Home; resumable suspension only stops',async()=>{
  for(const terminalCapture of [false,true]){
    const f=fixture(),{runtime}=stubRuntime(f);try{
      const adapter=await open(runtime,f),active=runtime.activeAdapters.get(f.binding.requestKey),home=active.engineState.directory,events=[]
      const abort=new AbortController();active.egress.lifecycle={signal:abort.signal};active.egress.dispose=async()=>abort.abort()
      adapter.shutdown=async()=>{adapter.childClosed=true};const verify=async (op,fence)=>{await fence();assert.equal(runtime.activeAdapters.get(f.binding.requestKey),active);events.push(op)}
      active.slot.meteredCapture={markStopped:fence=>verify('stop',fence),sealStopped:fence=>verify('seal',fence)}
      await runtime.suspendAdapter(f.binding.requestKey,{terminalCapture});assert.deepEqual(events,[terminalCapture?'seal':'stop']);assert.ok(existsSync(home));assert.ok(!runtime.activeAdapters.has(f.binding.requestKey))
    }finally{await runtime.dispose();f.cleanup()}
  }
})


test('cost semantics are independently reproducible from actual layout and exclude execution paths', () => {
  const f=fixture()
  try {
    const settings={model:'model',effort:'medium',engineVersion:'codex-cli-0.167.0',
      instructionsSha256:'a'.repeat(64),binarySha256:'b'.repeat(64),childRouteSha256:'c'.repeat(64),
      channelNamespace:'provider',toolPolicyRef:'native-policy',coveragePolicyVersion:'NATIVE_PINNED_IMAGE_V1'}
    const {skills,toolchain,stateRoot,nativeExecution}=f.options
    const verifiedToolchain=validateNativeExecutionToolchain(toolchain)
    const resources=[{kind:'NATIVE_PROVIDER_CALL',component:'generate',namespace:'child',modelOrTool:'asset',normalizationBasis:'openai-images-modalities-v1'}]
    const options={profileTools:nativeExecution.tools,costResources:resources}
    const prospective=measureProspectiveNativeGroup({skills,toolchain:verifiedToolchain,stateRoot,skillConfiguration:[],tools:nativeExecution.tools,
      networkAccess:false,modelCatalogSha256:null,verifiedOnly:true,...options},settings)
    assert.ok(prospective)
    const layout=prepareNativeExecutionLayout(f.options)
    const actual=nativeCostConfiguration(layout.binding,settings,options)
    assert.deepEqual(actual,prospective)
    assert.deepEqual(nativeCostConfiguration({...layout.binding,executionId:'another',input:{path:'/different'}},settings,options),actual)
    for(const key of ['binarySha256','instructionsSha256','effort']) {
      const changed=key==='effort'?'high':'d'.repeat(64)
      assert.notEqual(nativeCostConfiguration(layout.binding,{...settings,[key]:changed},options).contextPolicyVersion,actual.contextPolicyVersion)
    }
    assert.notEqual(nativeCostConfiguration({...layout.binding,skills:[{...layout.binding.skills[0],packageTreeDigest:'e'.repeat(64)}]},settings,options).toolPolicyVersion,actual.toolPolicyVersion)
    assert.notDeepEqual(nativeCostConfiguration(layout.binding,{...settings,model:'other'},options).routeRefs,actual.routeRefs)
    resources[0].modelOrTool='mutated'
    assert.equal(actual.routeRefs[1].modelOrTool,'asset')
    assert.equal(JSON.stringify(actual).includes(f.root),false)
    for(const drift of [{networkAccess:true},{networkOrigins:['https://extra.invalid']},{webSearch:'live'},
      {businessApi:true},{skillConfiguration:[{digest:'private'}]}])
      assert.equal(nativeCostConfiguration({...layout.binding,...drift},settings,options),null)
    assert.equal(nativeCostConfiguration(layout.binding,{...settings,coveragePolicyVersion:'unknown'},options),null)
    assert.equal(nativeCostConfiguration(layout.binding,settings,{profileTools:options.profileTools}),null)
  } finally {f.cleanup()}
})


test('local installed skill cost configuration shares actual package measurement without a provider child', () => {
  const f=fixture()
  try {
    const settings={model:'model',effort:'medium',engineVersion:'codex-cli-0.167.0',instructionsSha256:'a'.repeat(64),
      binarySha256:'b'.repeat(64),channelNamespace:'provider',toolPolicyRef:'NATIVE_SKILL_SCRIPT_V1',coveragePolicyVersion:'NATIVE_LOCAL_ARTIFACT_TEXT_V1'}
    const {skills,toolchain,stateRoot,nativeExecution}=f.options
    const options={profileTools:nativeExecution.tools,costResources:[]}
    const prospective=measureProspectiveNativeGroup({skills,toolchain:validateNativeExecutionToolchain(toolchain),stateRoot,
      skillConfiguration:[],tools:nativeExecution.tools,networkAccess:false,modelCatalogSha256:null,verifiedOnly:true,...options},settings)
    const layout=prepareNativeExecutionLayout(f.options),actual=nativeCostConfiguration(layout.binding,settings,options)
    assert.ok(actual);assert.deepEqual(actual,prospective);assert.equal(actual.routeRefs.length,1)
    assert.notEqual(nativeCostConfiguration({...layout.binding,skills:[]},settings,options).toolPolicyVersion,actual.toolPolicyVersion)
    for(const drift of [{networkAccess:true},{networkOrigins:['https://extra.invalid']},{webSearch:'live'},
      {businessApi:true},{skillConfiguration:[{digest:'private'}]}])
      assert.equal(nativeCostConfiguration({...layout.binding,...drift},settings,options),null)
  } finally {f.cleanup()}
})


test('installed instruction adapter measures local selection and never downgrades a pinned provider', async () => {
  const {comparePreparedInstructionConfiguration}=await import('../native-execution.mjs')
  const entry={descriptor:{skillKey:'local-report',packageRoot:'/installed/report',packageTreeDigest:'a'.repeat(64),packageSha256:'b'.repeat(64)}}
  const runtime={prospectiveNativeGroup:options=>options}, outputs={dataSchema:null}
  const local=comparePreparedInstructionConfiguration(runtime,outputs,entry,[],null,null,null,true)
  assert.equal(local.localArtifactOnly,true)
  assert.equal(local.networkAccess,false)
  assert.equal(local.skills[0].skillKey,'local-report')
  assert.deepEqual(local.costResources,[])
  const pinned={descriptor:{...entry.descriptor,skillKey:'image-generate'}}
  const settings={generatePackageSha256:entry.descriptor.packageSha256,model:'image',channel:'standard',tier:'base',priceVersion:'v1',mountPinnedSkill:true}
  assert.equal(comparePreparedInstructionConfiguration(runtime,outputs,pinned,[],settings,null,null,true),null,
    'a pinned paid adapter cannot be declared as local merely because outputs do not match')
  assert.equal(comparePreparedInstructionConfiguration(runtime,{mimeTypes:['image/png'],dataSchema:null},pinned,[{configuration:{},networkOrigins:[]}],settings,null,null,true),null,
    'private mounted configuration cannot disappear from the provider measurement')
  assert.equal(comparePreparedInstructionConfiguration(runtime,outputs,null,[],null,null,null),null)
})


test('installed cost publication has no fabricated output contract and matches actual local preparation', async () => {
  const {measureInstalledInstructionConfiguration, comparePreparedInstructionConfiguration}=await import('../native-execution.mjs')
  const {nativeArtifactOutputTools}=await import('../native-artifact-session.mjs')
  const entry={descriptor:{skillKey:'summary-report',packageRoot:'/installed/report',packageTreeDigest:'a'.repeat(64),packageSha256:'b'.repeat(64)}}
  const runtime={prospectiveNativeGroup:options=>options}
  const registered=measureInstalledInstructionConfiguration(runtime,entry,[],null,null,null)
  assert.equal(registered.localArtifactOnly,true)
  assert.deepEqual(registered.tools,nativeArtifactOutputTools({dataSchema:null}))
  assert.deepEqual(registered.costResources,[])
  for (const mimeTypes of [[],['text/plain'],['application/pdf'],['audio/wav']]) {
    const prepared=comparePreparedInstructionConfiguration(runtime,{mimeTypes,dataSchema:null},entry,[],null,null,null,true)
    assert.deepEqual(registered,prepared)
  }
  assert.equal(measureInstalledInstructionConfiguration(runtime,entry,null,null,null,null),null)
  assert.equal(measureInstalledInstructionConfiguration(runtime,null,[],null,null,null),null)
})

test('installed paid adapter publication shares actual configuration without asserting a user output', async () => {
  const {measureInstalledInstructionConfiguration,comparePreparedInstructionConfiguration}=await import('../native-execution.mjs')
  const f=fixture();try {
    const provider={id:'gateway',wireApi:'responses',baseUrl:'https://example.invalid/v1'}
    const config={config:{cli_auth_credentials_store:'file',model_provider:'gateway',model_providers:{gateway:{base_url:provider.baseUrl,wire_api:'responses',requires_openai_auth:true}}}}
    for (const mountPinnedSkill of [true,false]) for (const operation of ['generate','edit']) {
      const descriptor={...f.options.skills[0],skillKey:`image-${operation}`,skillInstallationId:'installed',packageSha256:'a'.repeat(64)}
      const settings={[`${operation}PackageSha256`]:descriptor.packageSha256,model:'image',channel:'standard',tier:'base',priceVersion:'v1',mountPinnedSkill}
      const runtime={prospectiveNativeGroup:options=>options}
      const published=measureInstalledInstructionConfiguration(runtime,{descriptor},[],settings,provider,config)
      assert.equal(published.costResources[0].component,operation)
      const prepared=comparePreparedInstructionConfiguration(runtime,{mimeTypes:['image/png'],dataSchema:null},{descriptor},[],settings,provider,config,true)
      assert.deepEqual(published,prepared)
      assert.equal(comparePreparedInstructionConfiguration(runtime,{mimeTypes:['text/plain'],dataSchema:null},{descriptor},[],settings,provider,config,true),null)
      assert.equal(measureInstalledInstructionConfiguration(runtime,{descriptor},[{networkOrigins:[]}],settings,provider,config),null)
    }
  } finally {f.cleanup()}
})


test('complete explicit scope measures one joint local execution, not a union of singleton measurements', async()=>{
  const {measureInstalledScopeConfiguration,compareProspectiveTaskConfiguration}=await import('../native-execution.mjs')
  const entries=['summary','report'].map((skillKey,i)=>({descriptor:{skillKey,packageRoot:`/installed/${skillKey}`,
    packageTreeDigest:String(i+1).repeat(64),packageSha256:String(i+3).repeat(64)}}))
  let calls=0;const runtime={prospectiveNativeGroup:options=>{calls++;return options}}
  const actual=measureInstalledScopeConfiguration(runtime,entries,[],null,null,null)
  assert.equal(calls,1);assert.equal(actual.skills.length,2);assert.equal(actual.localArtifactOnly,true)
  assert.deepEqual(actual,compareProspectiveTaskConfiguration(runtime,{scopeKind:'TASK',outputs:{dataSchema:null},entries,
    skillConfiguration:[],toolPolicyRef:'NATIVE_SKILL_SCRIPT_V1',privateTools:null},true,true))
  const settings={generatePackageSha256:entries[0].descriptor.packageSha256,model:'image',mountPinnedSkill:true}
  const paid=[{descriptor:{...entries[0].descriptor,skillKey:'image-generate'}},entries[1]]
  const before=calls;assert.equal(measureInstalledScopeConfiguration(runtime,paid,[],settings,null,null),null);assert.equal(calls,before)
  assert.equal(measureInstalledScopeConfiguration(runtime,[entries[0]],[],null,null,null),null)
})


test('omitted effort is a pinned engine-default policy shared by discovery and actual launch', () => {
  const f=fixture()
  try {
    const settings={model:'model',engineVersion:'codex-cli-0.167.0',instructionsSha256:'a'.repeat(64),
      binarySha256:'b'.repeat(64),channelNamespace:'provider',toolPolicyRef:'NATIVE_SKILL_SCRIPT_V1',coveragePolicyVersion:'NATIVE_LOCAL_ARTIFACT_TEXT_V1'}
    const {skills,toolchain,stateRoot,nativeExecution}=f.options
    const options={profileTools:nativeExecution.tools,costResources:[]}
    const input={skills,toolchain:validateNativeExecutionToolchain(toolchain),stateRoot,skillConfiguration:[],
      tools:nativeExecution.tools,networkAccess:false,modelCatalogSha256:null,verifiedOnly:true,...options}
    const layout=prepareNativeExecutionLayout(f.options)
    const expected=measureProspectiveNativeGroup(input,settings)
    assert.ok(expected)
    for(const effort of [undefined,null,'']) {
      assert.deepEqual(nativeCostConfiguration(layout.binding,{...settings,effort},options),expected)
      assert.deepEqual(measureProspectiveNativeGroup(input,{...settings,effort}),expected)
    }
    for(const effort of ['low','medium','high'])
      assert.notEqual(nativeCostConfiguration(layout.binding,{...settings,effort},options).contextPolicyVersion,expected.contextPolicyVersion)
    for(const effort of [false,0,{},' '])
      assert.equal(nativeCostConfiguration(layout.binding,{...settings,effort},options),null)
    assert.notEqual(nativeCostConfiguration(layout.binding,{...settings,binarySha256:'c'.repeat(64)},options).contextPolicyVersion,expected.contextPolicyVersion)
    assert.notEqual(nativeCostConfiguration({...layout.binding,modelCatalogSha256:'d'.repeat(64)},settings,options).contextPolicyVersion,expected.contextPolicyVersion)
    // Default policy never removes uncovered private/network costs.
    assert.equal(nativeCostConfiguration({...layout.binding,networkAccess:true},settings,options),null)
    assert.equal(nativeCostConfiguration(layout.binding,{...settings,model:''},options),null)
  } finally {f.cleanup()}
})
