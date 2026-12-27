/** Execution-scoped, fsynced checkpoints. No auth proof/token/URL enters this store.
 * This is not a work queue: even local START requires server-authorized resume. */
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { parseSkillJson, validateSkillData } from './skill-manifest.mjs'
import { skillCanonicalJson, skillDigest, skillHash, skillId, skillSha } from './skill-executor.mjs'
const fail = code => { throw Object.assign(new Error(code), { code }) }
const privateDirectory = path => {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || realpathSync(path) !== path || stat.uid !== process.geteuid() || (stat.mode & 0o077)) fail('SKILL_STORE_UNSAFE')
}
const syncDirectory = path => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
const readPrivate = (path, limit = null) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.geteuid()) || (before.mode & 0o077n)) fail('SKILL_STORE_UNSAFE')
    let bytes
    if (limit === null) bytes = readFileSync(fd)
    else {
      if (before.size < 1n || before.size > BigInt(limit)) fail('SKILL_INPUT_BYTES_INVALID')
      bytes = Buffer.alloc(Number(before.size))
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null)
        if (count === 0) fail('SKILL_STORE_CHANGED')
        offset += count
      }
    }
    const after = fstatSync(fd, { bigint: true })
    if (before.size !== BigInt(bytes.length) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail('SKILL_STORE_CHANGED')
    return bytes
  } finally { closeSync(fd) }
}
const writePrivate = (path, bytes) => {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
}

const verifyPrivateBlob = (path, expected) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.geteuid()) || (before.mode & 0o077n)) fail('SKILL_STORE_UNSAFE')
    const hash = createHash('sha256'); const buffer = Buffer.allocUnsafe(1024 * 1024); let length = 0n; let count
    while ((count = readSync(fd, buffer, 0, buffer.length, null))) { hash.update(buffer.subarray(0, count)); length += BigInt(count) }
    const after = fstatSync(fd, { bigint: true })
    if (length !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail('SKILL_STORE_CHANGED')
    const sha256 = hash.digest('hex'); const byteLength = String(length)
    if (expected && (sha256 !== expected.sha256 || byteLength !== String(expected.byteLength))) fail('SKILL_RESULT_BYTES_CHANGED')
    return { path, sha256, byteLength }
  } finally { closeSync(fd) }
}

export const SKILL_INPUT_CARRIERS = Object.freeze(['native-text', 'native-image', 'native-audio', 'parsed-text', 'provider-image', 'local-file'])
export function validateSkillInputReceipts(receipts, inputRefs, frozenInputs = null, runner = null) {
  if (!Array.isArray(receipts) || receipts.length !== inputRefs.length) fail('SKILL_RESULT_INPUT_RECEIPT_INVALID')
  const seen = new Set()
  for (const receipt of receipts) {
    if (!receipt || Object.keys(receipt).sort().join(',') !== 'carrier,delivery,inputRef,sha256' || !inputRefs.includes(receipt.inputRef)
        || seen.has(receipt.inputRef) || !skillSha(receipt.sha256) || !SKILL_INPUT_CARRIERS.includes(receipt.carrier) || receipt.delivery !== 'DELIVERED'
        || (receipt.carrier === 'local-file' && !['local-script', 'native-execution'].includes(runner))
        || (frozenInputs && frozenInputs.find(input => input.inputRef === receipt.inputRef)?.sha256 !== receipt.sha256)) fail('SKILL_RESULT_INPUT_RECEIPT_INVALID')
    seen.add(receipt.inputRef)
  }
}

const unchangedPrivateFile = (path, before, draft = false) => {
  const now = lstatSync(path, { bigint: true })
  return now.isFile() && now.nlink === 1n && now.uid === BigInt(process.geteuid()) && !(now.mode & (draft ? 0o022n : 0o077n))
    && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => now[key] === before[key])
}

