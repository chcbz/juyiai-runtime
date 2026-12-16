/** Execution-bound draft snapshots/proposals. Not an API completion authority.
 * Only the native owner supplies this object to the engine's dynamic tool catalog. */
import { attachStagedPreview } from './tool-result-preview.mjs'
import { existsSync, renameSync, unlinkSync, openSync, closeSync, fsyncSync, constants } from 'node:fs'
import { resolve, basename } from 'node:path'
import { snapshotNativeArtifact } from './native-artifact-snapshot.mjs'
import { skillDigest, skillHash, skillId } from './skill-executor.mjs'
import { validateSkillData } from './skill-manifest.mjs'

const fail = (code, recoverableToolError = false) => { throw Object.assign(new Error(code), { code, recoverableToolError }) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const syncDir = path => { const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try { fsyncSync(fd) } finally { closeSync(fd) } }
const recoverableSource = code => ['ENOENT', 'ELOOP', 'ENOTDIR', 'NATIVE_ARTIFACT_PATH_INVALID', 'NATIVE_ARTIFACT_SOURCE_INVALID', 'NATIVE_ARTIFACT_SOURCE_CHANGED', 'NATIVE_OUTPUT_FORMAT_INVALID', 'NATIVE_OUTPUT_FORMAT_UNSUPPORTED'].includes(code)
export const nativeArtifactTools = Object.freeze([
  { type: 'function', name: 'artifact_stage', description: 'Freeze only a new or modified draft under /outputs. If a tool already returned artifactRef, select that reference directly; its read-only path is not a draft. This does not publish it to the user.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, displayName: { type: 'string' }, mediaTypeHint: { type: 'string' } }, required: ['path', 'displayName', 'mediaTypeHint'], additionalProperties: false } },
  { type: 'function', name: 'result_propose', description: 'Submit the reply data required by outputs.dataSchema and select any already staged artifactRefs. Required before ending every successful turn, including pure-text answers, clarification questions and preview-only deliveries. For zero files use artifactRefs: []; still submit the declared data. A plain final message does not submit structured data. This requirement also applies when the user says not to accept yet. This does not accept, settle payment or archive a task, and is not an API completion receipt.', inputSchema: { type: 'object', properties: { summary: { type: 'string' }, artifactRefs: { type: 'array', items: { type: 'string' } }, data: {} }, required: ['summary', 'artifactRefs', 'data'], additionalProperties: false } }
])

export function nativeArtifactOutputTools(outputs) {
  // Advertise the execution's actual data contract, not an unconstrained value
  // that the same tool subsequently rejects (e.g. {} for file-only results).
  // Keep structured schemas at their existing root in outputs.dataSchema so
  // local $refs retain their original meaning; runtime validation is unchanged.
  const data = outputs.dataSchema ? {} : { type: 'null', description: 'This execution has no structured data output. Pass null; deliver files via artifactRefs.' }
    const { artifactsRequired, multiple } = outputs
    return nativeArtifactTools.map(tool => tool.name === 'result_propose'
      ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, data,
        artifactRefs: { ...tool.inputSchema.properties.artifactRefs, uniqueItems: true,
          ...(artifactsRequired ? { minItems: 1 } : {}), ...(multiple ? {} : { maxItems: 1 }),
          description: 'Use artifactRef values returned by tools or artifact_stage, not file paths or display names.' } } } }
      : tool)

}

// Model-facing shorthand only. Neither a storage key nor authority to deliver.
const selectionRef = outputId => `ref_${outputId.slice(7, 23)}`
const isSelector = ref => typeof ref === 'string' && /^ref_[a-f0-9]{16}$/.test(ref)

