import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { canonicalSha256 } from './chat-runtime.mjs'
import { prepareImageDerivative } from './image-input-file.mjs'
import { buildTypedInspectionNativeInputs } from './typed-inspection-input-carriers.mjs'
import { NativeExecutionProfileRuntime, nativeExecutionProfile } from './native-execution-runtime.mjs'
import { TypedInspectionProfileRuntime, TextDiscussionProfileRuntime } from './typed-inspection-profile.mjs'
import { certifyModelCandidate } from './native-release-readiness.mjs'

const hash = data => createHash('sha256').update(data).digest('hex')
const requireProbe = ok => { if (!ok) throw new Error('MODEL_PROBE_FAILED') }
const remove = directory => rmSync(directory, { recursive:true, force:true })

// An operator pins synthetic inputs (never business materials) in the local profile.
// No path, test answer, provider, executable or credential comes from a WS frame.
function samples(config, inputs, directory) {
  if (!inputs.length) return []
  const path = config.fixturePath, file = lstatSync(path)
  requireProbe(file.isFile() && realpathSync(path) === path && !(file.mode & 0o022) && [0, process.geteuid()].includes(file.uid))
  const data = readFileSync(path)
  requireProbe(`sha256:${hash(data)}` === config.fixtureDigest)
  const fixtures = JSON.parse(data)
  return inputs.map((input, index) => {
    const sample = fixtures.find(s => s.mimeType === input.mimeType && s.carrier === input.carrier)
    requireProbe(sample && typeof sample.answer === 'string' && sample.answer.trim())
    const bytes = Buffer.from(sample.base64, 'base64'), name = `case${index}`, path = resolve(directory, name)
    writeFileSync(path, bytes, { mode:0o400, flag:'wx' })
    const source = { sourceRefId:name, sha256:hash(bytes), byteLength:String(bytes.length),
      mimeType:input.mimeType === '*/*' ? 'text/plain' : input.mimeType, carrier:input.carrier,
      carrierContractDigest:input.carrierContractDigest, bytes, path }
    if (source.carrier === 'LOCAL_IMAGE') source.derivative = prepareImageDerivative(source, p => `/inputs/${basename(p)}`)
    if (source.carrier === 'DIRECT_TEXT') delete source.path
    else source.path = `/inputs/${name}`
    return { answer:sample.answer, source }
  })
}

