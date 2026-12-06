import { openBusinessSocket, BUSINESS_API_SOCKET } from './execution-business-api.mjs'
import { isCurrentAppServerMeasurement, LOCAL_COMMAND_PROBE } from './app-server-adapter.mjs'
import { startMeteredRoot, resumeStoppedMeteredRoot } from './metered-request-capture.mjs'
import { meteredProviderNamespace } from './metered-cost-route.mjs'
import { skillDigest, skillId, NATIVE_SKILL_SCRIPT_POLICY } from './skill-executor.mjs'
import { BROWSER_PROBE } from './native-browser-toolchain.mjs'
import { DOCUMENT_MIMES, DOCUMENT_PROBE, PDF_PROBE } from './native-document-toolchain.mjs'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createServer } from 'node:net'
import { skillPackageTreeDigest } from './skill-manifest.mjs'

import { canonicalSha256 } from './chat-runtime.mjs'

import { NATIVE_NEUTRAL_MOUNT_TARGETS, NATIVE_PERMISSION_PROFILE, measureProspectiveNativeGroup, nativeCostConfiguration, nativeDispatchGroup, prepareNativeExecutionLayout, validateNativeExecutionToolchain, verifyNativeExecutionConfig, verifyNativeExecutionSkillCatalog } from './native-execution-profile.mjs'

import { IsolatedEngineProfileRuntime, nonblank, fail, sha256, ensurePrivateDirectory, preparePrivateSiblings, engineStateBinding, stateMarker, emptyMcpCatalog } from './isolated-engine-profile.mjs'

/** Independent native execution owner. Legacy provider field names are accepted
 * as operator-config compatibility, never as a dependency on carrier readiness. */
export const nativeExecutionProfile = profile => {
  const explicit = Boolean(profile.nativeExecutionProviderId || profile.nativeExecutionProviderBaseUrl
    || profile.nativeExecutionProviderWireApi || profile.nativeExecutionNetworkConnectTimeoutMs)
  return { ...profile, typedInspectionSupportedInputs: [],
    typedInspectionProviderId: explicit ? profile.nativeExecutionProviderId : profile.typedInspectionProviderId,
    typedInspectionProviderBaseUrl: explicit ? profile.nativeExecutionProviderBaseUrl : profile.typedInspectionProviderBaseUrl,
    typedInspectionProviderWireApi: explicit ? profile.nativeExecutionProviderWireApi : profile.typedInspectionProviderWireApi,
    typedInspectionProviderNetwork: explicit ? 'restricted-proxy' : profile.typedInspectionProviderNetwork,
    typedInspectionNetworkConnectTimeoutMs: explicit ? profile.nativeExecutionNetworkConnectTimeoutMs : profile.typedInspectionNetworkConnectTimeoutMs
  }
}

export { nativeDispatchGroup } from './native-execution-profile.mjs'

const nativeMeteringRoute = (profile, schema, localArtifactOnly, childRouteSha256) => {
  const channelNamespace = meteredProviderNamespace(profile.typedInspectionProviderId, profile.typedInspectionProviderBaseUrl)
  const engineVersion = /^\d+\.\d+\.\d+$/.test(schema.cliVersion) ? `codex-cli-${schema.cliVersion}` : 'unknown'
  // Local tool dispatch is known here; actual uploaded shapes and response usage are checked per request.
  const coveragePolicyVersion = localArtifactOnly === true
    && new URL(profile.typedInspectionProviderBaseUrl).protocol === 'https:' ? 'NATIVE_LOCAL_ARTIFACT_TEXT_V1' : typeof childRouteSha256 === 'string' && new URL(profile.typedInspectionProviderBaseUrl).protocol === 'https:' ? 'NATIVE_PINNED_IMAGE_V1' : 'NATIVE_EXECUTION_UNVERIFIED_V1'
  return { channelNamespace, engineVersion, coveragePolicyVersion }
}