export class SkillExecutionStore {
  #toolCopies = new Map()
  constructor({ rootDirectory, scope, command }) {
    if (!isAbsolute(rootDirectory || '') || !scope || !skillId(command?.executionId) || command.executionProtocolVersion !== 6) fail('SKILL_STORE_CONFIG_INVALID')
    this.scopeDigest = skillDigest(scope); this.commandDigest = skillDigest(command)
    this.command = command; this.directory = resolve(rootDirectory, this.scopeDigest, command.executionId)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    for (const path of [resolve(rootDirectory), resolve(rootDirectory, this.scopeDigest), this.directory]) privateDirectory(path)
    for (const name of ['inputs', 'outputs', 'scratch', 'drafts']) {
      mkdirSync(resolve(this.directory, name), { recursive: true, mode: 0o700 }); privateDirectory(resolve(this.directory, name))
    }
    const previous = this.read('identity')
    const identity = { schemaVersion: 1, scopeDigest: this.scopeDigest, commandDigest: this.commandDigest,
      executionId: command.executionId, snapshotDigest: command.snapshotDigest }
    if (previous && skillDigest(previous) !== skillDigest(identity)) fail('SKILL_STORE_IDENTITY_CONFLICT')
    if (!previous) this.write('identity', identity)
    if (!this.read('command')) this.write('command', command)
  }
  path(name) { if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) fail('SKILL_STORE_KEY_INVALID'); return resolve(this.directory, `${name}.json`) }
  // Reconstruct from durable candidates, including after an interrupted turn.
  // Never use caller-supplied path components or choose the first prefix match.
  stagedOutputIds() {
    privateDirectory(this.directory)
    return readdirSync(this.directory).flatMap(name => {
      const match = /^artifact-(output_[a-f0-9]{64})\.json$/.exec(name)
      return match ? [match[1]] : []
    })
  }
  pendingDomainCalls() {
    privateDirectory(this.directory)
    return readdirSync(this.directory).filter(n=>/^domain-[a-f0-9]{64}\.json$/.test(n)).flatMap(n=>{
      const key=n.slice(0,-5), marker=this.read(key)
      if (marker?.settled === true) return []
      if (!marker || typeof marker.resource !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(marker.resource) || key !== `domain-${skillDigest(marker)}`) fail('SKILL_STORE_UNSAFE')
      return [[key,marker]]
    })
  }
  read(name) { privateDirectory(this.directory); const path = this.path(name); return existsSync(path) ? parseSkillJson(readPrivate(path)) : null }
  write(name, value) {
    privateDirectory(this.directory)
    const path = this.path(name), temp = resolve(this.directory, `tmp-${randomUUID()}`)
    const bytes = Buffer.from(skillCanonicalJson(value), 'utf8'); parseSkillJson(bytes)
    writePrivate(temp, bytes)
    try { renameSync(temp, path); syncDirectory(this.directory) } catch (error) { try { unlinkSync(temp) } catch {}; throw error }
  }
  // Existence alone blocks another attempt, even if the writer died before fsync.
  // A successful reservation is synced before the caller can start an external effect.
  reserve(name, value = {}) {
    privateDirectory(this.directory)
    try { writePrivate(this.path(name), Buffer.from(skillCanonicalJson(value))) }
    catch (error) { if (error.code === 'EEXIST') return false; throw error }
    syncDirectory(this.directory)
    return true
  }
  readFrozenInput(inputRef, limit) {
    if (!skillId(inputRef) || !this.command.inputRefs.includes(inputRef) || !Number.isSafeInteger(limit) || limit < 1) fail('SKILL_INPUT_SNAPSHOT_INVALID')
    const input = this.read('inputs-snapshot')?.inputs?.find(item => item.inputRef === inputRef)
    if (!input) fail('SKILL_INPUT_SNAPSHOT_INVALID')
    const directory = resolve(this.directory, 'inputs'); privateDirectory(directory)
    const bytes = readPrivate(resolve(directory, inputRef), limit)
    if (skillHash(bytes) !== input.sha256 || String(bytes.length) !== String(input.byteLength)) fail('SKILL_INPUT_BYTES_INVALID')
    return { contentMimeType: input.contentMimeType, bytes }
  }
  // Only the host writes this reserved namespace of the read-only sandbox input view.
  // These are intermediate tool files, not authorized material refs or results.
  exposeToolFile(name, bytes) {
    if (!skillId(name) || !Buffer.isBuffer(bytes) || !bytes.length) fail('SKILL_STORE_KEY_INVALID')
    const inputs = resolve(this.directory, 'inputs'); privateDirectory(inputs)
    const directory = resolve(inputs, '.tool-results')
    mkdirSync(directory, { recursive: true, mode: 0o700 }); privateDirectory(directory)
    const path = resolve(directory, name)
    writePrivate(path, bytes); syncDirectory(directory); syncDirectory(inputs)
    // Only remember this live execution's copies. Never infer ownership from
    // a directory scan after a restart. persistNativeResult verifies the blob
    // after this point and before the API can acknowledge its digest.
    const output = resolve(this.directory, 'outputs', name)
    if (existsSync(output)) this.#toolCopies.set(name, { sha256: skillHash(bytes), copy: lstatSync(path, { bigint: true }), blob: lstatSync(output, { bigint: true }) })
    return `/inputs/.tool-results/${name}`
  }
  trackPublishedDraft(artifact, source) {
    // Recovery has no live source identity. A missed cleanup must never fail publication.
    if (!/^output_[a-f0-9]{64}$/.test(artifact.outputId) || !source.name || source.name.startsWith('.') || source.name.includes('/')) return
    try {
      const blob = lstatSync(resolve(this.directory, 'outputs', artifact.outputId), { bigint: true })
      this.#toolCopies.set(artifact.outputId, { ...source, sha256: artifact.sha256, blob })
    } catch { /* retain draft */ }
  }
  #releaseDraft(saved) {
    const drafts = resolve(this.directory, 'drafts'); privateDirectory(drafts)
    const fd = openSync(drafts, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const parent = fstatSync(fd, { bigint: true })
      if (parent.dev !== saved.parent.dev || parent.ino !== saved.parent.ino || parent.dev !== saved.copy.dev) return
      const root = `/proc/self/fd/${fd}`, path = `${root}/${saved.name}`
      if (lstatSync(`${root}/.keep`, { throwIfNoEntry: false })) return
      if (unchangedPrivateFile(path, saved.copy, true)) unlinkSync(path)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    finally { closeSync(fd) }
  }
  releaseCommittedToolCopies(manifest) {
    if (!this.#toolCopies.size || manifest?.executionId !== this.command.executionId || manifest.snapshotDigest !== this.command.snapshotDigest) return
    const receipt = this.read('receipt')
    if (receipt?.state !== 'RESULT_COMMITTED' || !['ARCHIVING', 'COMPLETE'].includes(receipt.phase)
        || receipt.executionId !== manifest.executionId || receipt.snapshotDigest !== manifest.snapshotDigest
        || !receipt.manifestId || !skillSha(receipt.resultDigest) || receipt.localResultDigest !== skillDigest(manifest)) return
    const inputs = resolve(this.directory, 'inputs'), copies = resolve(inputs, '.tool-results'), outputs = resolve(this.directory, 'outputs')
    privateDirectory(outputs)
    for (const artifact of manifest.result.artifacts) {
      const name = artifact.outputId, saved = this.#toolCopies.get(name)
      if (!saved || saved.sha256 !== artifact.sha256 || String(saved.copy.size) !== String(artifact.byteLength) || saved.copy.size !== saved.blob.size) continue
      if (!unchangedPrivateFile(resolve(outputs, name), saved.blob)) continue
      if (saved.parent) this.#releaseDraft(saved)
      else {
        privateDirectory(inputs); privateDirectory(copies)
        const path = resolve(copies, name)
        if (!unchangedPrivateFile(path, saved.copy)) continue
        unlinkSync(path)
      }
      this.#toolCopies.delete(name)
    }
  }
  verifyToolFile(name, expected) {
    if (!skillId(name) || expected?.outputId !== name) fail('SKILL_STORE_KEY_INVALID')
    const directory = resolve(this.directory, 'inputs', '.tool-results')
    privateDirectory(directory)
    verifyPrivateBlob(resolve(directory, name), expected)
  }
  readBlob(name, expected) {
    if (!skillId(name)) fail('SKILL_STORE_KEY_INVALID')
    privateDirectory(resolve(this.directory, 'outputs'))
    const bytes = readPrivate(resolve(this.directory, 'outputs', name))
    if (expected && (skillHash(bytes) !== expected.sha256 || String(bytes.length) !== String(expected.byteLength))) fail('SKILL_RESULT_BYTES_CHANGED')
    return bytes
  }
  verifyBlob(name, expected) {
    if (!skillId(name)) fail('SKILL_STORE_KEY_INVALID')
    const directory = resolve(this.directory, 'outputs'); privateDirectory(directory)
    return verifyPrivateBlob(resolve(directory, name), expected)
  }
  async materializeInput(input, openStream, checkActive) {
    if (!skillId(input?.inputRef) || !this.command.inputRefs.includes(input.inputRef)) fail('SKILL_INPUT_SNAPSHOT_INVALID')
    return this.#materialize('inputs',input.inputRef,input,openStream,checkActive)
  }
  async materializeOutput(artifact, openStream, checkActive) {
    if (!skillId(artifact.outputId) || !skillSha(artifact.sha256)) fail('SKILL_STORE_KEY_INVALID')
    await this.#materialize('outputs',artifact.outputId,artifact,openStream,checkActive)
  }
  async #materialize(area, name, input, openStream, checkActive) {
    const directory = resolve(this.directory, area); privateDirectory(directory)
    const target = resolve(directory, name)
    checkActive()
    if (existsSync(target)) { verifyPrivateBlob(target, input); return { ...input, path: target } }
    // Partial downloads stay outside the mounted input view and never become
    // input facts. No whole-file Buffer or file-size admission limit is needed.
    const temporary = resolve(this.directory, `input-${randomUUID()}`)
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400)
    try {
      const hash = createHash('sha256'); let length = 0n
      for await (const chunk of await openStream()) {
        checkActive(); length += BigInt(chunk.byteLength)
        if (length > BigInt(input.byteLength)) fail('SKILL_INPUT_BYTES_INVALID')
        hash.update(chunk); writeFileSync(fd, chunk)
      }
      checkActive()
      if (String(length) !== String(input.byteLength) || hash.digest('hex') !== input.sha256) fail('SKILL_INPUT_BYTES_INVALID')
      fsyncSync(fd)
      renameSync(temporary, target); syncDirectory(directory)
      return { ...input, path: target }
    } finally {
      closeSync(fd)
      if (existsSync(temporary)) unlinkSync(temporary)
    }
  }
  writeBlob(name, bytes) {
    if (!skillId(name) || !Buffer.isBuffer(bytes)) fail('SKILL_STORE_KEY_INVALID')
    privateDirectory(resolve(this.directory, 'outputs'))
    const path = resolve(this.directory, 'outputs', name)
    if (existsSync(path)) { if (!readPrivate(path).equals(bytes)) fail('SKILL_RESULT_BYTES_CHANGED'); return }
    writePrivate(path, bytes); syncDirectory(resolve(this.directory, 'outputs'))
  }
  loadResult() {
    const result = this.read('result')
    if (!result) return null
    if (result.schemaVersion !== 1 || result.executionId !== this.command.executionId || result.snapshotDigest !== this.command.snapshotDigest
        || !result.result || !Array.isArray(result.result.artifacts) || !Array.isArray(result.result.inputReceipts)) fail('SKILL_RESULT_BINDING_INVALID')
    for (const artifact of result.result.artifacts) {
      this.verifyBlob(artifact.outputId, artifact)
    }
    return result
  }
  persistNativeResult(result) {
    if (this.command.executionProtocolVersion !== 6 || !result || !Array.isArray(result.artifacts)) fail('SKILL_RESULT_INVALID')
    const outputs = this.command.outputs
    if (outputs.artifactsRequired && !result.artifacts.length || !outputs.multiple && result.artifacts.length > 1) fail('SKILL_RESULT_ARTIFACTS_INVALID')
    if (!outputs.dataSchema && result.data !== null) fail('SKILL_RESULT_DATA_INVALID')
    if (outputs.dataSchema) validateSkillData(outputs.dataSchema, result.data)
    const ids = new Set()
    for (const artifact of result.artifacts) {
      if (!skillId(artifact.outputId) || ids.has(artifact.outputId) || !outputs.mimeTypes.includes(artifact.contentMimeType)) fail('SKILL_RESULT_ARTIFACTS_INVALID')
      ids.add(artifact.outputId); this.verifyBlob(artifact.outputId, artifact)
    }
    validateSkillInputReceipts(result.inputReceipts, this.command.inputRefs, this.read('inputs-snapshot')?.inputs || null, 'native-execution')
    if (!Array.isArray(result.effectDependencies) || result.effectDependencies.length !== 0) fail('SKILL_RESULT_EFFECTS_INVALID')
    const manifest = { schemaVersion: 1, executionId: this.command.executionId, snapshotDigest: this.command.snapshotDigest, result }
    const previous = this.loadResult()
    if (previous && skillDigest(previous) !== skillDigest(manifest)) fail('SKILL_RESULT_CONFLICT')
    if (!previous) this.write('result', manifest)
    return manifest
  }

}

