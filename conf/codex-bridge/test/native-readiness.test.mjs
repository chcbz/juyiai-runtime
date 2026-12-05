import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createNativeExecutionRuntime, ensureNativeExecutionProfile, createTextDiscussionRuntime, ensureTextDiscussionProfile, normalizeProfile, publishMeasuredRuntimeCapabilities } from '../agent-client.mjs'
import { NativeExecutionProfileRuntime, nativeExecutionProfile } from '../native-execution-runtime.mjs'
import { TypedInspectionProfileRuntime } from '../typed-inspection-profile.mjs'
import { IsolatedEngineProfileRuntime } from '../isolated-engine-profile.mjs'

const provider = { typedInspectionProviderId: 'operator-provider', typedInspectionProviderBaseUrl: 'https://example.invalid/v1', typedInspectionProviderNetwork: 'restricted-proxy', typedInspectionNetworkConnectTimeoutMs: 3000 }
const profile = { ...provider, profileId: 'native-only', workspaceFileApiOrigin: 'https://api.invalid', workspaceFileRootDir: '/private/subject-a/files' }
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

test('native-only profile needs no input carriers/materializer and derived roots stay subject-private', () => {
  class Capture { constructor(options) { Object.assign(this, options) } }
  const a = createNativeExecutionRuntime(profile, { scopeDirectory: 'a', Runtime: Capture })
  assert.equal(a.profile.inputCarriers, undefined)
  assert.equal(a.materializerRoot, '/private/subject-a/files/.native-runtime/a/probes')
  assert.equal(a.stateRoot, '/private/subject-a/files/.native-runtime/a/state')
  const b = createNativeExecutionRuntime({ ...profile, workspaceFileRootDir: '/private/subject-b/files' }, { scopeDirectory: 'b', Runtime: Capture })
  assert.notEqual(a.stateRoot, b.stateRoot)
  assert.equal(createNativeExecutionRuntime({ ...profile, workspaceFileApiOrigin: '' }, { scopeDirectory: 'a', Runtime: Capture }), null)
  const legacy = createNativeExecutionRuntime({ ...profile, typedInspectionRootDir: '/private/inputs', typedInspectionStateRoot: '/private/states' }, { scopeDirectory: 'a', Runtime: Capture })
  assert.equal(legacy.stateRoot, resolve('/private/states', 'a')) // preserve existing recovery binding
  assert.equal(legacy.materializerRoot, '/private/inputs/a')
})

test('owners share isolation code, not measurement or execution responsibilities', () => {
  assert.equal(Object.getPrototypeOf(NativeExecutionProfileRuntime.prototype), IsolatedEngineProfileRuntime.prototype)
  assert.equal(Object.getPrototypeOf(TypedInspectionProfileRuntime.prototype), IsolatedEngineProfileRuntime.prototype)
  assert.equal(TypedInspectionProfileRuntime.prototype.openNativeExecutionAdapter, undefined)
  assert.equal(TypedInspectionProfileRuntime.prototype.nativeExecutionDeclaration, undefined)
  assert.equal(NativeExecutionProfileRuntime.prototype.measure, undefined)
  assert.equal(NativeExecutionProfileRuntime.prototype.openAdapter, undefined)
})

test('explicit native provider is normalized without mixing partial overrides with legacy config', () => {
  const legacy = nativeExecutionProfile(profile)
  assert.equal(legacy.typedInspectionProviderId, provider.typedInspectionProviderId)
  assert.deepEqual(legacy.typedInspectionSupportedInputs, [])
  const explicit = normalizeProfile({ ...profile, nativeExecutionProviderId: ' native ', nativeExecutionProviderBaseUrl: 'https://native.invalid/v1', nativeExecutionNetworkConnectTimeoutMs: 2000 }, {}, 0, { isolated: true })
  const native = nativeExecutionProfile(explicit)
  assert.equal(native.typedInspectionProviderId, 'native')
  assert.equal(native.typedInspectionProviderBaseUrl, 'https://native.invalid/v1')
  assert.equal(native.typedInspectionNetworkConnectTimeoutMs, 2000)
  assert.equal(nativeExecutionProfile({ ...profile, nativeExecutionProviderId: 'partial' }).typedInspectionProviderBaseUrl, undefined)
})

test('absent/failed materials do not suppress native measurement; startup single-flights the same owner', async () => {
  const wait = gate(); let initialized = 0, measured = 0, published = 0
  const runtime = { async measureNativeExecution() { measured++; await wait.promise; return { executionProtocolVersion: 6 } } }
  const state = { profile, typedInspectionProfileRuntime: null, typedInspectionProfileFailure: new Error('materials failed'), nativeExecutionProfileRuntime: runtime }
  const options = { initializeToolchain: async owner => { assert.equal(owner, runtime); initialized++ }, publish: (_, current) => { assert.equal(current.nativeExecutionProfileRuntime, runtime); published++ } }
  const first = ensureNativeExecutionProfile(state, options)
  assert.equal(ensureNativeExecutionProfile(state, options), first)
  wait.resolve()
  assert.deepEqual(await first, { executionProtocolVersion: 6 })
  assert.equal(initialized, 1); assert.equal(measured, 1); assert.equal(published, 1)
})

