// Customer-owned per-installation configuration. No Provider protocol or global
// environment lookup; only packages already authorized for this execution enter.
import { constants, openSync, closeSync, readFileSync, fstatSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { parseSkillJson } from './skill-manifest.mjs'
import { skillDigest, NATIVE_SKILL_SCRIPT_POLICY } from './skill-executor.mjs'
const fail = code => { throw Object.assign(new Error(code), { code }) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const scopeKeys = ['tenantId', 'ownerJiacn', 'clientId', 'agentId']
export { NATIVE_SKILL_SCRIPT_POLICY }
// Hosted retrieval is an explicit installation permission, not shell egress.
export function nativeSkillWebSearch(value = 'disabled') {
  if (!['disabled', 'live'].includes(value)) fail('NATIVE_SKILL_WEB_SEARCH_INVALID')
  return value
}
export function nativeSkillOrigins(values) {
  if (!Array.isArray(values)) fail('NATIVE_SKILL_NETWORK_INVALID')
  const origins = values.map(value => {
    let url; try { url = new URL(value) } catch { fail('NATIVE_SKILL_NETWORK_INVALID') }
    if (typeof value !== 'string' || url.protocol !== 'https:' || url.origin !== value || url.username || url.password) fail('NATIVE_SKILL_NETWORK_INVALID')
    return value
  })
  return Object.freeze([...new Set(origins)].sort())
}
// Optional operator directory supports managed subjects without rewriting their
// immutable hosting templates. Explicit per-profile files retain precedence.
export function nativeSkillConfigurationPath(directory, scope) {
  return resolve(directory, `${skillDigest(scopeKeys.map(key => scope[key]))}.json`)
}
export function readNativeSkillSubjectConfig({ file, scope, directory = process.env.CYF_NATIVE_SKILL_CONFIG_DIR }) {
  const derived = !file && Boolean(directory)
  if (derived) {
    try {
      if (!isAbsolute(directory) || realpathSync(directory) !== resolve(directory)) fail('NATIVE_SKILL_CONFIG_UNSAFE')
    } catch (error) {
      if (typeof error?.code === 'string' && /^E[A-Z]+$/.test(error.code)) fail('NATIVE_SKILL_CONFIG_UNAVAILABLE')
      throw error
    }
    file = nativeSkillConfigurationPath(directory, scope)
  }
  if (!file) return null
  let config
  try {
    if (!isAbsolute(file) || realpathSync(file) !== resolve(file)) fail('NATIVE_SKILL_CONFIG_UNSAFE')
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = fstatSync(fd, { bigint: true })
      if (!before.isFile() || before.uid !== BigInt(process.geteuid()) || (before.mode & 0o777n) !== 0o600n) fail('NATIVE_SKILL_CONFIG_UNSAFE')
      config = parseSkillJson(readFileSync(fd))
      const after = fstatSync(fd, { bigint: true })
      if (['size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key])) fail('NATIVE_SKILL_CONFIG_CHANGED')
    } finally { closeSync(fd) }
  } catch (error) {
    // A configured file can disappear or become unreadable during customer
    // maintenance. Scope that I/O failure to this execution, not the whole poll.
    if (derived && error.code === 'ENOENT') return null
    if (typeof error?.code === 'string' && /^E[A-Z]+$/.test(error.code)) fail('NATIVE_SKILL_CONFIG_UNAVAILABLE')
    throw error
  }
  if (!object(config) || config.schemaVersion !== 1 || !object(config.scope) || !object(config.installations)
      || scopeKeys.some(key => typeof scope?.[key] !== 'string' || config.scope[key] !== scope[key])) fail('NATIVE_SKILL_CONFIG_SCOPE_MISMATCH')
  return config
}
export function loadNativeSkillConfiguration(options) {
  const { command, entries } = options
  if (command.toolPolicyRef !== NATIVE_SKILL_SCRIPT_POLICY || !entries.length) return Object.freeze([])
  return resolveNativeSkillConfiguration(command, entries, readNativeSkillSubjectConfig(options))
}
// Shared read-only projection of exactly the selected installed descriptors. The
// caller supplies entries from the current SkillRegistry fence; no command or
// execution identity is fabricated for registration-time cost measurement.
// This returns private configuration, not a report payload or execution grant.
export function resolvePreparedNativeSkillConfiguration(entries, config) {
  if (!config || !entries.length) return Object.freeze([])
  const selected = entries.flatMap(({ descriptor }) => {
    const entry = config.installations[descriptor.skillInstallationId]
    if (entry === undefined) return []
    if (!object(entry) || !object(entry.configuration)) fail('NATIVE_SKILL_CONFIG_INVALID')
    const configuration = structuredClone(entry.configuration), networkOrigins = nativeSkillOrigins(entry.networkOrigins || [])
    const webSearch = nativeSkillWebSearch(entry.webSearch)
    const searchPermission = webSearch === 'live' ? { webSearch } : {}
    return [{ skillKey: descriptor.skillKey, skillInstallationId: descriptor.skillInstallationId, configuration, networkOrigins, ...searchPermission,
      digest: skillDigest({ configuration, networkOrigins, ...searchPermission }) }]
  })
  return Object.freeze(selected.map(Object.freeze))
}
export function resolveNativeSkillConfiguration(command, entries, config) {
  if (!config || command.toolPolicyRef !== NATIVE_SKILL_SCRIPT_POLICY || !entries.length) return Object.freeze([])
  // Execution remains separately authorized. A successful preparation read must
  // never substitute for this exact immutable command/package check.
  for (const { descriptor } of entries) {
    const commandSkill = command.skills.find(item => item.executionBinding.skillInstallationId === descriptor.skillInstallationId)
    if (!commandSkill || commandSkill.skill.key !== descriptor.skillKey || commandSkill.skill.packageSha256 !== descriptor.packageSha256) fail('NATIVE_SKILL_CONFIG_BINDING_INVALID')
  }
  return resolvePreparedNativeSkillConfiguration(entries, config)
}

// Explicit, customer-owned complete scopes. An installation catalogue is NOT a
// composition plan: never enumerate subsets or union independently measured costs.
// Missing/withdrawn installed bindings remove the entire affected scope.
export function resolvePreparedPricingScopes(config, preparedEntries) {
  if (!config || !Object.hasOwn(config, 'pricingScopes')) return []
  if (!Array.isArray(config.pricingScopes) || config.pricingScopes.length > 32) fail('NATIVE_PRICING_SCOPE_INVALID')
  const entries = new Map(preparedEntries.map(entry => [entry.descriptor.skillInstallationId, entry]))
  return config.pricingScopes.flatMap(scope => {
    if (!object(scope) || Object.keys(scope).length !== 1 || !Array.isArray(scope.slots)
        || scope.slots.length < 2 || scope.slots.length > 128) fail('NATIVE_PRICING_SCOPE_INVALID')
    const seen = new Set(); let available = true
    const slots = scope.slots.map((slot, index) => {
      const keys = ['skillInstallationId', 'capabilityId', 'capabilityVersion', 'specSha', 'dependsOn']
      if (!object(slot) || Object.keys(slot).length !== keys.length || keys.some(key => !Object.hasOwn(slot,key))
          || ['skillInstallationId','capabilityId','capabilityVersion'].some(key => typeof slot[key] !== 'string' || !slot[key] || slot[key].trim() !== slot[key])
          || !/^[a-f0-9]{64}$/.test(slot.specSha || '') || seen.has(slot.skillInstallationId)
          || !Array.isArray(slot.dependsOn) || slot.dependsOn.length > index
          || slot.dependsOn.some(value => typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || Number(value) >= index)
          || new Set(slot.dependsOn).size !== slot.dependsOn.length) fail('NATIVE_PRICING_SCOPE_INVALID')
      seen.add(slot.skillInstallationId)
      const entry = entries.get(slot.skillInstallationId)
      const binding = entry?.descriptor.quoteSpecBindings?.find(b => b.capabilityId === slot.capabilityId
        && b.capabilityVersion === slot.capabilityVersion && b.specSha === slot.specSha)
      if (!binding) available = false
      return { descriptor: entry?.descriptor, binding, dependsOn: [...slot.dependsOn] }
    })
    return available ? [{ slots, entries: scope.slots.map(slot => entries.get(slot.skillInstallationId)) }] : []
  })
}
