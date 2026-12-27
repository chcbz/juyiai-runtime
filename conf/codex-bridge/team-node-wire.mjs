/** team-node-1 is separate from (and must never be parsed as) a v6 command. */
import { nativePositiveLong } from './conversation-native.mjs'
import { skillDigest, skillHash, skillId, skillSha } from './skill-executor.mjs'
import { parseStrictJson } from './api-envelope.mjs'

export const protocol = 'team-node-1'
export function requireTeam(ok, code = 'SKILL_TEAM_WIRE_INVALID') {
  if (!ok) throw Object.assign(new Error(code), { code })
}
export const exact = (obj, fields) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj, k))
const decimal = v => v === '0' || nativePositiveLong(v)
const key = v => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(v)
const ordered = (list, get = v => v) => Array.isArray(list) && list.every((v, i) => !i || get(list[i-1]) < get(v))
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const text = v => typeof v === 'string' && v.isWellFormed() && v.trim() && !v.includes('\0')
export const utf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)

export function teamCanonical(value) {
  if (Array.isArray(value)) return `[${value.map(teamCanonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort(compare)
    .map(k => `${teamCanonical(k)}:${teamCanonical(value[k])}`).join(',')}}`
  if (typeof value === 'string') {
    requireTeam(value.isWellFormed())
    return '"' + value.replace(/["\\\u0000-\u001f]/g, c => c === '"' || c === '\\' ? '\\' + c :
      '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '"'
  }
  requireTeam(typeof value === 'boolean' || Number.isSafeInteger(value))
  return JSON.stringify(value)
}
export const teamDigest = value => skillHash(teamCanonical(value))
export function validateTeamCommand(c, actor) {
  const ids = ['commandId', 'messageId', 'executionId', 'runId', 'actorAgentId']
  requireTeam(exact(c, ['schema', ...ids]) && c.schema === protocol && ids.every(k => skillId(c[k])) && c.actorAgentId === actor)
  return c
}

export function validateContext(c, command, fence) {
  requireTeam(exact(c, ['schema','template','kind','workItemId','nodeId','actorAgentId','generation','attemptNo',
    'workEpoch','nativeEpoch','bindingDigest','inputDigest','inputManifest','outputPorts','expiresAtMs','retained','decisionDigest']) &&
    c.schema === protocol && c.actorAgentId === command.actorAgentId && skillId(c.workItemId) && key(c.nodeId) &&
    typeof c.template === 'string' && /^[a-z][a-z0-9_-]{0,39}:[1-9][0-9]{0,8}$/.test(c.template) &&
    ['WORK','FINAL'].includes(c.kind) && nativePositiveLong(c.generation) && Number.isSafeInteger(c.attemptNo) && c.attemptNo > 0 &&
    nativePositiveLong(c.workEpoch) && c.nativeEpoch === fence.version && skillSha(c.bindingDigest) && skillSha(c.decisionDigest) &&
    nativePositiveLong(c.expiresAtMs) && BigInt(c.expiresAtMs) > Date.now() &&
    ordered(c.outputPorts) && c.outputPorts.length && c.outputPorts.every(key) && ordered(c.retained, r => r.port) &&
    ordered(c.inputManifest, r => r.refId) && c.inputManifest.length && c.inputDigest === teamDigest(c.inputManifest))
  const retained = new Map()
  let decisions = 0
  for (const r of c.inputManifest) {
    requireTeam(exact(r, ['refId','kind','version','sha256','byteLength']) && skillId(r.refId) && skillSha(r.sha256) &&
      decimal(r.version) && nativePositiveLong(r.byteLength) && BigInt(r.byteLength) <= 32768n &&
      ['SOURCE','UPSTREAM','DECISION','RETAINED','REQUIREMENT','INSTRUCTION'].includes(r.kind))
    if (r.kind === 'RETAINED') retained.set(r.refId, r)
    if (r.kind === 'DECISION') decisions++
  }
  requireTeam(c.kind === 'FINAL' || (!decisions && !retained.size && !c.inputManifest.some(r => r.kind === 'UPSTREAM')))
  requireTeam(decisions <= 1 && (decisions || c.decisionDigest === teamDigest([])))
  for (const r of c.retained) {
    requireTeam(exact(r, ['port','deliveryId','refId','version','sha256','byteLength']) && skillId(r.deliveryId) &&
      key(r.port) && !c.outputPorts.includes(r.port) && retained.has(r.refId) &&
      ['version','sha256','byteLength'].every(k => retained.get(r.refId)[k] === r[k]))
    retained.delete(r.refId)
  }
  requireTeam(!retained.size)
  return { bindingDigest: c.bindingDigest, workEpoch: c.workEpoch, nativeEpoch: c.nativeEpoch }
}

export function validateSnapshot(s, command, fence, context) {
  requireTeam(exact(s, ['schemaVersion','executionId','leaseVersion','snapshotSha256','inputs','noReferencedMaterials']) &&
    s.schemaVersion === 6 && s.executionId === command.executionId && s.leaseVersion === fence.version &&
    s.snapshotSha256 === context.inputDigest && s.noReferencedMaterials === false && Array.isArray(s.inputs) &&
    s.inputs.length === context.inputManifest.length)
  const refs = new Map(context.inputManifest.map(r => [r.refId, r]))
  for (const input of s.inputs) {
    const r = refs.get(input?.inputRef)
    requireTeam(r && exact(input, ['inputRef','sourceKind','sourceIdentity','contentMimeType','byteLength','sha256']) &&
      input.sourceKind === r.kind && exact(input.sourceIdentity, ['version']) && input.sourceIdentity.version === r.version &&
      ['text/plain','text/markdown','application/json'].includes(input.contentMimeType) &&
      input.byteLength === r.byteLength && input.sha256 === r.sha256)
    refs.delete(r.refId)
  }
}

function sources(c, row, decision) {
  return key(row.fieldId) && ordered(row.sourceRefIds) && row.sourceRefIds.length && row.sourceRefIds.every(id =>
    c.inputManifest.some(r => r.refId === id && (!decision || r.kind === 'UPSTREAM')))
}
export function validateMaterial(c, ref, bytes) {
  requireTeam(String(bytes.length) === ref.byteLength && skillHash(bytes) === ref.sha256)
  const data = utf8(bytes)
  requireTeam(text(data))
  if (ref.kind !== 'DECISION') return
  const rows = parseStrictJson(data, { integerTokensOnly: true })
  requireTeam(ordered(rows, r => r.fieldId) && rows.length && teamDigest(rows) === c.decisionDigest && rows.every(r =>
    exact(r, ['fieldId','value','sourceRefIds']) && sources(c, r, true) && text(r.value) && [...r.value].length <= 256))
}

export function validateAdmission(a, c) {
  requireTeam(exact(a, ['admissionId','limits','expiresAtMs']) && skillId(a.admissionId) && nativePositiveLong(a.expiresAtMs) &&
    BigInt(a.expiresAtMs) <= BigInt(c.expiresAtMs) && BigInt(a.expiresAtMs) > Date.now())
  const l = a.limits
  requireTeam(exact(l, ['maxInputBytes','maxOutputBytes','maxCostUnits','maxDurationMs']) &&
    nativePositiveLong(l.maxInputBytes) && nativePositiveLong(l.maxOutputBytes) && decimal(l.maxCostUnits) &&
    nativePositiveLong(l.maxDurationMs) && c.inputManifest.reduce((n, r) => n + BigInt(r.byteLength), 0n) <= BigInt(l.maxInputBytes))
}

export function prepareResult(c, admission, result, fence) {
  requireTeam(exact(result, ['outputs','fieldMap']) && exact(result.outputs, c.outputPorts) &&
    ordered(result.fieldMap, r => r.fieldId) && result.fieldMap.every(r => exact(r, ['fieldId','sourceRefIds','decision','reason']) &&
      sources(c, r, false) && ['KEEP','REPLACE','OMIT'].includes(r.decision) && text(r.reason)))
  const files = []
  function add(filename, mime, content) {
    requireTeam(text(content))
    const bytes = Buffer.from(content)
    requireTeam(bytes.length <= 32768)
    const outputId = `output_${teamDigest({ admissionId: admission.admissionId, bindingDigest: c.bindingDigest, filename })}`
    const artifact = { outputId, sha256: skillHash(bytes), byteLength: String(bytes.length) }
    files.push({ filename, mime, bytes, artifact })
    return artifact
  }
  const outputs = c.outputPorts.map(port => {
    const value = result.outputs[port]
    const json = Array.isArray(value)
    return { port, ...add(`${port}.${json ? 'json' : 'txt'}`, json ? 'application/json' : 'text/plain', json ? teamCanonical(value) : value) }
  })
  const evidence = { admissionId: admission.admissionId, bindingDigest: c.bindingDigest, inputDigest: c.inputDigest,
    usedRefs: c.inputManifest, decisionDigest: c.decisionDigest, outputs, fieldMap: result.fieldMap }
  add('team-evidence-v1.json', 'application/json', teamCanonical(evidence))
  requireTeam(files.reduce((n, f) => n + BigInt(f.bytes.length), 0n) <= BigInt(admission.limits.maxOutputBytes))
  const inputReceipts = c.inputManifest.map(r => ({ inputRef: r.refId, carrier: 'local-file', delivery: 'DELIVERED', sha256: r.sha256 }))
  const artifacts = files.map(f => f.artifact)
  const data = null, effectDependencies = []
  // Native result-commits uses the original schema-2 preimage (numeric byteLength), NOT team canonical JSON.
  const digest = skillDigest({ schemaVersion: 2, data, effectDependencies, inputReceipts,
    artifacts: artifacts.map(a => ({ ...a, byteLength: Number(a.byteLength) })) })
  return { files, digest, manifestId: `manifest_${digest}`, payload: {
    fence, snapshotSha256: c.inputDigest, data, artifacts, inputReceipts, effectDependencies } }
}