test('missing provider never starts probes or fabricates readiness; native failure leaves inspection untouched', async () => {
  let initialized = 0; const inspection = { declaration: () => ({ supportedInputs: ['text'] }) }
  const state = { profile: { ...profile, nativeExecutionProviderId: 'incomplete' }, typedInspectionProfileRuntime: inspection, nativeExecutionProfileRuntime: { measureNativeExecution() { assert.fail('no authorized provider') } } }
  assert.equal(await ensureNativeExecutionProfile(state, { initializeToolchain: async () => { initialized++ }, publish() {} }), null)
  assert.equal(initialized, 0)
  assert.equal(state.nativeExecutionProfileFailure.code, 'NATIVE_EXECUTION_PROVIDER_CONFIG_REQUIRED')
  assert.deepEqual(inspection.declaration(), { supportedInputs: ['text'] })
})

test('shutdown fences pending initialization and suppresses late capability refresh', async () => {
  const wait = gate(); let measured = 0, published = 0
  const state = { profile, nativeExecutionProfileRuntime: { measureNativeExecution() { measured++; return {} } } }
  const pending = ensureNativeExecutionProfile(state, { initializeToolchain: () => wait.promise, publish() { published++ } })
  await Promise.resolve(); state.profileClosing = true; wait.resolve()
  assert.equal(await pending, null)
  assert.equal(measured, 0); assert.equal(published, 0)
  assert.equal(await ensureNativeExecutionProfile(state), null)
  assert.equal(publishMeasuredRuntimeCapabilities({ runtimeIdentity: {} }, { ...state, runtimeTransport: { refreshCapabilities() { assert.fail('closed owner') } } }), false)
})

test('disposed native owner withdraws cached declaration and settles in-flight measurement', async () => {
  const wait = gate(); const runtime = Object.create(NativeExecutionProfileRuntime.prototype)
  Object.assign(runtime, { _measureNativeExecution: () => wait.promise, activeAdapters: new Map() })
  const pending = runtime.measureNativeExecution()
  const closed = runtime.dispose()
  wait.resolve({ executionProtocolVersion: 6 })
  await closed
  assert.equal(await pending, null)
  assert.equal(runtime.nativeExecutionDeclaration(), null)
  assert.equal(await runtime.measureNativeExecution(), null)
})


test('new installation modern CHAT defaults include formal deliberation and isolated file delivery, not invented readiness', async () => {
  const { runtimeInstallationProfile, buildAgentRegistrationPayload } = await import('../agent-client.mjs')
  const modern = { chatEngine: 'app-server', }
  const a = runtimeInstallationProfile({ stateRoot: '/private/a/state', profile: { ...modern, agentId: 'a' } }, 'https://api.example.test')
  const b = runtimeInstallationProfile({ stateRoot: '/private/b/state', profile: { ...modern, agentId: 'b' } }, 'https://api.example.test')
  assert.equal(Object.hasOwn(a, 'typedDeliberationEnabled'), false)
  assert.equal(a.workspaceFileApiOrigin, 'https://api.example.test')
  assert.equal(a.workspaceFileRootDir, '/private/a/state/workspace-files')
  assert.notEqual(a.workspaceFileRootDir, b.workspaceFileRootDir)
  assert.equal(a.nativeExecutionProviderId, undefined)
  assert.equal(a.apiKey, undefined)
  const declaration = buildAgentRegistrationPayload(normalizeProfile(a, {}, 0, { isolated: true })).typedDeliberation
  assert.equal(declaration.state, 'UNAVAILABLE')
  assert.equal(declaration.nativeExecution, undefined)
  assert.equal(Object.hasOwn(runtimeInstallationProfile({ stateRoot: '/private/a/state', profile: { ...modern, typedDeliberationEnabled: false } }, 'https://api.example.test'), 'typedDeliberationEnabled'), false)
  assert.equal(runtimeInstallationProfile({ stateRoot: '/private/a/state', profile: {} }, 'https://api.example.test').typedDeliberationEnabled, undefined)
})


test('retired modern CHAT switches are absent from normalized profiles and cannot disable foundational capabilities', async () => {
  const { runtimeInstallationProfile, normalizeProfile, buildAgentRegistrationPayload } = await import('../agent-client.mjs')
  const keys = ['typedDeliberationEnabled', 'fastChatEnabled', 'appServerEnabled', 'trueDeltaEnabled']
  for (const value of [undefined, false, true, 'false']) {
    const legacy = Object.fromEntries(keys.map(key => [key, value]))
    const installed = runtimeInstallationProfile({ stateRoot: '/private/new/state', profile: { agentId: 'new', chatEngine: 'app-server', ...legacy } }, 'https://api.example.test')
    const normalized = normalizeProfile(installed, legacy, 0, { isolated: true })
    for (const key of keys) {
      assert.equal(Object.hasOwn(installed, key), false, `installed still contains ${key}`)
      assert.equal(Object.hasOwn(normalized, key), false, `normalized still contains ${key}`)
    }
    const measured = { readback: { initialize: {}, schema: { measured: true } } }
    assert.equal(buildAgentRegistrationPayload(normalized, null, true, measured).typedDeliberation.state, 'READY')
    assert.equal(buildAgentRegistrationPayload(normalized).typedDeliberation.state, 'UNAVAILABLE')
    assert.equal(normalized.workspaceFileRootDir, '/private/new/state/workspace-files')
  }
})