export class NativeExecutionProfileRuntime extends IsolatedEngineProfileRuntime {
  constructor(options = {}) {
    super({ ...options, profile: nativeExecutionProfile(options.profile || {}) })
  }
  // Only internal dispatch preparation supplies the selected tools/skills and instruction commitment.
  // The executable, model, effort, route, toolchain and loaded model catalogue are profile-owned.
  prospectiveNativeGroup({skills,skillConfiguration,tools,networkAccess,toolPolicyRef,instructionsSha256,localArtifactOnly,preparedLocalBudget=false,profileTools,childRouteSha256,costResources,imageParentEffort}) {
    const profile = this.profile, schema = this.nativeBinaryMeasurement
    if (!this.nativeExecutionDeclaration() || !this.nativeToolchain || profile.typedInspectionProviderNetwork !== 'restricted-proxy'
        || !profile.typedInspectionProviderId || !profile.typedInspectionProviderBaseUrl || !isCurrentAppServerMeasurement(profile,schema)) return null
    const route=nativeMeteringRoute(profile,schema,localArtifactOnly,childRouteSha256)
    if (preparedLocalBudget && route.coveragePolicyVersion !== (childRouteSha256 === undefined ? 'NATIVE_LOCAL_ARTIFACT_TEXT_V1' : 'NATIVE_PINNED_IMAGE_V1')) return null
    return measureProspectiveNativeGroup({verifiedOnly:preparedLocalBudget,profileTools,costResources,skills,skillConfiguration,tools,networkAccess,stateRoot:this.stateRoot,
      toolchain:this.nativeToolchain,modelCatalogSha256:this.nativeModelCatalog?.sha256 ?? null}, {
      ...route, childRouteSha256, binarySha256:schema.binarySha256, model:profile.chatModel || profile.codexModel,
      effort:profile.chatReasoningEffort || (childRouteSha256 ? imageParentEffort : undefined), toolPolicyRef, instructionsSha256 })
  }
  openNativeExecutionAdapter(inputDirectory, requestKey, requestBinding, { scratchDirectory, draftsDirectory, skills = [], skillConfiguration = [], nativeExecution, meteredCapture = null, meteredAdmission = null, requireExistingState = false } = {}) {
    if (nativeExecution) nativeExecution = Object.freeze({ ...nativeExecution, tools: structuredClone(nativeExecution.tools), ...(this.nativeModelCatalog ? { modelCatalogSha256: this.nativeModelCatalog.sha256 } : {}) })
    if (this.disposed) return Promise.reject(Object.assign(new Error('TYPED_INSPECTION_PROFILE_DISPOSED'), { code: 'TYPED_INSPECTION_PROFILE_DISPOSED' }))
    const binding = engineStateBinding(requestBinding)
    if (!nonblank(requestKey) || binding.requestKey !== requestKey) fail('NATIVE_EXECUTION_BINDING_INVALID')
    if (meteredCapture && (meteredCapture.executionId !== binding.authorizationId || meteredCapture.executionId !== nativeExecution.executionId || !/^[0-9a-f]{64}$/.test(meteredCapture.captureId))) fail('METERED_CAPTURE_BINDING_INVALID')
    if (meteredAdmission && (meteredCapture || meteredAdmission.store.command.executionId !== binding.authorizationId || nativeExecution.executionId !== binding.authorizationId || meteredAdmission.store.command.snapshotDigest !== binding.manifestDigest.slice(7))) fail('METERED_CAPTURE_BINDING_INVALID')
    const layout = prepareNativeExecutionLayout({ inputDirectory, scratchDirectory, draftsDirectory, skills, skillConfiguration, nativeExecution,
      toolchain: this.nativeToolchain, stateRoot: this.stateRoot, sourceHome: this.profile.codexHome })
    const bindingDigest = canonicalSha256(binding)
    const matches = active => (active.slot || active).meteredAdmission === meteredAdmission && (active.slot || active).meteredCapture === meteredCapture && active.nativeLayout?.digest === layout.digest && active.engineState.bindingDigest === bindingDigest
      && active.nativeExecution.checkActive === nativeExecution.checkActive && active.nativeExecution.callTool === nativeExecution.callTool
    if (this.closingAdapters?.has(requestKey)) fail('NATIVE_EXECUTION_ADAPTER_CLOSING')
    if (this.pendingInspectionKeys?.has(requestKey)) fail('NATIVE_EXECUTION_ADAPTER_BINDING_CONFLICT')
    const pending = this.pendingNativeAdapters.get(requestKey)
    if (pending) { if (matches(pending)) return pending.promise; fail('NATIVE_EXECUTION_ADAPTER_BINDING_CONFLICT') }
    const active = this.activeAdapters.get(requestKey)
    if (active) {
      if (!active.adapter.closed && matches(active)) return Promise.resolve(active.adapter)
      fail('NATIVE_EXECUTION_ADAPTER_BINDING_CONFLICT')
    }
    const slot = { meteredAdmission, meteredCapture, nativeLayout: layout, engineState: { bindingDigest }, nativeExecution, cancelled: false }
    this.pendingNativeAdapters.set(requestKey, slot)
    slot.promise = this._openNativeExecutionAdapter(binding, layout, nativeExecution, requireExistingState, slot)
      .finally(() => { if (this.pendingNativeAdapters.get(requestKey) === slot) this.pendingNativeAdapters.delete(requestKey) })
    return slot.promise
  }
  async _openNativeExecutionAdapter(binding, layout, nativeExecution, requireExistingState, slot) {
    let engineState, adapter, egress
    const timings = []; let stage = 'binary-measure', stageStarted = performance.now(), ready = false
    const phase = next => { timings.push({ phase: stage, durationMs: performance.now() - stageStarted }); stage = next; stageStarted = performance.now() }
    const checkActive = () => { if (this.disposed || slot.cancelled) fail('NATIVE_EXECUTION_START_CANCELLED'); nativeExecution.checkActive() }
    try {
      checkActive()
      if (this.profile.typedInspectionProviderNetwork !== 'restricted-proxy') fail('TYPED_INSPECTION_PROVIDER_NETWORK_NOT_CONFIGURED')
      // Reuse only this profile's locally proven, still-current binary. Spawn
      // independently guards the identity again immediately before launch.
      const previous = this.nativeBinaryMeasurement
      const schema = isCurrentAppServerMeasurement(this.profile, previous) ? previous : await this.measureBinary(this.profile)
      checkActive()
      const egressOptions = { providerBaseUrl: this.profile.typedInspectionProviderBaseUrl, networkConnectTimeoutMs: this.profile.typedInspectionNetworkConnectTimeoutMs, additionalOrigins: layout.binding.networkOrigins }
      if (slot.meteredAdmission) {
        const { store, model, effort } = slot.meteredAdmission
        let mode=null
        if(requireExistingState){
          const thread=store.read('native-thread'),attempt=store.read('native-start-attempt')
          if(!skillId(thread?.threadId)||!skillId(store.command.messageId)||
              (!attempt&&(store.read('native-turn')||store.read('native-terminal')))||
              (attempt&&(attempt.threadId!==thread.threadId||attempt.clientUserMessageId!==store.command.messageId)))fail('SKILL_RESULT_UNKNOWN')
          mode=attempt?'RECONCILE_ONLY':'BEFORE_FIRST_TURN'
        }
        const { channelNamespace, engineVersion, coveragePolicyVersion } = nativeMeteringRoute(this.profile, schema, slot.meteredAdmission.localArtifactOnly &&
          !layout.binding.networkAccess && !layout.binding.networkOrigins.length && !layout.binding.webSearch &&
          !layout.binding.skillConfiguration.length && typeof nativeExecution.localArtifactCall === 'function',slot.meteredAdmission.childRouteSha256)
        slot.costConfiguration = nativeCostConfiguration(layout.binding, {
          binarySha256:schema.binarySha256, engineVersion, channelNamespace, model, effort,
          childRouteSha256:slot.meteredAdmission.childRouteSha256,
          instructionsSha256:slot.meteredAdmission.instructionsSha256,
          toolPolicyRef:store.command.toolPolicyRef, coveragePolicyVersion
        }, slot.meteredAdmission)
        try {
          const options = { executionId:binding.authorizationId, runId:store.command.runId,
            costConfiguration:slot.costConfiguration,
            executionConfigSha256:skillDigest([layout.digest,store.commandDigest,engineVersion,channelNamespace,model,effort]),
            dispatchGroup:nativeDispatchGroup(layout.binding,{binarySha256:schema.binarySha256,engineVersion,channelNamespace,model,effort,
              childRouteSha256:slot.meteredAdmission.childRouteSha256, instructionsSha256:slot.meteredAdmission.instructionsSha256,toolPolicyRef:store.command.toolPolicyRef,coveragePolicyVersion}),
            ...(coveragePolicyVersion==='NATIVE_PINNED_IMAGE_V1' && store.command.toolPolicyRef===NATIVE_SKILL_SCRIPT_POLICY &&
              !layout.binding.networkAccess && !layout.binding.networkOrigins.length && !layout.binding.webSearch &&
              !layout.binding.skillConfiguration.length && layout.binding.skills.length<=1 && typeof nativeExecution.localArtifactCall==='function'
              ? {imageRoute:{model,childRouteSha256:slot.meteredAdmission.childRouteSha256}} : {}),
            engineVersion,coveragePolicyVersion,rootSourceId:'source_model',channelNamespace,adapterVersion:'RESPONSES_TEXT_TOKENS_V1',checkActive,deferUntilThread:mode==='BEFORE_FIRST_TURN' }
          slot.meteredCapture=mode===null?await startMeteredRoot(store,options):await resumeStoppedMeteredRoot(store,options,mode)
        } catch (error) { if (error.code === 'EEXIST') fail('SKILL_RESULT_UNKNOWN'); throw error }
      }
      if (slot.meteredCapture) {
        phase('metered-egress-start')
        egress = this._meteredEgress(egressOptions, slot.meteredCapture, nativeExecution.localArtifactCall,
          slot.costConfiguration?.capturePolicyVersion==='NATIVE_LOCAL_ARTIFACT_TEXT_V1'?nativeExecution.localCodeMode:undefined)
        await egress.start(); checkActive()
      }
      phase('request-state-and-skill-view')
      engineState = this._prepareRequestState(binding, { requireExistingState, nativeExecution: true, nativeBinding: slot.meteredCapture ? { ...layout.binding, captureId:slot.meteredCapture.captureId } : layout.binding, meteredEgress: egress })
      slot.engineState = engineState
      preparePrivateSiblings(engineState.directory, ['skill-config', 'neutral', 'skill-view'])
      const skillConfigurationDirectory = resolve(engineState.directory, 'skill-config')
      for (const item of layout.skillConfiguration) stateMarker(skillConfigurationDirectory, item.configuration, `${item.skillKey}.json`)
      const neutralDirectory = resolve(engineState.directory, 'neutral')
      const skillsDirectory = resolve(engineState.directory, 'skill-view')
      if (readdirSync(neutralDirectory).some(name => !NATIVE_NEUTRAL_MOUNT_TARGETS.includes(name)) || readdirSync(skillsDirectory).some(key => key !== '.system' && !layout.skills.some(skill => skill.skillKey === key))) fail('NATIVE_EXECUTION_DISCOVERY_ROOT_UNSAFE')
      preparePrivateSiblings(neutralDirectory, NATIVE_NEUTRAL_MOUNT_TARGETS)
      for (const name of NATIVE_NEUTRAL_MOUNT_TARGETS) {
        const target = resolve(neutralDirectory, name)
        if (readdirSync(target).length) fail('NATIVE_EXECUTION_DISCOVERY_ROOT_UNSAFE')
      }
      const systemMask = ensurePrivateDirectory(resolve(skillsDirectory, '.system'))
      if (readdirSync(systemMask).length) fail('NATIVE_EXECUTION_DISCOVERY_ROOT_UNSAFE')
      for (const skill of layout.skills) {
        const mountpoint = ensurePrivateDirectory(resolve(skillsDirectory, skill.skillKey))
        if (readdirSync(mountpoint).length) fail('NATIVE_EXECUTION_DISCOVERY_ROOT_UNSAFE')
      }
      if (!egress) {
        phase('egress-start'); egress = this.egressFactory(egressOptions); await egress.start(); checkActive()
      }
      // Recheck bytes/identities after asynchronous setup, immediately before bind.
      phase('layout-recheck')
      const current = prepareNativeExecutionLayout({ ...layout, nativeExecution, toolchain: this.nativeToolchain, stateRoot: this.stateRoot, sourceHome: this.profile.codexHome })
      if (current.digest !== layout.digest) fail('NATIVE_EXECUTION_ADAPTER_BINDING_CONFLICT')
      phase('adapter-spawn')
      adapter = await this._spawnAdapter({ inputDirectory: layout.inputDirectory, engineState, schemaMeasurement: schema,
        networkMode: 'provider-restricted', proxyUrl: egress.proxyUrl,
        nativeView: { layout, engineState, neutralDirectory, skillsDirectory, skillConfigurationDirectory, businessSocket: nativeExecution.businessSocket }, nativeExecution: { ...nativeExecution, checkActive } })
      checkActive(); phase('egress-bind'); await egress.bindOwner(adapter.child, this.bwrap)
      phase('egress-attach')
      const network = await egress.attach(); checkActive()
      phase('initialize-and-seal')
      // The bound model catalog digest, not the model/list response, defines this execution.
      const readback = await this._initializeAndSeal(adapter, { discoverModels:false }); checkActive(); verifyNativeExecutionConfig(readback, layout.binding.webSearch, this.nativeModelCatalog)
      if (!emptyMcpCatalog(adapter.readback.tools)) fail('TYPED_INSPECTION_NATIVE_MCP_CATALOG_NOT_EMPTY')
      adapter.verifyNativeExecutionSkills = async () => {
        checkActive()
        const discovery = verifyNativeExecutionSkillCatalog(await adapter.request('skills/list', { cwds: ['/execution'], forceReload: true }), layout)
        checkActive(); return discovery
      }
      phase('skill-discovery')
      const discovery = await adapter.verifyNativeExecutionSkills()
      // Recheck actual engine discovery at both new/resumed thread and turn
      // boundaries; a cached startup inventory is not refresh/resume evidence.
      for (const method of ['startOrResumeThread', 'runTurn']) {
        const call = adapter[method].bind(adapter)
        adapter[method] = async (...args) => {
          await adapter.verifyNativeExecutionSkills()
          const enable=method==='startOrResumeThread' && slot.meteredCapture?.enableAfterThreadResume
          if(!enable)return call(...args)
          const original=slot.meteredAdmission.store.read('native-thread')?.threadId
          if(!original||args[0]?.threadId!==original)fail('SKILL_RESULT_UNKNOWN')
          const result=await call(...args);if(result.threadId!==original)fail('SKILL_RESULT_UNKNOWN')
          await enable();return result
        }
      }
      checkActive()
      adapter.nativeExecutionIsolation = Object.freeze({ schemaVersion: 1, layoutDigest: layout.digest, cwd: '/execution',
        writableRoots: Object.freeze(['/workspace', '/outputs']), skills: discovery, network, modelTurnMeasured: false,
        costConfiguration:slot.costConfiguration ?? null })
      this.suspendedNativeStates?.delete(binding.requestKey)
      // Keep the process-local, integrity-owner-attested object, never a serialized PLAN or heartbeat.
      this.nativeBinaryMeasurement = schema
      this.activeAdapters.set(binding.requestKey, { adapter, egress, engineState, inputDirectory: layout.inputDirectory, nativeLayout: layout, nativeExecution, slot })
      adapter.once('exit', () => {
        // Keep the closed entry until per-execution suspend/release joins
        // egress cleanup; never race a new lease against a dying process.
        this.suspendedNativeStates ||= new Map(); this.suspendedNativeStates.set(binding.requestKey, engineState.directory)
        rmSync(resolve(engineState.directory, 'skill-config'), { recursive: true, force: true })
        void egress.dispose().catch(() => {})
      })
      ready = true
      return adapter
    } catch (error) {
      phase('failure-cleanup')
      await adapter?.shutdown({ timeoutMs: 1000 }).catch(() => {}); await egress?.dispose().catch(() => {})
      if (engineState?.authPath) rmSync(engineState.authPath, { force: true })
      if (engineState?.directory) rmSync(resolve(engineState.directory, 'skill-config'), { recursive: true, force: true })
      if (engineState?.created && !slot.preserveState) rmSync(engineState.directory, { recursive: true, force: true })
      if (engineState && slot.preserveState) { this.suspendedNativeStates ||= new Map(); this.suspendedNativeStates.set(binding.requestKey, engineState.directory) }
      throw error
    } finally {
      phase('done')
      try { console.info(JSON.stringify({ event: 'native-execution-prepare-timing', atMs: Date.now(),
        profileKey: createHash('sha256').update(this.profile.profileId || '').digest('hex'),
        requestKey: binding.requestKey, ready, timings, attachTimingMs: egress?.attachTimingMs })) } catch {}
    }
  }
  nativeExecutionDeclaration() { return this.disposed ? null : this.nativeExecutionReadback || null }
  measureNativeExecution() {
    if (this.disposed) return Promise.resolve(null)
    if (this.nativeExecutionMeasurementPending) return this.nativeExecutionMeasurementPending
    this.nativeExecutionReadback = null
    this.nativeExecutionMeasurementFailure = null
    const measure = async () => {
      const result = await this._measureNativeExecution()
      // A startup RPC timeout before any model turn is safe to retry only after
      // _measureNativeExecution has finished disposing its isolated probe.
      const failure = this.nativeExecutionMeasurementFailure
      if (result || this.disposed || failure?.stage !== 'engine-open' || failure.code !== 'APP_SERVER_RPC_TIMEOUT') return result
      console.warn('native execution startup RPC timed out; retrying cleaned probe once')
      this.nativeExecutionMeasurementFailure = null
      return this._measureNativeExecution()
    }
    const pending = measure().then(result => {
      this.nativeExecutionReadback = this.disposed ? null : result
      return this.nativeExecutionReadback
    }, () => { this.nativeExecutionReadback = null; return null }).finally(() => {
      if (this.nativeExecutionMeasurementPending === pending) this.nativeExecutionMeasurementPending = null
    })
    this.nativeExecutionMeasurementPending = pending
    return pending
  }
  async _measureNativeExecution() {
    if (this.disposed || !this.nativeToolchain || this.profile.typedInspectionProviderNetwork !== 'restricted-proxy') return null
    const id = `native-declaration-${randomUUID()}`
    const binding = { schemaVersion: 1, requestKey: id, authorizationId: id, manifestDigest: id,
      requestId: id, turnId: id, inputPolicyDigest: id }
    this.nativeBrowserReady = false
    let directory, ready = false, scriptReady = false, domainReady = false, documentReady = false, browserReady = false, pdfReady = false, stage = 'toolchain'
    const timings = []; let phaseStarted = performance.now()
    const phase = next => { timings.push({ phase: stage, durationMs: performance.now() - phaseStarted }); stage = next; phaseStarted = performance.now() }
    try {
      validateNativeExecutionToolchain(this.nativeToolchain)
      directory = ensurePrivateDirectory(mkdtempSync(resolve(this.materializerRoot, '.native-declaration-')))
      const inputs = ensurePrivateDirectory(resolve(directory, 'inputs'))
      const scratchDirectory = ensurePrivateDirectory(resolve(directory, 'scratch'))
      const draftsDirectory = ensurePrivateDirectory(resolve(directory, 'drafts'))
      writeFileSync(resolve(inputs, 'probe.txt'), 'native-declaration-probe', { mode: 0o600 })
      const nativeExecution = { [LOCAL_COMMAND_PROBE]: true, executionId: id, tools: [], checkActive: () => { if (this.disposed) fail('TYPED_INSPECTION_PROFILE_DISPOSED') },
        callTool: async () => { fail('NATIVE_EXECUTION_TOOL_UNAVAILABLE') } }
      phase('engine-open')
      const adapter = await this.openNativeExecutionAdapter(inputs, id, binding, { scratchDirectory, draftsDirectory, skills: [], nativeExecution })
      const network = adapter.nativeExecutionIsolation?.network
      if (network?.measured !== true || network.nftDefaultDropReadback !== true || network.directInternetBlocked !== true) fail('NATIVE_EXECUTION_NETWORK_UNVERIFIED')
      const egress = this.activeAdapters.get(id)?.egress
      phase('provider-tls')
      const tls = await egress.measureAllowedTls(adapter.readback.providerCaTrust)
      if (tls?.measured !== true || tls.tlsVerified !== true) fail('NATIVE_EXECUTION_PROVIDER_TLS_UNVERIFIED')
      phase('shell')
      const result = await adapter.request('command/exec', { command: [this.nativeToolchain.shell, '-c',
        'set -e; cat /inputs/probe.txt > /workspace/probe.txt; cat /workspace/probe.txt > /outputs/probe.txt; ! (echo bad > /inputs/probe.txt) 2>/dev/null; ! (echo bad > /state/codex-home/probe.txt) 2>/dev/null; cat /outputs/probe.txt'],
        cwd: '/execution', disableTimeout: true, sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace', '/outputs'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true } }, null)
      if (result?.exitCode !== 0 || result.stdout !== 'native-declaration-probe'
          || readFileSync(resolve(draftsDirectory, 'probe.txt'), 'utf8') !== 'native-declaration-probe'
          || readFileSync(resolve(inputs, 'probe.txt'), 'utf8') !== 'native-declaration-probe') fail('NATIVE_EXECUTION_SHELL_UNVERIFIED')
      validateNativeExecutionToolchain(this.nativeToolchain)
      phase('document-probe')
      if (this.nativeToolchain.files.some(file => file.sandboxPath === DOCUMENT_PROBE)) {
        this.nativeDocumentMeasurementFailure = null
        try {
          const probe = await adapter.request('command/exec', { command: ['/usr/bin/python3', '-I', '-B', DOCUMENT_PROBE],
            cwd: '/execution', disableTimeout: true, sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace', '/outputs'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true } }, null)
          documentReady = probe?.exitCode === 0 && probe.stdout.trim() === 'native-documents-ready'
          if (!documentReady) this.nativeDocumentMeasurementFailure = { stage: 'document-probe', code: 'NATIVE_DOCUMENT_PROBE_FAILED' }
        } catch { this.nativeDocumentMeasurementFailure = { stage: 'document-probe', code: 'NATIVE_DOCUMENT_PROBE_FAILED' } }
      }
      const browserProbe = this.nativeToolchain.files.find(file => file.sandboxPath === BROWSER_PROBE)
      const checkPdf = documentReady && this.nativeToolchain.files.some(file => file.sandboxPath === PDF_PROBE)
      phase(checkPdf && browserProbe ? 'browser-and-pdf-probe' : 'browser-probe')
      if (browserProbe) {
        this.nativeBrowserMeasurementFailure = null
        try {
          const probe = await adapter.request('command/exec', { command: ['/usr/bin/node', BROWSER_PROBE, ...(checkPdf ? ['--with-pdf'] : [])], cwd: '/execution', disableTimeout: true, permissionProfile: NATIVE_PERMISSION_PROFILE }, null)
          const output = probe.stdout.trim()
          pdfReady = checkPdf && probe.exitCode === 0 && output === 'native-browser-ready\nnative-pdf-ready'
          browserReady = pdfReady || (probe.exitCode === 0 && (output === 'native-browser-ready' || (checkPdf && output === 'native-browser-ready\nnative-pdf-unavailable')))
          // Older pinned toolchain images ignore --with-pdf. Preserve their real PDF probe.
          if (browserReady && checkPdf && output === 'native-browser-ready') {
            phase('pdf-probe')
            try {
              const pdf = await adapter.request('command/exec', { command: ['/usr/bin/node', PDF_PROBE], cwd: '/execution', disableTimeout: true, permissionProfile: NATIVE_PERMISSION_PROFILE }, null)
              pdfReady = pdf.exitCode === 0 && pdf.stdout.trim() === 'native-pdf-ready'
            } catch { pdfReady = false }
          }
          if (!browserReady) this.nativeBrowserMeasurementFailure = { stage: 'browser-probe', code: 'NATIVE_BROWSER_PROBE_FAILED' }
        } catch { this.nativeBrowserMeasurementFailure = { stage: 'browser-probe', code: 'NATIVE_BROWSER_PROBE_FAILED' } }
      }
      if (checkPdf && browserReady) this.nativePdfMeasurementFailure = pdfReady ? null : { stage: 'pdf-probe', code: 'NATIVE_PDF_PROBE_FAILED' }
      phase('skill-script-probe')
      ready = !this.disposed
      if (ready) { try { scriptReady = await this._measureNativeSkillScript() } catch { this.nativeScriptMeasurementFailure = { code: 'NATIVE_SCRIPT_MEASUREMENT_FAILED' } } }
      phase('domain-api-probe')
      if (ready) domainReady = await this._measureNativeDomainApi()
    } catch (error) { ready = false; this.nativeExecutionMeasurementFailure = { stage, code: error.code || 'NATIVE_EXECUTION_MEASUREMENT_FAILED' } }
    finally {
      phase('cleanup')
      try { await this.releaseAdapter(id, { requestBinding: binding }) } catch { ready = false; this.nativeExecutionMeasurementFailure = { stage: 'cleanup', code: 'NATIVE_EXECUTION_CLEANUP_FAILED' } }
      try { if (directory) rmSync(directory, { recursive: true, force: true }) } catch { ready = false; this.nativeExecutionMeasurementFailure = { stage: 'cleanup', code: 'NATIVE_EXECUTION_CLEANUP_FAILED' } }
    }
    phase('finished')
    console.info(JSON.stringify({ event: 'native-execution-startup-timing', profileKey: createHash('sha256').update(this.profile.profileId || '').digest('hex'), ready, timings }))
    this.nativeBrowserReady = ready && !this.disposed && browserReady
    return ready && !this.disposed ? Object.freeze({ schemaVersion: 1, executionProtocolVersion: 6,
      toolPolicyRef: 'NATIVE_LOCAL_FILES_V1', outputMimeTypes: Object.freeze(['text/plain', 'text/markdown', 'text/html', 'application/json', ...(scriptReady || browserReady ? ['image/png'] : []), ...(documentReady ? DOCUMENT_MIMES : []), ...(pdfReady ? ['application/pdf'] : [])]),
      ...(scriptReady || domainReady ? { supportedToolPolicyRefs: Object.freeze([...(scriptReady ? ['NATIVE_SKILL_SCRIPT_V1'] : []), ...(domainReady ? ['NATIVE_DOMAIN_API_V1'] : [])]) } : {}) }) : null
  }
  async _measureNativeDomainApi() {
    if (!this.nativeToolchain?.files?.some(f => f.sandboxPath === '/usr/bin/python3')) return false
    const id = `native-domain-measurement-${randomUUID()}`
    const binding = { schemaVersion: 1, requestKey: id, authorizationId: id, manifestDigest: id, requestId: id, turnId: id, inputPolicyDigest: id }
    let directory, socket, opened = false, ready = false
    try {
      directory = ensurePrivateDirectory(mkdtempSync(resolve(this.materializerRoot, '.native-domain-probe-')))
      const inputs = ensurePrivateDirectory(resolve(directory, 'inputs'))
      const scratchDirectory = ensurePrivateDirectory(resolve(directory, 'scratch'))
      const draftsDirectory = ensurePrivateDirectory(resolve(directory, 'drafts'))
      const packageRoot = ensurePrivateDirectory(resolve(directory, 'package'))
      writeFileSync(resolve(packageRoot, 'SKILL.md'), '---\nname: probe-skill\ndescription: Synthetic domain transport probe.\n---\nProbe only.\n', { mode: 0o600 })
      let served = false
      const challenge = randomUUID()
      socket = await openBusinessSocket(directory, async (resource, data, signal, verb) => {
        signal.throwIfAborted()
        if (resource !== 'probe' || verb !== 'lookup' || Object.keys(data).length || served) fail('NATIVE_DOMAIN_PROBE_INVALID')
        served = true; return { challenge }
      })
      const nativeExecution = { [LOCAL_COMMAND_PROBE]: true, executionId: id, tools: [], businessSocket: socket.socket, networkAccess: false,
        checkActive: () => { if (this.disposed) fail('TYPED_INSPECTION_PROFILE_DISPOSED') }, callTool: async () => { fail('NATIVE_EXECUTION_TOOL_UNAVAILABLE') } }
      opened = true
      const adapter = await this.openNativeExecutionAdapter(inputs, id, binding, { scratchDirectory, draftsDirectory,
        skills: [{ skillKey: 'probe-skill', packageRoot, packageTreeDigest: skillPackageTreeDigest(packageRoot) }], nativeExecution })
      const network = adapter.nativeExecutionIsolation?.network
      if (!network?.measured || !network.nftDefaultDropReadback || !network.directInternetBlocked) fail('NATIVE_DOMAIN_NETWORK_UNVERIFIED')
      const script = `import http.client,socket,json\ns=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);s.settimeout(5);s.connect(${JSON.stringify(BUSINESS_API_SOCKET)})\nc=http.client.HTTPConnection('localhost');c.sock=s;c.request('POST','/probe/lookup','{}',{'Content-Type':'application/json'});r=c.getresponse();assert r.status==200;print(json.load(r)['challenge']);c.close()`
      const result = await adapter.request('command/exec', { command: ['/usr/bin/python3','-I','-B','-c',script], cwd: '/execution', disableTimeout: true, permissionProfile: NATIVE_PERMISSION_PROFILE }, null)
      ready = served && result?.exitCode === 0 && result.stdout?.trim() === challenge
    } catch { ready = false }
    finally {
      if (opened) try { await this.releaseAdapter(id, { requestBinding: binding }) } catch { ready = false }
      try { socket?.dispose(); if (directory) rmSync(directory, { recursive: true, force: true }) } catch { ready = false }
    }
    this.nativeDomainMeasurementFailure = ready ? null : { code: 'NATIVE_DOMAIN_TRANSPORT_UNVERIFIED' }
    return ready && !this.disposed
  }
  async _measureNativeSkillScript() {
    return measureNativeSkillScript(this)
  }

}

const measureNativeSkillScript = async runtime => {
  runtime.nativeScriptMeasurementFailure = null
  if (!runtime.nativeToolchain?.files?.some(file => file.sandboxPath === '/usr/bin/node')) { runtime.nativeScriptMeasurementFailure = { code: 'NATIVE_SCRIPT_NODE_REQUIRED' }; return false }
  const id = `native-script-measurement-${randomUUID()}`
  const binding = { schemaVersion: 1, requestKey: id, authorizationId: id, manifestDigest: id, requestId: id, turnId: id, inputPolicyDigest: id }
  let directory, server, ready = false, stage = 'fixture'
  try {
    directory = ensurePrivateDirectory(mkdtempSync(resolve(runtime.materializerRoot, '.native-script-measurement-')))
    const inputs = ensurePrivateDirectory(resolve(directory, 'inputs'))
    const scratchDirectory = ensurePrivateDirectory(resolve(directory, 'scratch'))
    const draftsDirectory = ensurePrivateDirectory(resolve(directory, 'drafts'))
    const packageRoot = ensurePrivateDirectory(resolve(directory, 'package'))
    writeFileSync(resolve(inputs, 'probe.txt'), 'script-input', { mode: 0o600 })
    writeFileSync(resolve(packageRoot, 'SKILL.md'), '---\nname: probe-skill\ndescription: Synthetic isolated script probe.\n---\nProbe only.\n', { mode: 0o600 })
    const script = `import { readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
const configPath = process.env.CYF_SKILL_CONFIG_DIR + '/probe-skill.json'
const config = JSON.parse(readFileSync(configPath, 'utf8'))
if (config.marker !== 'synthetic-config' || readFileSync('/inputs/probe.txt', 'utf8') !== 'script-input') throw Error('view')
for (const path of [configPath, '/state/codex-home/skills/probe-skill/SKILL.md']) {
  let denied = false; try { writeFileSync(path, 'bad') } catch (e) { denied = ['EROFS', 'EACCES', 'EPERM'].includes(e.code) }
  if (!denied) throw Error('writable')
}
const proxy = new URL(process.env.HTTPS_PROXY)
async function tunnel(authority, expected, marker) {
  await new Promise((resolve, reject) => {
    const socket = connect(Number(proxy.port), proxy.hostname); let data = ''
    socket.setTimeout(config.timeoutMs, () => socket.destroy(Error('timeout')))
    socket.on('connect', () => socket.write('CONNECT ' + authority + ' HTTP/1.1\\r\\nHost: ' + authority + '\\r\\n\\r\\n'))
    socket.on('data', chunk => { data += chunk.toString(); if (data.includes('\\r\\n\\r\\n') && (!marker || data.includes(marker))) { socket.destroy(); if (!data.startsWith('HTTP/1.1 ' + expected + ' ')) reject(Error('status')); else resolve() } })
    socket.on('error', reject); socket.on('end', () => reject(Error('early-close')))
  })
}
await tunnel(config.authority, '200', 'cyf-script-canary')
await tunnel('forbidden.invalid:443', '403', '')
writeFileSync('/outputs/script-probe.txt', 'script-ok')
console.log('script-ok')
`
    writeFileSync(resolve(packageRoot, 'probe.mjs'), script, { mode: 0o600 })
    server = createServer(socket => socket.end('cyf-script-canary'))
    await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolveListen() }) })
    const authority = `127.0.0.1:${server.address().port}`
    const skills = [{ skillKey: 'probe-skill', packageRoot, packageTreeDigest: skillPackageTreeDigest(packageRoot) }]
    const skillConfiguration = [{ skillKey: 'probe-skill', configuration: { marker: 'synthetic-config', authority, timeoutMs: runtime.profile.typedInspectionNetworkConnectTimeoutMs }, networkOrigins: [`https://${authority}`] }]
    const nativeExecution = { [LOCAL_COMMAND_PROBE]: true, executionId: id, tools: [], networkAccess: true,
      checkActive: () => { if (runtime.disposed) fail('TYPED_INSPECTION_PROFILE_DISPOSED') }, callTool: async () => { fail('NATIVE_EXECUTION_TOOL_UNAVAILABLE') } }
    stage = 'engine-open'
    const adapter = await runtime.openNativeExecutionAdapter(inputs, id, binding, { scratchDirectory, draftsDirectory, skills, skillConfiguration, nativeExecution })
    const network = adapter.nativeExecutionIsolation?.network
    if (network?.measured !== true || network.nftDefaultDropReadback !== true || network.directInternetBlocked !== true) fail('NATIVE_SCRIPT_NETWORK_UNVERIFIED')
    stage = 'script-exec'
    const result = await adapter.request('command/exec', { command: ['/usr/bin/node', '/state/codex-home/skills/probe-skill/probe.mjs'], cwd: '/execution', disableTimeout: true,
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace', '/outputs'], networkAccess: true, excludeSlashTmp: true, excludeTmpdirEnvVar: true } }, null)
    if (result?.exitCode !== 0 || result.stdout?.trim() !== 'script-ok' || readFileSync(resolve(draftsDirectory, 'script-probe.txt'), 'utf8') !== 'script-ok'
        || readFileSync(resolve(inputs, 'probe.txt'), 'utf8') !== 'script-input') fail('NATIVE_SCRIPT_PROBE_FAILED')
    validateNativeExecutionToolchain(runtime.nativeToolchain)
    ready = !runtime.disposed
  } catch (error) { runtime.nativeScriptMeasurementFailure = { stage, code: error.code || 'NATIVE_SCRIPT_MEASUREMENT_FAILED' } }
  finally {
    try { await runtime.releaseAdapter(id, { requestBinding: binding }) } catch { ready = false; runtime.nativeScriptMeasurementFailure = { code: 'NATIVE_SCRIPT_CLEANUP_FAILED' } }
    try { if (server?.listening) await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())) } catch { ready = false; runtime.nativeScriptMeasurementFailure = { code: 'NATIVE_SCRIPT_CLEANUP_FAILED' } }
    try { if (directory) rmSync(directory, { recursive: true, force: true }) } catch { ready = false; runtime.nativeScriptMeasurementFailure = { code: 'NATIVE_SCRIPT_CLEANUP_FAILED' } }
  }
  if (ready) runtime.nativeScriptMeasurementFailure = null
  return ready && !runtime.disposed
}