export class NativeArtifactSession {
  constructor({ store, checkActive, validateSnapshot, finalFiles = false }) {
    this.finalFiles = finalFiles; this.store = store; this.command = store.command; this.checkActive = checkActive; this.validateSnapshot = validateSnapshot
    if (this.command.executionProtocolVersion !== 6 || typeof checkActive !== 'function' || typeof validateSnapshot !== 'function') fail('NATIVE_ARTIFACT_SESSION_INVALID')
  }
  policy() {
    const tools = nativeArtifactOutputTools(this.command.outputs).filter(t => !this.finalFiles || t.name !== 'result_propose')
    if (this.finalFiles && this.command.usageMode !== 'RESPONSE_V2') return {
      executionId: this.command.executionId, tools, checkActive: this.checkActive,
      callTool: async ctx => this._withSelector(await this.callTool(ctx))
    }
    if(this.command.usageMode!=='RESPONSE_V2')return {executionId:this.command.executionId,tools,checkActive:this.checkActive,callTool:ctx=>this.callTool(ctx)}
    // Execution/turn checks and durable DONE/selection belong to callTool. Publish only
    // after it succeeds. No arguments/results, cross-execution cache or new fsync.
    const observed=new Map()
    return {executionId:this.command.executionId,tools,checkActive:this.checkActive,
      localArtifactCall:id=>observed.get(id),callTool:async ctx=>{
        const result=await this.callTool(ctx)
        if(skillId(ctx.callId)){
          if(observed.size>=256&&!observed.has(ctx.callId))observed.delete(observed.keys().next().value)
          observed.set(ctx.callId,ctx.tool)
        }
        return result
      }}
  }
  _withSelector(receipt) {
    if (!this.finalFiles || !/^output_[a-f0-9]{64}$/.test(receipt.artifactRef)) return receipt
    return { ...receipt, selectionRef: selectionRef(receipt.artifactRef) }
  }
  _expandSelectors(refs) {
    if (!Array.isArray(refs) || !refs.some(isSelector)) return refs
    const candidates = new Map()
    for (const id of this.store.stagedOutputIds()) {
      const key = selectionRef(id)
      candidates.set(key, candidates.has(key) ? null : id)
    }
    return refs.map(ref => {
      if (!isSelector(ref)) return ref
      const id = candidates.get(ref)
      if (!id) fail('NATIVE_PROPOSAL_ARTIFACT_UNKNOWN')
      return id
    })
  }
  bindTurn({ threadId, turnId }) {
    this.checkActive()
    if (typeof threadId !== 'string' || !threadId || typeof turnId !== 'string' || !turnId) fail('NATIVE_TURN_BINDING_INVALID')
    const binding = { executionId: this.command.executionId, threadId, turnId }
    const old = this.store.read('native-turn')
    if (old && skillDigest(old) !== skillDigest(binding)) fail('NATIVE_TURN_BINDING_CONFLICT')
    if (!old) this.store.write('native-turn', binding)
  }
  requireBoundTurn(ctx) {
    this.checkActive()
    const binding = this.store.read('native-turn')
    if (!binding || ['executionId', 'threadId', 'turnId'].some(k => ctx[k] !== binding[k]) || typeof ctx.callId !== 'string' || !ctx.callId) fail('NATIVE_TOOL_BINDING_INVALID')
    return binding
  }
  async stageHostImage(ctx, bytes) {
    const binding = this.requireBoundTurn(ctx), contentMimeType = 'image/png'
    if (!this.command.outputs.mimeTypes.includes(contentMimeType) || this.store.read('native-selection') || this.store.read('native-terminal')) fail('NATIVE_RESULT_ALREADY_FROZEN')
    const outputId = `output_${skillDigest({ binding, callId: ctx.callId, tool: ctx.tool })}`
    this.store.writeBlob(outputId, bytes)
    const artifact = { outputId, displayName: 'image.png', contentMimeType, sha256: skillHash(bytes), byteLength: String(bytes.length) }
    if (await this.validateSnapshot(this.store.verifyBlob(outputId, artifact).path, contentMimeType) !== contentMimeType) fail('NATIVE_OUTPUT_FORMAT_INVALID')
    this.requireBoundTurn(ctx)
    if (this.store.read('native-selection') || this.store.read('native-terminal')) fail('NATIVE_RESULT_ALREADY_FROZEN')
    this.store.write(`artifact-${outputId}`, artifact)
    const path = this.store.exposeToolFile(outputId, bytes)
    const receipt = await attachStagedPreview(this._withSelector({ artifactRef: outputId, ...artifact, path, state: 'SNAPSHOTTED' }), bytes)
    this.requireBoundTurn(ctx)
    return receipt
  }
  async callTool(ctx) {
    const binding = this.requireBoundTurn(ctx)
    if (this.finalFiles && ctx.tool === 'result_propose') fail('NATIVE_TOOL_UNAVAILABLE')
    if (!nativeArtifactTools.some(tool => tool.name === ctx.tool)) fail('NATIVE_TOOL_UNAVAILABLE')
    const key = `native-call-${skillDigest({ threadId: ctx.threadId, turnId: ctx.turnId, callId: ctx.callId })}`
    const requestSha256 = skillDigest({ tool: ctx.tool, arguments: ctx.arguments })
    const saved = this.store.read(key)
    if (saved && saved.requestSha256 !== requestSha256) fail('NATIVE_TOOL_CALL_CONFLICT')
    if (saved?.phase === 'DONE') {
      if (saved.proposal) this._select(saved.proposal)
      return saved.reply
    }
    if (saved?.phase === 'FAILED') fail(saved.code, true)
    if (this.store.read('result') || this.store.read('native-terminal')) fail('NATIVE_RESULT_ALREADY_FROZEN')
    if (saved?.phase === 'CAPTURED') return this._publish(key, saved)
    // A crash during snapshotting must not reread a subsequently modified draft.
    if (saved) fail('NATIVE_ARTIFACT_CAPTURE_UNKNOWN', true)
    const args = ctx.arguments
    if (!object(args)) fail('NATIVE_TOOL_ARGUMENTS_INVALID', true)
    if (ctx.tool === 'result_propose') return this._propose(key, requestSha256, args, binding)
    if (Object.keys(args).sort().join(',') !== 'displayName,mediaTypeHint,path' || typeof args.displayName !== 'string' || !args.displayName.trim()
        || /[\u0000-\u001f\u007f]/u.test(args.displayName) || !this.command.outputs.mimeTypes.includes(args.mediaTypeHint)) fail('NATIVE_TOOL_ARGUMENTS_INVALID', true)
    // Resolve only a host-issued reference in this execution, never a caller-supplied filesystem path.
    const ref = typeof args.path === 'string' && /^(?:\/inputs\/\.tool-results\/)?(output_[a-f0-9]{64})$/.exec(args.path)?.[1]
    if (ref) {
      const artifact = this.store.read(`artifact-${ref}`)
      if (artifact?.outputId !== ref || artifact.contentMimeType !== args.mediaTypeHint) fail('NATIVE_ARTIFACT_PATH_INVALID', true)
      if (args.path !== ref) this.store.verifyToolFile(ref, artifact)
      this.store.verifyBlob(ref, artifact)
      this.requireBoundTurn(ctx)
      const reply = { artifactRef: ref, ...artifact, state: 'SNAPSHOTTED' }
      this.store.write(key, { phase: 'DONE', requestSha256, reply })
      return reply
    }
    const started = { phase: 'STARTED', requestSha256 }
    this.store.write(key, started)
    let snapshot, source
    try {
      snapshot = snapshotNativeArtifact({ draftsDirectory: resolve(this.store.directory, 'drafts'), snapshotDirectory: resolve(this.store.directory, 'outputs'), path: args.path, onSource: value => { source = value } })
      const contentMimeType = await this.validateSnapshot(snapshot.path, args.mediaTypeHint)
      this.checkActive()
      if (this.store.read('result') || this.store.read('native-terminal')) fail('NATIVE_RESULT_ALREADY_FROZEN')
      if (!this.command.outputs.mimeTypes.includes(contentMimeType)) fail('NATIVE_OUTPUT_FORMAT_INVALID')
      const outputId = `output_${key.slice('native-call-'.length)}`
      const artifact = { outputId, displayName: args.displayName, contentMimeType, sha256: snapshot.sha256, byteLength: snapshot.byteLength }
      const captured = { ...started, phase: 'CAPTURED', temporaryName: basename(snapshot.path), artifact }
      this.store.write(key, captured)
      const reply = this._publish(key, captured)
      if (source) this.store.trackPublishedDraft(artifact, source)
      return reply
    } catch (error) {
      // Preserve CAPTURED journals for publication recovery. Only a capture or
      // format rejection owns an unpublished temporary file here.
      if (this.store.read(key)?.phase === 'STARTED') {
        if (snapshot) unlinkSync(snapshot.path)
        if (recoverableSource(error.code)) { this.store.write(key, { ...started, phase: 'FAILED', code: error.code }); fail(error.code, true) }
      }
      throw error
    }
  }
  _publish(key, captured) {
    const directory = resolve(this.store.directory, 'outputs'); const destination = resolve(directory, captured.artifact.outputId)
    if (!existsSync(destination)) renameSync(resolve(directory, captured.temporaryName), destination)
    syncDir(directory)
    this.store.verifyBlob(captured.artifact.outputId, captured.artifact)
    this.store.write(`artifact-${captured.artifact.outputId}`, captured.artifact)
    const reply = { artifactRef: captured.artifact.outputId, ...captured.artifact, state: 'SNAPSHOTTED' }
    this.store.write(key, { phase: 'DONE', requestSha256: captured.requestSha256, reply })
    return reply
  }
  _propose(key, requestSha256, args, binding) {
    // Only record a stable reason and the existing invocation digest. A rejected
    // proposal is not a result, and its arguments may contain private content.
    const reject = code => { this.store.write(key, { phase: 'FAILED', requestSha256, code }); fail(code, true) }
    const artifacts = this._validateSelection(args, reject)
    const previous = this.store.read('native-selection')
    const proposal = { ...binding, revision: String(BigInt(previous?.revision || '0') + 1n), summary: args.summary, artifacts, data: args.data }
    const reply = { proposalId: key, proposalSha256: skillDigest(proposal), state: 'PENDING_FINALIZATION' }
    this.store.write(key, { phase: 'DONE', requestSha256, proposal, reply })
    this._select(proposal)
    return reply
  }
  _validateSelection(args, reject) {
    if (!object(args) || Object.keys(args).sort().join(',') !== 'artifactRefs,data,summary' || typeof args.summary !== 'string') reject('NATIVE_PROPOSAL_INVALID_FIELDS')
    if (!Array.isArray(args.artifactRefs) || !args.artifactRefs.every(skillId) || new Set(args.artifactRefs).size !== args.artifactRefs.length) reject('NATIVE_PROPOSAL_INVALID_REFS')
    const outputs = this.command.outputs
    if (outputs.artifactsRequired && !args.artifactRefs.length) reject('NATIVE_PROPOSAL_INVALID_ARTIFACT_REQUIRED')
    if (!outputs.multiple && args.artifactRefs.length > 1) reject('NATIVE_PROPOSAL_INVALID_ARTIFACT_COUNT')
    if (!outputs.dataSchema && args.data !== null) reject('NATIVE_PROPOSAL_INVALID_DATA_EXPECTED_NULL')
    if (outputs.dataSchema) { try { validateSkillData(outputs.dataSchema, args.data) } catch { reject('NATIVE_PROPOSAL_INVALID_DATA_SCHEMA') } }
    const artifacts = args.artifactRefs.map(ref => {
      const artifact = this.store.read(`artifact-${ref}`)
      if (!artifact || artifact.outputId !== ref || !outputs.mimeTypes.includes(artifact.contentMimeType)) fail('NATIVE_PROPOSAL_ARTIFACT_UNKNOWN', true)
      this.store.verifyBlob(ref, artifact); return artifact
    })
    return artifacts
  }
  _select(proposal) {
    const current = this.store.read('native-selection')
    if (!current || BigInt(current.revision) < BigInt(proposal.revision)) this.store.write('native-selection', proposal)
    else if (current.revision === proposal.revision && skillDigest(current) !== skillDigest(proposal)) fail('NATIVE_PROPOSAL_CONFLICT')
  }
  finalize(terminal, inputReceipts) {
    this.checkActive()
    const binding = this.store.read('native-turn'); let proposal = this.store.read('native-selection')
    if (!binding || terminal.finishReason !== 'completed' || terminal.threadId !== binding.threadId || terminal.turnId !== binding.turnId) fail('NATIVE_TERMINAL_UNCONFIRMED')
    if (this.finalFiles) {
      let args
      try { args = JSON.parse(terminal.content) } catch { fail('NATIVE_PROPOSAL_REQUIRED') }
      // Normalize before duplicate, count, MIME, identity and full SHA checks.
      if (object(args) && Array.isArray(args.artifactRefs)) args.artifactRefs = this._expandSelectors(args.artifactRefs)
      const artifacts = this._validateSelection(args, () => fail('NATIVE_PROPOSAL_REQUIRED'))
      proposal = { ...binding, revision:'1', summary:args.summary, artifacts, data:args.data }
      this._select(proposal)
    }
    if (!proposal && !this.command.outputs.artifactsRequired && !this.command.outputs.dataSchema) {
      proposal = { ...binding, revision: '0', summary: terminal.content || '', artifacts: [], data: null }
      this.store.write('native-selection', proposal)
    }
    if (!proposal) fail('NATIVE_PROPOSAL_REQUIRED')
    this.store.write('native-terminal', { ...binding, status: 'completed', proposalSha256: skillDigest(proposal) })
    return this.store.persistNativeResult({ data: proposal.data, artifacts: proposal.artifacts, inputReceipts, effectDependencies: [] })
  }
}