test('text discussion owner is independent of material tools and native HOME, using the original subject provider', () => {
  class Capture { constructor(options) { Object.assign(this, options) } }
  const p = { ...profile, chatEngine: 'app-server', typedInspectionSupportedInputs: [{ carrier: 'LOCAL_FILE' }],
    inputCarriers: { enabled: true }, typedInspectionRootDir: '/private/materials', typedInspectionStateRoot: '/private/material-state' }
  const text = createTextDiscussionRuntime(p, { scopeDirectory: 'a', Runtime: Capture })
  const native = createNativeExecutionRuntime(p, { scopeDirectory: 'a', Runtime: Capture })
  assert.equal(text.stateRoot, '/private/subject-a/files/.discussion-runtime/a/state')
  assert.notEqual(text.stateRoot, native.stateRoot)
  assert.equal(text.profile.typedInspectionProviderId, p.typedInspectionProviderId)
  assert.deepEqual(text.profile.typedInspectionSupportedInputs, [])
  assert.deepEqual(p.typedInspectionSupportedInputs, [{ carrier: 'LOCAL_FILE' }])
  assert.ok(createTextDiscussionRuntime({ ...p, inputCarriers: null }, { scopeDirectory: 'b', Runtime: Capture }))
  assert.equal(createTextDiscussionRuntime({ ...p, nativeExecutionProviderId: 'partial' }, { scopeDirectory: 'b', Runtime: Capture }), null)
  assert.equal(createTextDiscussionRuntime({ ...p, chatEngine: 'legacy-codex' }, { scopeDirectory: 'a', Runtime: Capture }), null)
})

test('independent text measurement single-flights and publishes the original owner despite failed materials', async () => {
  const wait = gate(); let measured = 0, published = 0
  const configuration = { capturePolicyVersion: 'TASK_DISCUSSION_TEXT_V1' }
  const runtime = { async measure() { measured++; await wait.promise }, discussionCostConfiguration: () => configuration }
  const state = { profile, typedInspectionProfileFailure: new Error('materials unavailable'), textDiscussionProfileRuntime: runtime }
  const hooks = { publish: (_, value) => { assert.equal(value.textDiscussionProfileRuntime, runtime); published++ } }
  const first = ensureTextDiscussionProfile(state, hooks)
  assert.equal(ensureTextDiscussionProfile(state, hooks), first)
  wait.resolve(); assert.equal(await first, configuration)
  assert.equal(measured, 1); assert.equal(published, 1)
})

test('text measurement failure and shutdown do not advertise readiness or disable materials', async () => {
  const materials = { declaration: () => ({ supportedInputs: ['file'] }) }
  const state = { profile, typedInspectionProfileRuntime: materials, textDiscussionProfileRuntime: {
    async measure() { throw Object.assign(new Error('probe failed'), { code: 'TEXT_PROBE_FAILED' }) }
  } }
  assert.equal(await ensureTextDiscussionProfile(state, { publish() {} }), null)
  assert.equal(state.textDiscussionProfileFailure.code, 'TEXT_PROBE_FAILED')
  assert.deepEqual(materials.declaration(), { supportedInputs: ['file'] })
  const wait = gate(); let published = 0
  const closing = { profile, textDiscussionProfileRuntime: { measure: () => wait.promise, discussionCostConfiguration() { assert.fail('closed owner') } } }
  const pending = ensureTextDiscussionProfile(closing, { publish() { published++ } })
  await Promise.resolve(); closing.profileClosing = true; wait.resolve()
  assert.equal(await pending, null); assert.equal(published, 0)
  assert.equal(await ensureTextDiscussionProfile(closing), null)
})

test('installed subject missing a deployment receipt never runs a synthetic order or claims its capabilities',async()=>{
  const runtimeIdentity={manifestSha256:'sha256:'+'1'.repeat(64)}
  const p={...profile,runtimeIdentity,runtimeSubjectKey:'e'.repeat(64)}
  let probes=0;const r={profile:p,measureNativeExecution(){probes++},measure(){probes++}}
  const state={profile:p,nativeExecutionProfileRuntime:r,textDiscussionProfileRuntime:r}
  assert.equal(await ensureNativeExecutionProfile(state,{initializeToolchain:async()=>{},publish(){}}),null)
  assert.equal(await ensureTextDiscussionProfile(state,{publish(){}}),null)
  assert.equal(probes,0);assert.equal(r.nativeExecutionReadback,undefined)
})