// A TLS check and a successful thread/start do not establish model availability.
// Run an isolated turn on the existing restricted route and check the actual output.
async function challenge(runtime, config, receipts) {
  const p = runtime.profile, m = await runtime.measure({ deploymentRegression:true })
  const directory = mkdtempSync(resolve(runtime.materializerRoot, '.model-probe-'))
  let adapter, egress, state
  try {
    const cases = samples(config, m.supportedInputs, directory), sources = cases.map(c => c.source)
    const conversion = sources.length ? buildTypedInspectionNativeInputs({ authorizationId:randomUUID(),
      manifestDigest:canonicalSha256(sources.map(s => s.sha256)), sources,
      adapters:{ localAudio:{ supportedMimeTypes:['audio/wav'], toNativeInput:({path}) => ({type:'localAudio', path}) },
        localImage:{ supportedMimeTypes:['image/png'], toNativeInput:({path}) => ({type:'localImage', path}) } } }) : null
    const nonce = randomUUID()
    const text = `Return a JSON array of strings only. First echo "${nonce}", then extract the verification code from each of the ${cases.length} following inputs in order. Read files at their authorized paths.`
    egress = runtime.egressFactory({ providerBaseUrl:p.typedInspectionProviderBaseUrl, networkConnectTimeoutMs:p.typedInspectionNetworkConnectTimeoutMs })
    state = runtime._prepareEphemeralState('model-probe')
    await egress.start()
    adapter = await runtime._spawnAdapter({ inputDirectory:directory, engineState:state, schemaMeasurement:runtime.nativeReadback.schema,
      networkMode:'provider-restricted', proxyUrl:egress.proxyUrl })
    await egress.bindOwner(adapter.child, runtime.bwrap); await egress.attach()
    const readback = await runtime._initializeAndSeal(adapter)
    requireProbe(readback.tools.data.length === 0 && readback.credentialIsolation.modelPhaseCredentialPathAbsent === true)
    const policy = { cwd:'/inputs', model:p.chatModel, effort:p.chatReasoningEffort || undefined }
    const thread = await adapter.startOrResumeThread(null, policy)
    const output = await adapter.runTurn({ threadId:thread.threadId, clientUserMessageId:randomUUID(),
      input:[{ type:'text', text }, ...(conversion?.nativeInputs || [])], policy })
    requireProbe(output.finishReason === 'completed' && output.threadId === thread.threadId && output.turnId)
    const answers = JSON.parse(output.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
    requireProbe(JSON.stringify(answers) === JSON.stringify([nonce, ...cases.map(c => c.answer)]))
    if (!sources.length) return
    const evidence = { schemaVersion:1, profile:m.binding, nativeProbeDigest:m.nativeAttestationDigest,
      providerId:p.typedInspectionProviderId, providerModel:p.chatModel,
      cases:m.supportedInputs.map((input, index) => ({ ...input, status:'PASS', sourceSha256:sources[index].sha256,
        inputDigest:conversion.inputDigest, resultDigest:canonicalSha256([output.threadId,output.turnId,index,answers[index+1]]),
        terminalStatus:'completed', semanticPass:true })) }
    const bytes = JSON.stringify(evidence)
    p.typedInspectionCarrierEvidencePath = resolve(receipts, 'carrier.json')
    p.typedInspectionCarrierEvidenceDigest = `sha256:${hash(bytes)}`
    writeFileSync(p.typedInspectionCarrierEvidencePath, bytes, { mode:0o600, flag:'wx' })
    runtime.measurement = null // remeasure with the new evidence through the normal release verifier
  } finally {
    await adapter?.shutdown({ timeoutMs:1000 }).catch(() => {})
    await egress?.dispose().catch(() => {})
    if (state) remove(state.directory)
    remove(directory)
  }
}

export function modelIdle(state) {
  // Recovery records are durable evidence, not a queue of running turns. The
  // scheduler puts queued/running recovery in activeChats before enqueue and
  // retains backoff timers in chatRecoveryRetries. Never clear or replay records here.
  if (!state || state.modelRetirementFailed || state.processor.activeChats?.size || state.appServerPromise || state.processor.chatRecoveryRetries?.size || state.processor.inbox?.count('recovery') || state.disposed || state.profileClosing || state.processor.paused || state.processor.isBusy()
      || state.processor.drainPromise || state.conversationNativePollInFlight || state.nativeSkillJobs?.size
      || state.conversationToolAdapters?.size || state.appServerStartingAdapter || state.retainedChatAdapters?.size) return false
  return ['nativeExecution','textDiscussion','typedInspection'].every(name => {
    const runtime = state[`${name}ProfileRuntime`]
    return !['activeAdapters','pendingNativeAdapters','pendingInspectionKeys','closingAdapters','pendingWarmChats','discussions']
      .some(key => runtime?.[key]?.size) && ![...(runtime?.warmChatAdapters?.values() || [])].some(slot => !slot.idle)
  })
}

export async function prepareModel(state, model, revision, config) {
  const profile = state.profile
  const old = [state.nativeExecutionProfileRuntime, state.textDiscussionProfileRuntime, state.typedInspectionProfileRuntime]
  const [native, discussion, materials] = old
  requireProbe(native?.nativeExecutionDeclaration() && discussion?.discussionCostConfiguration()
    && (!profile.inputCarriers || materials?.contractReadback))
  if (profile.codexModel === model && (profile.chatModel || profile.codexModel) === model) {
    return { activate() {}, dispose() {} }
  }
  const candidate = { ...profile, codexModel:model, chatModel:model, modelRevision:revision,
    typedInspectionCarrierEvidencePath:'', typedInspectionCarrierEvidenceDigest:'' }
  const next = []
  const create = (Class, previous, profile) => {
    const runtime = new Class({ profile, materializerRoot:previous.materializerRoot, stateRoot:previous.stateRoot,
      bwrapBin:profile.typedInspectionBwrapBin })
    next.push(runtime)
    return runtime
  }
  let base
  const dispose = async () => {
    await Promise.all([base?.adapter.shutdown({timeoutMs:1000}), ...next.map(r => r.dispose())])
  }
  try {
    const task = create(NativeExecutionProfileRuntime, native, candidate)
    const chat = create(TextDiscussionProfileRuntime, discussion, nativeExecutionProfile(candidate))
    const files = materials && create(TypedInspectionProfileRuntime, materials, candidate)
    await certifyModelCandidate(task, chat, files, async receipts => {
      await challenge(chat, config, receipts)
      if (files) await challenge(files, config, receipts)
    })
    requireProbe(chat.discussionCostConfiguration() && task.nativeExecutionDeclaration() && (!files || files.contractReadback))
    requireProbe(native.nativeExecutionDeclaration().outputMimeTypes.every(t => task.nativeExecutionDeclaration().outputMimeTypes.includes(t))
      && (native.nativeExecutionDeclaration().supportedToolPolicyRefs || []).every(t => task.nativeExecutionDeclaration().supportedToolPolicyRefs?.includes(t))
      && (!native.nativeBrowserReady || task.nativeBrowserReady))
    if (files && state.chatProviderShared) {
      base = await state.prepareModelBase(candidate)
      requireProbe(files.canShareChatProvider(base.adapter.readback))
    }
    return { dispose, activate() {
      requireProbe(modelIdle(state) && state.nativeExecutionProfileRuntime === native)
      requireProbe(base ? !base.adapter.closed : state.appServerAdapter && !state.appServerAdapter.closed && !state.appServerAdapter.typedInspectionEngineState?.conversationKey)
      if (files) files.chatAdapterLifecycle = materials.chatAdapterLifecycle
      const retiredBase = base?.bind()
      state.chatConversationKey = null
      Object.assign(profile, { codexModel:model, chatModel:model, modelRevision:revision,
        typedInspectionCarrierEvidencePath:candidate.typedInspectionCarrierEvidencePath,
        typedInspectionCarrierEvidenceDigest:candidate.typedInspectionCarrierEvidenceDigest })
      Object.assign(state, { nativeExecutionProfileRuntime:task, textDiscussionProfileRuntime:chat, typedInspectionProfileRuntime:files,
        nativeExecutionProfilePromise:Promise.resolve(task.nativeExecutionDeclaration()),
        textDiscussionProfilePromise:Promise.resolve(chat.discussionCostConfiguration()), typedInspectionProfilePromise:Promise.resolve(files) })
      const retire = async () => {
        await Promise.all([retiredBase?.shutdown({timeoutMs:1000}), ...old.filter(Boolean).map(r => r.dispose())])
      }
      state.modelRetirement = Promise.all([state.modelRetirement, retire()]).then(() => undefined)
      state.modelRetirement.catch(() => { state.modelRetirementFailed = true })
    } }
  } catch (error) { await dispose(); throw error }
}