// Only generated after the API confirms the durable operation and delayed wake.
export class EffectSuspended extends Error {
  constructor(nextAt) { super('SKILL_EFFECT_SUSPENDED'); this.nextAt = nextAt }
}

export class SkillEffects {
  constructor({ store, start, report, checkLease, bindingRevision = null, mayStart = () => true, resume = null, now = Date.now }) {
    this.resume = resume; this.now = now
    this.store = store; this.start = start; this.report = report; this.checkLease = checkLease; this.bindingRevision = bindingRevision; this.mayStart = mayStart
  }
  // Only a trusted host adapter can supply callbacks. Never infer an operation
  // from model output or interpret a successful synchronous value as a job.
  async invokeAsync(effectId, request, { submit, lookup }) {
    if (typeof lookup !== 'function') fail('SKILL_EFFECT_INVALID')
    return this.invoke(effectId, request, submit, lookup)
  }
  async suspend(effectId, local) {
    this.checkLease()
    const receipt = await this.report(effectId, { effectDigest: local.effectDigest,
      providerBindingRevision: this.bindingRevision, status: 'ACCEPTED', providerRequestId: local.providerRequestId,
      resultDigest: null, resumeAfterSeconds: local.resumeAfterSeconds })
    if (receipt?.schemaVersion !== 1 || receipt.disposition !== 'KNOWN' || receipt.status !== 'ACCEPTED' ||
        receipt.providerRequestId !== local.providerRequestId || receipt.resultDigest !== null) fail('SKILL_EFFECT_REPORT_UNCONFIRMED')
    throw new EffectSuspended(local.nextAt)
  }
  async invoke(effectId, request, invoke, lookup = null) {
    if (!skillId(effectId) || typeof invoke !== 'function') fail('SKILL_EFFECT_INVALID')
    const effectDigest = skillDigest({ request, bindingRevision: this.bindingRevision })
    const name = `effect-${effectId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${skillHash(effectId).slice(0, 12)}`
    let local = this.store.read(name)
    if (local && (local.effectDigest !== effectDigest || local.bindingRevision !== this.bindingRevision)) fail('SKILL_EFFECT_CONFLICT')
    if (local?.status === 'SUCCEEDED') {
      // Reconfirm persistent server status; never trust a local record as admission.
      this.checkLease()
      const confirmation = await this.report(effectId, { effectDigest, providerBindingRevision: this.bindingRevision, status: 'SUCCEEDED', providerRequestId: local.providerRequestId, resultDigest: local.resultDigest })
      this.confirm(confirmation, local)
      return this.restore(local)
    }
    if (local?.status === 'FAILED' && lookup) return this.persistFailure(effectId, local)
    if (local?.status === 'ACCEPTED') {
      this.checkLease()
      const remote = this.resume?.effects?.[effectId]
      if (!lookup || !this.resume?.allowedWork?.includes('QUERY_EFFECT') || !skillId(local.providerRequestId) ||
          !Number.isSafeInteger(local.nextAt) || !Number.isSafeInteger(local.resumeAfterSeconds) ||
          local.resumeAfterSeconds < 1 || local.resumeAfterSeconds > 86400 || remote?.effectSha256 !== effectDigest ||
          remote.bindingRevision !== this.bindingRevision) fail('SKILL_RESULT_UNKNOWN')
      // Crash before ACK: restore only the receipt. Never call submit again.
      if (remote.status === 'START_RECORDED' && remote.providerRequestId == null) return this.suspend(effectId, local)
      if (remote.status !== 'ACCEPTED' || remote.providerRequestId !== local.providerRequestId ||
          !Number.isSafeInteger(remote.resumeAt)) fail('SKILL_RESULT_UNKNOWN')
      if (remote.resumeAt > this.now()) throw new EffectSuspended(remote.resumeAt)
      let value
      try { value = await lookup(local.providerRequestId) } catch { fail('SKILL_RESULT_UNKNOWN') }
      if (value?.providerRequestId !== local.providerRequestId) fail('SKILL_EFFECT_CONFLICT')
      return this.persistAsync(effectId, name, local, value)
    }
    this.checkLease()
    if (!this.mayStart()) fail('SKILL_RESULT_UNKNOWN')
    const receipt = await this.start(effectId, { effectDigest, providerBindingRevision: this.bindingRevision })
    if (receipt?.schemaVersion !== 1 || receipt.disposition !== 'NEW' || receipt.status !== 'START_RECORDED' || receipt.providerRequestId !== null || receipt.resultDigest !== null || local) fail('SKILL_RESULT_UNKNOWN')
    local = { schemaVersion: 1, effectDigest, bindingRevision: this.bindingRevision, status: 'START_RECORDED', providerRequestId: null, resultDigest: null }
    // This durable write must finish BEFORE any external effect. A crash leaves unknown.
    this.store.write(name, local)
    this.checkLease()
    let value
    try { value = await invoke() } catch (cause) {
      this.store.write(name, { ...local, status: 'UNKNOWN' })
      try { await this.report(effectId, { effectDigest, providerBindingRevision: this.bindingRevision, status: 'UNKNOWN', providerRequestId: null, resultDigest: null }) } catch {}
      throw Object.assign(new Error('SKILL_RESULT_UNKNOWN'), { code: 'SKILL_RESULT_UNKNOWN', stage: 'skill-effect-invoke', cause })
    }
    if (lookup) return this.persistAsync(effectId, name, local, value)
    return this.persistSuccess(effectId, name, local, value)
  }
  async persistAsync(effectId, name, local, value) {
    if (!skillId(value?.providerRequestId)) fail('SKILL_RESULT_UNKNOWN')
    if (value.status === 'PENDING') {
      const delay = value.resumeAfterSeconds
      if (!Number.isSafeInteger(delay) || delay < 1 || delay > 86400) fail('SKILL_RESULT_UNKNOWN')
      const pending = { ...local, status: 'ACCEPTED', providerRequestId: value.providerRequestId,
        resumeAfterSeconds: delay, nextAt: this.now() + delay * 1000 }
      this.store.write(name, pending)
      return this.suspend(effectId, pending)
    }
    if (value.status !== 'SUCCEEDED' && value.status !== 'FAILED') fail('SKILL_RESULT_UNKNOWN')
    if (value.status === 'FAILED') {
      const failure = { ...local, status: 'FAILED', providerRequestId: value.providerRequestId }
      this.store.write(name, failure)
      return this.persistFailure(effectId, failure)
    }
    return this.persistSuccess(effectId, name, local, value)
  }
  async persistFailure(effectId, local) {
    this.checkLease()
    const receipt = await this.report(effectId, { effectDigest: local.effectDigest, providerBindingRevision: this.bindingRevision,
      status: 'FAILED', providerRequestId: local.providerRequestId, resultDigest: null })
    if (receipt?.schemaVersion !== 1 || receipt.disposition !== 'KNOWN' || receipt.status !== 'FAILED' ||
        receipt.providerRequestId !== local.providerRequestId || receipt.resultDigest !== null) fail('SKILL_EFFECT_REPORT_UNCONFIRMED')
    return { status: 'FAILED', providerRequestId: local.providerRequestId }
  }
  async persistSuccess(effectId, name, local, value) {
    const { effectDigest } = local
    // Store actual returned bytes before reporting result or staging any output.
    const encoded = { ...value }
    if (Buffer.isBuffer(value?.bytes)) {
      const blobName = `effect-${skillHash(effectId)}`
      this.store.writeBlob(blobName, value.bytes)
      encoded.bytes = { blobName, sha256: skillHash(value.bytes), byteLength: String(value.bytes.length) }
    }
    const resultDigest = skillDigest(encoded)
    local = { ...local, status: 'SUCCEEDED', providerRequestId: value?.providerRequestId ?? null, resultDigest, value: encoded }
    this.store.write(name, local)
    this.checkLease()
    const confirmation = await this.report(effectId, { effectDigest, providerBindingRevision: this.bindingRevision, status: 'SUCCEEDED', providerRequestId: local.providerRequestId, resultDigest })
    this.confirm(confirmation, local)
    return this.restore(local)
  }
  confirm(receipt, local) {
    if (receipt?.schemaVersion !== 1 || !['KNOWN', 'RECORDED'].includes(receipt.disposition) || receipt.status !== 'SUCCEEDED'
        || receipt.providerRequestId !== local.providerRequestId || receipt.resultDigest !== local.resultDigest) fail('SKILL_EFFECT_REPORT_UNCONFIRMED')
  }
  restore(local) {
    if (!local.value || skillDigest(local.value) !== local.resultDigest) fail('SKILL_EFFECT_RESULT_CHANGED')
    const value = { ...local.value }
    if (value.bytes?.blobName) value.bytes = this.store.readBlob(value.bytes.blobName, value.bytes)
    return value
  }
}

// A team execution can only be taken once. The pending index contains just
// enough to query its receipt after restart, never a fence, grant or material.
export class TeamExecutionJournal {
  constructor(root, subject) {
    this.subject = skillDigest(subject)
    if (!existsSync(root)) {
      const parent = resolve(root, '..')
      privateDirectory(parent)
      try { mkdirSync(root, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
      syncDirectory(parent)
    }
    privateDirectory(root)
    let parent = root
    for (const part of ['team-nodes', this.subject, 'pending']) {
      const path = resolve(parent, part)
      try { mkdirSync(path, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
      privateDirectory(path); syncDirectory(parent)
      if (part === 'pending') this.pending = path
      else this.directory = path
      parent = path
    }
  }
  key(command) { return skillDigest([this.subject, command.executionId]) }
  claim(command) {
    privateDirectory(this.directory)
    const path = resolve(this.directory, this.key(command)), hash = skillDigest(command)
    try { writePrivate(path, Buffer.from(hash)) }
    catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (readPrivate(path, 64).toString() !== hash) fail('SKILL_TEAM_CONFLICT')
      return false
    }
    syncDirectory(this.directory)
    return true
  }
  inputs() {
    privateDirectory(this.directory)
    return mkdtempSync(resolve(this.directory, 'inputs-'))
  }
  mount(directory, ref, bytes) {
    privateDirectory(directory)
    if (!skillId(ref.refId)) fail('SKILL_TEAM_CONFLICT')
    const path = resolve(directory, ref.refId)
    writePrivate(path, bytes); verifyPrivateBlob(path, ref)
  }
  remember(command, binding) {
    privateDirectory(this.pending)
    const temp = resolve(this.directory, `intent-${randomUUID()}`)
    writePrivate(temp, Buffer.from(skillCanonicalJson({ command, binding })))
    renameSync(temp, resolve(this.pending, this.key(command)))
    syncDirectory(this.pending)
  }
  unresolved(command = null) {
    privateDirectory(this.pending)
    const names = command ? [this.key(command)] : readdirSync(this.pending)
    return names.flatMap(name => {
      if (!skillSha(name)) fail('SKILL_TEAM_CONFLICT')
      let record
      try { record = parseSkillJson(readPrivate(resolve(this.pending, name))) }
      catch (error) { if (error.code === 'ENOENT') return []; throw error }
      if (name !== this.key(record.command) || readPrivate(resolve(this.directory, name), 64).toString() !== skillDigest(record.command)) fail('SKILL_TEAM_CONFLICT')
      return record
    })
  }
  settled(command) {
    privateDirectory(this.pending)
    try { unlinkSync(resolve(this.pending, this.key(command))) } catch (e) { if (e.code !== 'ENOENT') throw e }
    syncDirectory(this.pending)
  }
}
