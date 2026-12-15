import { skillDigest } from './skill-executor.mjs'
// RB-03/08/10: enforce the authorized filesystem view, not task orchestration.
// Toolchain files are explicitly pinned by the caller; never bind host /usr,
// /etc, a main HOME, or the trusted execution store into the engine namespace.
import { BUSINESS_API_SOCKET } from './execution-business-api.mjs'
import { spawnSync } from 'node:child_process'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, dirname, resolve, sep } from 'node:path'
import { canonicalSha256 } from './chat-runtime.mjs'
import { skillPackageTreeDigest } from './skill-manifest.mjs'
import { nativeSkillOrigins, nativeSkillWebSearch } from './native-skill-config.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const within = (root, path) => path === root || path.startsWith(`${root}${sep}`)
const overlaps = (a, b) => within(a, b) || within(b, a)
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const safeDirectory = (path, privateOnly = true) => {
  if (typeof path !== 'string' || resolve(path) !== path || realpathSync(path) !== path) fail('NATIVE_EXECUTION_DIRECTORY_UNSAFE')
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.geteuid() || (privateOnly ? (stat.mode & 0o777) !== 0o700 : (stat.mode & 0o022) !== 0)) fail('NATIVE_EXECUTION_DIRECTORY_UNSAFE')
  return path
}
const directoryIdentity = path => { const stat = lstatSync(path, { bigint: true }); return { path, dev: String(stat.dev), ino: String(stat.ino) } }
const fileDigest = path => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = fstatSync(fd, { bigint: true }); const bytes = readFileSync(fd); const after = fstatSync(fd, { bigint: true }); const current = lstatSync(path, { bigint: true })
    if (![after, current].every(stat => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid'].every(key => stat[key] === before[key]))) fail('NATIVE_EXECUTION_TOOLCHAIN_DRIFT')
    return createHash('sha256').update(bytes).digest('hex')
  } finally { closeSync(fd) }
}
// Same integrity rule as the app-server executable: only a process-local,
// frozen, SHA-verified manifest can reuse hashes. Recheck files AND ancestors
// synchronously before every use; ctime prevents restored-mtime substitutions.
const verifiedToolchains = new WeakMap()
// Installed images contain exactly the pinned file view. Unlike the former
// dynamic grouping heuristic, this is a fixed installation layout, not a plan
// rediscovered for each host directory. Extra entries are never granted.
const imageDirectory = path => {
  if (typeof path !== 'string' || resolve(path) !== path || realpathSync(path) !== path) fail('NATIVE_TOOLCHAIN_IMAGE_UNSAFE')
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || ![0, process.geteuid()].includes(stat.uid) || stat.mode & 0o022) fail('NATIVE_TOOLCHAIN_IMAGE_UNSAFE')
  return path
}
const validateToolchainImage = toolchain => {
  if (!toolchain.imageRoot) return
  const root = imageDirectory(toolchain.imageRoot)
  const expected = new Set(), directories = new Set()
  for (const file of toolchain.files) {
    if (file.sourcePath !== `${root}${file.sandboxPath}`) fail('NATIVE_TOOLCHAIN_IMAGE_MAPPING_INVALID')
    expected.add(file.sourcePath)
    for (let path = dirname(file.sourcePath); path !== root; path = dirname(path)) directories.add(path)
  }
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name)
      if (entry.isDirectory() && directories.delete(path)) walk(path)
      else if (!entry.isFile() || !expected.delete(path)) fail('NATIVE_TOOLCHAIN_IMAGE_CLOSURE_INVALID')
    }
  }
  walk(root)
  if (expected.size || directories.size) fail('NATIVE_TOOLCHAIN_IMAGE_CLOSURE_INVALID')
}
const toolchainState = toolchain => {
  const paths = new Set()
  for (const file of toolchain.files) {
    paths.add(file.sourcePath)
    for (let cursor = dirname(file.sourcePath); ; cursor = dirname(cursor)) {
      if (paths.has(cursor)) break
      paths.add(cursor)
      const stat = lstatSync(cursor)
      if (cursor === '/' || (stat.uid === process.geteuid() && (stat.mode & 0o077) === 0)) break
    }
  }
  return [...paths].sort().map(path => {
    const stat = lstatSync(path, { bigint: true })
    return [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.uid, stat.gid]
  })
}
const sameState = (left, right) => left.length === right.length && left.every((row, i) =>
  row.length === right[i].length && row.every((value, k) => value === right[i][k]))
// Only a frozen, fully attested handle has a proof. Its ancestor boundary can
// change only if a checked path changes. Re-stat every entry, without rebuilding
// the path set, sorting or serializing two copies on the execution thread.
const matchesRow = (row, s) => s.dev === row[1] && s.ino === row[2] && s.size === row[3] && s.mtimeNs === row[4] &&
  s.ctimeNs === row[5] && s.mode === row[6] && s.uid === row[7] && s.gid === row[8]
const stillVerified = toolchain => {
  const proof = verifiedToolchains.get(toolchain)
  if (!proof) return false
  for (const row of proof) {
    const s = lstatSync(row[0], { bigint: true })
    if (!matchesRow(row, s)) return false
  }
  return true
}
const freezeToolchain = value => Object.freeze({ shell: value.shell, ...(value.imageRoot ? { imageRoot: value.imageRoot } : {}), files: Object.freeze(value.files.map(file => Object.freeze({ ...file }))) })

export const validateNativeExecutionToolchain = toolchain => {
  if (!object(toolchain) || !Array.isArray(toolchain.files) || !toolchain.files.length || !['/bin/bash', '/bin/sh'].includes(toolchain.shell)) fail('NATIVE_EXECUTION_TOOLCHAIN_REQUIRED')
  let before
  try {
    if (stillVerified(toolchain)) return toolchain
    before = toolchainState(toolchain)
  } catch { /* Original validation below supplies the precise failure. */ }
  const targets = new Set()
  const files = toolchain.files.map(file => {
    if (!object(file) || typeof file.sourcePath !== 'string' || resolve(file.sourcePath) !== file.sourcePath || realpathSync(file.sourcePath) !== file.sourcePath || !hash(file.sha256)
        || typeof file.sandboxPath !== 'string' || resolve(file.sandboxPath) !== file.sandboxPath
        || !/^\/(?:bin|usr\/bin|lib|lib64|usr\/lib|usr\/lib64)\/[A-Za-z0-9_+./-]+$/.test(file.sandboxPath)
        || targets.has(file.sandboxPath)) fail('NATIVE_EXECUTION_TOOLCHAIN_INVALID')
    const stat = lstatSync(file.sourcePath)
    if (!stat.isFile() || stat.isSymbolicLink() || ![0, process.geteuid()].includes(stat.uid) || stat.mode & 0o022 || stat.mode & 0o6000) fail('NATIVE_EXECUTION_TOOLCHAIN_UNSAFE')
    // A protected file under a replaceable directory is not a pinned tool.
    let cursor = dirname(file.sourcePath)
    while (true) {
      const parent = lstatSync(cursor)
      if (!parent.isDirectory() || ![0, process.geteuid()].includes(parent.uid) || parent.mode & 0o022) fail('NATIVE_EXECUTION_TOOLCHAIN_UNSAFE')
      if (parent.uid === process.geteuid() && (parent.mode & 0o077) === 0) break
      const next = dirname(cursor); if (next === cursor) break; cursor = next
    }
    if (fileDigest(file.sourcePath) !== file.sha256) fail('NATIVE_EXECUTION_TOOLCHAIN_DRIFT')
    targets.add(file.sandboxPath)
    return Object.freeze({ sourcePath: file.sourcePath, sandboxPath: file.sandboxPath, sha256: file.sha256 })
  }).sort((a, b) => a.sandboxPath.localeCompare(b.sandboxPath))
  if (![toolchain.shell, '/bin/sh'].every(path => targets.has(path))) fail('NATIVE_EXECUTION_TOOLCHAIN_SHELL_REQUIRED')
  for (const path of [toolchain.shell, '/bin/sh']) if (!(lstatSync(files.find(file => file.sandboxPath === path).sourcePath).mode & 0o111)) fail('NATIVE_EXECUTION_TOOLCHAIN_SHELL_REQUIRED')
  const result = Object.freeze({ shell: toolchain.shell, ...(toolchain.imageRoot ? { imageRoot: toolchain.imageRoot } : {}), files: Object.freeze(files) })
  validateToolchainImage(result)
  const after = toolchainState(result)
  if (!before || !sameState(before, after)) fail('NATIVE_EXECUTION_TOOLCHAIN_DRIFT')
  // Profiles share the original frozen image. A deployment/retirement may unlink
  // another hard-link name without changing the mounted bytes. Only the full
  // verifier above (never the quote path) may renew its proof, and only when
  // the original path, inode, mtime, permissions and ownership remain identical.
  renewProof(toolchain, after)
  verifiedToolchains.set(result, after)
  return result
}
function renewProof(toolchain, after) {
  const previous = verifiedToolchains.get(toolchain)
  if (previous && previous.length === after.length && previous.every((row, i) =>
    row.every((value, k) => k === 5 || value === after[i][k]))) verifiedToolchains.set(toolchain, after)
}

// Relative paths survive staging -> canonical app publication. The manifest is
// installation metadata outside the mounted rootfs, never model input.
export const readNativeToolchainImage = directory => {
  const parent = imageDirectory(directory)
  const path = resolve(parent, 'manifest.json')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || ![0, process.geteuid()].includes(stat.uid) || stat.mode & 0o022) fail('NATIVE_TOOLCHAIN_IMAGE_UNSAFE')
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (value.schemaVersion !== 1 || !Array.isArray(value.files)) fail('NATIVE_TOOLCHAIN_IMAGE_INVALID')
  const imageRoot = resolve(parent, 'rootfs')
  return { toolchain: { shell: value.shell, imageRoot, files: value.files.map(file => ({
    sourcePath: `${imageRoot}${file.sandboxPath}`, sandboxPath: file.sandboxPath, sha256: file.sha256
  })) }, documentFailure: value.documentFailure, browserFailure: value.browserFailure }
}

// One initial verification off the WS thread. The synchronous final metadata
// guard has no await gap before granting process-local reuse.
export const validateNativeExecutionToolchainAsync = toolchain => new Promise((resolveJob, reject) => {
  const worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { kind: 'native-toolchain-verify', toolchain } })
  let reply
  worker.once('message', value => { reply = value })
  worker.once('error', reject)
  worker.once('exit', () => {
    try {
      if (!reply?.toolchain) fail(reply?.code || 'NATIVE_EXECUTION_TOOLCHAIN_REQUIRED')
      const result = freezeToolchain(reply.toolchain)
      if (!sameState(reply.verification, toolchainState(result))) fail('NATIVE_EXECUTION_TOOLCHAIN_DRIFT')
      verifiedToolchains.set(result, reply.verification)
      resolveJob(result)
    } catch (error) { reject(error) }
  })
})
if (!isMainThread && workerData?.kind === 'native-toolchain-verify') {
  try {
    const toolchain = validateNativeExecutionToolchain(workerData.toolchain)
    parentPort.postMessage({ toolchain, verification: verifiedToolchains.get(toolchain) })
  } catch (error) { parentPort.postMessage({ code: error.code || 'NATIVE_EXECUTION_TOOLCHAIN_REQUIRED' }) }
}

// Coalesce only handles that were verified and frozen by this process. Never
// attach proof from an untrusted/mutable input or from another installation.
const refreshes = new WeakMap()
export function refreshNativeToolchain(toolchain) {
  if (!verifiedToolchains.has(toolchain)) return validateNativeExecutionToolchainAsync(toolchain)
  if (refreshes.has(toolchain)) return refreshes.get(toolchain)
  const started = performance.now()
  const pending = validateNativeExecutionToolchainAsync(toolchain).then(result => {
    renewProof(toolchain, verifiedToolchains.get(result))
    return result
  }).finally(() => {
    refreshes.delete(toolchain)
    console.info(JSON.stringify({event:'native-toolchain-timing', phase:'worker-recheck', durationMs:performance.now()-started}))
  })
  refreshes.set(toolchain, pending)
  return pending
}

// This asynchronous heartbeat hint never authorizes execution. The launch guard
// still checks every file and ancestor synchronously, including after a worker.
export async function probeNativeToolchain(toolchain) {
  const proof = verifiedToolchains.get(toolchain)
  if (!proof || refreshes.has(toolchain)) return
  for (let i = 0; i < proof.length; i += 32) {
    const batch = proof.slice(i, i + 32)
    const stats = await Promise.all(batch.map(row => lstat(row[0], { bigint: true })))
    if (verifiedToolchains.get(toolchain) !== proof) return
    if (batch.some((row, index) => !matchesRow(row, stats[index]))) {
      await refreshNativeToolchain(toolchain)
      return
    }
  }
}
export function prepareProgramToolchain(toolchain) {
  return stillVerified(toolchain) ? toolchain : refreshNativeToolchain(toolchain)
}

// Public model metadata is operator-owned configuration, never a skill payload.
// Snapshot once per runtime instance; request bindings retain its exact bytes.
export const loadNativeModelCatalog = path => {
  if (!path) return null
  if (typeof path !== 'string' || resolve(path) !== path || realpathSync(path) !== path) fail('NATIVE_MODEL_CATALOG_UNSAFE')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || ![0, process.geteuid()].includes(stat.uid) || stat.mode & 0o022) fail('NATIVE_MODEL_CATALOG_UNSAFE')
    const document = JSON.parse(readFileSync(fd, 'utf8'))
    if (!object(document) || !Array.isArray(document.models) || !document.models.length) fail('NATIVE_MODEL_CATALOG_INVALID')
    const text = `${JSON.stringify(document)}\n`
    return Object.freeze({ text, sha256: createHash('sha256').update(text).digest('hex') })
  } finally { closeSync(fd) }
}

// Explicit opt-in host measurement for the minimal Linux shell toolchain.
// Persist/use the returned manifest, not ldd output as a readiness declaration.
// No Python/Office/browser libraries or network clients are implicitly added.
export const measureMinimalNativeExecutionToolchain = ({ nodeBin } = {}) => {
  const pin = (sourcePath, sandboxPath) => { const source = realpathSync(sourcePath); return { sourcePath: source, sandboxPath, sha256: fileDigest(source) } }
  const files = [pin('/usr/bin/bash', '/bin/bash'), pin('/usr/bin/bash', '/bin/sh'), ...['cat', 'mkdir', 'env', 'cp', 'cmp'].map(name => pin(`/usr/bin/${name}`, `/usr/bin/${name}`))]
  const binaries = ['/usr/bin/bash', '/usr/bin/cat', '/usr/bin/mkdir', '/usr/bin/env', '/usr/bin/cp', '/usr/bin/cmp']
  if (nodeBin !== undefined) {
    // The caller supplies the running runtime's executable, not an arbitrary
    // package binary: ldd must never be applied to skill-controlled code.
    if (typeof nodeBin !== 'string' || resolve(nodeBin) !== nodeBin || realpathSync(nodeBin) !== realpathSync(process.execPath)) fail('NATIVE_EXECUTION_TOOLCHAIN_NODE_INVALID')
    const node = pin(nodeBin, '/usr/bin/node')
    if (!(lstatSync(node.sourcePath).mode & 0o111)) fail('NATIVE_EXECUTION_TOOLCHAIN_NODE_INVALID')
    files.push(node); binaries.push(node.sourcePath)
  }
  validateNativeExecutionToolchain({ shell: '/bin/bash', files })
  // ldd executes only these already-verified OS/runtime binaries, never a skill file.
  const ldd = realpathSync('/usr/bin/ldd')
  validateNativeExecutionToolchain({ shell: '/bin/bash', files: [...files, pin(ldd, '/usr/bin/ldd')] })
  for (const path of binaries) {
    const result = spawnSync(ldd, [path], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C' } })
    if (result.status !== 0 || result.error || result.signal) fail('NATIVE_EXECUTION_TOOLCHAIN_DEPENDENCIES_UNVERIFIED')
    for (const library of result.stdout.match(/\/[^\s()]+/g) || []) if (!files.some(file => file.sandboxPath === library)) files.push(pin(library, library))
  }
  return validateNativeExecutionToolchain({ shell: '/bin/bash', files })
}

// Empty mount targets required by the pinned engine's nested workspace policy.
// They contain no configuration, repository or credential material.
export const NATIVE_NEUTRAL_MOUNT_TARGETS = Object.freeze(['.git', '.codex', '.agents', '.aws'])

// Compatibility evidence about the local launch, not a provider invoice or a coverage verdict.
// Call only with the validated layout. Keep the original per-run layout/command commitment separately.
export function nativeDispatchGroup(binding, {binarySha256, engineVersion, channelNamespace, model, effort, instructionsSha256, toolPolicyRef, coveragePolicyVersion, childRouteSha256}) {
  if ([model, instructionsSha256, toolPolicyRef, engineVersion, binarySha256, channelNamespace, coveragePolicyVersion]
      .some(value => typeof value !== 'string' || !value.trim()) || engineVersion === 'unknown') return null
  // An omitted turn effort is the pinned engine's default policy, not an unknown
  // explicit value. Commit that omission as null (never guess low/medium/high).
  // The engine binary and loaded model catalogue remain in the same commitment.
  if (effort != null && (typeof effort !== 'string' || (effort !== '' && !effort.trim()))) return null
  if (childRouteSha256 !== undefined && !hash(childRouteSha256)) return null
  const routeSha256 = childRouteSha256 === undefined ? skillDigest(['NATIVE_LOCAL_ROUTE_V1', channelNamespace, model])
    : skillDigest(['NATIVE_COMPOSITE_ROUTE_V1', channelNamespace, model, childRouteSha256])
  const toolConfigSha256 = skillDigest(['NATIVE_LOCAL_TOOLS_V1', toolPolicyRef, binding.tools,
    binding.skills.map(x => [x.skillKey,x.packageTreeDigest]), binding.skillConfiguration,
    binding.toolchain.shell, binding.toolchain.files.map(x => [x.sandboxPath,x.sha256]),
    binding.networkAccess,binding.networkOrigins,binding.webSearch ?? null])
  const executionConfigSha256 = skillDigest(['NATIVE_DISPATCH_GROUP_V1',binarySha256,engineVersion,
    routeSha256,toolConfigSha256,effort || null,instructionsSha256,binding.modelCatalogSha256 ?? null,
    binding.sandboxUser,binding.neutralMountTargets,coveragePolicyVersion])
  return {version:'NATIVE_DISPATCH_GROUP_V1', executionConfigSha256,routeSha256,toolConfigSha256}
}

// Common read-only measurement. Raw configuration and paths remain inside the bridge.
// Dispatch separately validates the execution directories and the live authorization callbacks.
const measureNativeConfiguration = ({ skills, skillConfiguration, nativeExecution, toolchain, excludedRoots, verifiedOnly = false }) => {
  if (!Array.isArray(nativeExecution.tools)
      || nativeExecution.tools.some(tool => !object(tool) || tool.type !== 'function' || typeof tool.name !== 'string' || !tool.name.trim() || typeof tool.description !== 'string' || !object(tool.inputSchema))
      || new Set(nativeExecution.tools.map(tool => tool.name)).size !== nativeExecution.tools.length) fail('NATIVE_EXECUTION_BINDING_INVALID')
  if (!Array.isArray(skills)) fail('NATIVE_EXECUTION_SKILLS_INVALID')
  const keys = new Set()
  const packages = skills.map(skill => {
    if (!object(skill) || typeof skill.skillKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skill.skillKey)
        || keys.has(skill.skillKey) || !hash(skill.packageTreeDigest)) fail('NATIVE_EXECUTION_SKILLS_INVALID')
    const packageRoot = safeDirectory(skill.packageRoot, false)
    if (excludedRoots.some(root => overlaps(root, packageRoot))) fail('NATIVE_EXECUTION_DIRECTORY_OVERLAP')
    if (!lstatSync(resolve(packageRoot, 'SKILL.md')).isFile() || skillPackageTreeDigest(packageRoot) !== skill.packageTreeDigest) fail('NATIVE_EXECUTION_SKILL_PACKAGE_CHANGED')
    keys.add(skill.skillKey)
    return Object.freeze({ skillKey: skill.skillKey, packageRoot, packageTreeDigest: skill.packageTreeDigest })
  }).sort((a, b) => a.skillKey.localeCompare(b.skillKey))
  const fixedToolchain = verifiedOnly ? (() => {
    if (!stillVerified(toolchain)) fail('NATIVE_EXECUTION_TOOLCHAIN_DRIFT')
    return toolchain
  })() : validateNativeExecutionToolchain(toolchain)
  if (!Array.isArray(skillConfiguration)) fail('NATIVE_SKILL_CONFIG_INVALID')
  const configured = new Set()
  const configurations = skillConfiguration.map(item => {
    if (!object(item) || !keys.has(item.skillKey) || configured.has(item.skillKey) || !object(item.configuration)) fail('NATIVE_SKILL_CONFIG_BINDING_INVALID')
    configured.add(item.skillKey)
    const networkOrigins = nativeSkillOrigins(item.networkOrigins || [])
    const webSearch = nativeSkillWebSearch(item.webSearch)
    return Object.freeze({ skillKey: item.skillKey, configuration: structuredClone(item.configuration), networkOrigins, ...(webSearch === 'live' ? { webSearch } : {}) })
  }).sort((a, b) => a.skillKey.localeCompare(b.skillKey))
  const businessApi = Boolean(nativeExecution.businessSocket)
  if (businessApi && (packages.length !== 1 || configurations.length)) fail('NATIVE_BUSINESS_SOCKET_BINDING_INVALID')
  const networkOrigins = nativeSkillOrigins(configurations.flatMap(item => item.networkOrigins))
  const networkAccess = nativeExecution.networkAccess === true
  if (networkAccess !== (networkOrigins.length > 0)) fail('NATIVE_SKILL_NETWORK_BINDING_INVALID')
  const binding = Object.freeze({
    sandboxUser: { uid: 65534, gid: 65534 }, neutralMountTargets: NATIVE_NEUTRAL_MOUNT_TARGETS,
    ...(businessApi ? { businessApi: true } : {}), skills: packages, toolchain: fixedToolchain, tools: structuredClone(nativeExecution.tools), networkAccess, networkOrigins,
    ...(nativeExecution.modelCatalogSha256 ? { modelCatalogSha256: nativeExecution.modelCatalogSha256 } : {}),
    ...(configurations.some(item => item.webSearch === 'live') ? { webSearch: 'live' } : {}),
    skillConfiguration: configurations.map(item => ({ skillKey: item.skillKey, digest: canonicalSha256(item) })) })
  return { binding, packages, configurations, fixedToolchain }
}

/** Shared semantic projection of a verified configuration or actual launch layout.
 * No execution authority, completed capture or provider billing identity is implied.
 * The caller supplies normalized output tools from the same adapter, never a quoted profile.
 * Unsupported network/private configuration remains unknown rather than disappearing from the key.
 */
export function nativeCostConfiguration(binding, settings, {profileTools, costResources} = {}) {
  if (!nativeDispatchGroup(binding, settings) || !Array.isArray(profileTools) || !Array.isArray(costResources)
      || !hash(settings.binarySha256) || !hash(settings.instructionsSha256)
      || !['NATIVE_LOCAL_ARTIFACT_TEXT_V1','NATIVE_PINNED_IMAGE_V1'].includes(settings.coveragePolicyVersion)
      || (binding.skills.length && settings.coveragePolicyVersion !== 'NATIVE_LOCAL_ARTIFACT_TEXT_V1' && !hash(settings.childRouteSha256)) || binding.skillConfiguration.length
      || binding.networkAccess || binding.networkOrigins.length || binding.webSearch || binding.businessApi) return null
  return {executionStrategyVersion:settings.toolPolicyRef,contextPolicyId:'native-execution-context-1',
      contextPolicyVersion:skillDigest(['native-execution-context-1',settings.binarySha256,settings.engineVersion,settings.effort || null,
        settings.instructionsSha256,binding.modelCatalogSha256 ?? null]),
      toolPolicyVersion:skillDigest(['native-execution-tools-1',settings.toolPolicyRef,profileTools,binding.skills.map(x=>[x.skillKey,x.packageTreeDigest]),
        binding.toolchain.shell,binding.toolchain.files.map(x=>[x.sandboxPath,x.sha256]),binding.sandboxUser,binding.neutralMountTargets]),
      capturePolicyVersion:settings.coveragePolicyVersion,
      routeRefs:[{kind:'MODEL_RESPONSE',component:'INFERENCE',namespace:settings.channelNamespace,modelOrTool:settings.model,
        normalizationBasis:'RESPONSES_TEXT_TOKENS_V1'},...structuredClone(costResources)]}
}

/** Internal comparison only. No execution identity, authority, price or coverage is issued here. */
export function measureProspectiveNativeGroup({ skills, skillConfiguration, tools, networkAccess, modelCatalogSha256, toolchain, stateRoot, verifiedOnly = false, profileTools, costResources }, settings) {
  // An absent catalogue decision, unknown skill selection or unknown network policy is not a proven empty one.
  if (!Array.isArray(skills) || !Array.isArray(skillConfiguration) || typeof networkAccess !== 'boolean'
      || !(modelCatalogSha256 === null || hash(modelCatalogSha256)) || typeof stateRoot !== 'string' || resolve(stateRoot) !== stateRoot) return null
  const { binding } = measureNativeConfiguration({ skills, skillConfiguration, nativeExecution: { tools, networkAccess, modelCatalogSha256 },
    toolchain, verifiedOnly, excludedRoots: [stateRoot] })
  const group = nativeDispatchGroup(binding, settings)
  if (!verifiedOnly || !group) return group
  // Both commitments derive from the same verified measurement. Normalize only the task-specific
  // output contract. A profile epoch is NOT a dispatch group: never persist it in the actual-use PLAN.
  if (!Array.isArray(profileTools) || (skills.length && settings.coveragePolicyVersion !== 'NATIVE_LOCAL_ARTIFACT_TEXT_V1' && !hash(settings.childRouteSha256)) || skillConfiguration.length || networkAccess) return null
  const baseline = nativeDispatchGroup({...binding,tools:profileTools},settings)
  if (costResources) return nativeCostConfiguration(binding, settings, {profileTools, costResources})
  return {...group,profileSha256:skillDigest([settings.childRouteSha256 ? 'PREPARED_IMAGE_PROFILE_V1' : 'PREPARED_LOCAL_PROFILE_V1',baseline.executionConfigSha256])}
}

export const prepareNativeExecutionLayout = ({ inputDirectory, scratchDirectory, draftsDirectory, skills = [], skillConfiguration = [], nativeExecution, toolchain, stateRoot, sourceHome }) => {
  if (!object(nativeExecution) || typeof nativeExecution.executionId !== 'string' || !nativeExecution.executionId.trim()
      || nativeExecution.executionId.trim() !== nativeExecution.executionId
      || typeof nativeExecution.checkActive !== 'function' || typeof nativeExecution.callTool !== 'function') fail('NATIVE_EXECUTION_BINDING_INVALID')
  nativeExecution.checkActive()
  const input = safeDirectory(inputDirectory); const scratch = safeDirectory(scratchDirectory); const drafts = safeDirectory(draftsDirectory)
  // The trusted store's outputs/ is never a writable mount source (design §5.1).
  if (basename(input) !== 'inputs' || basename(scratch) !== 'scratch' || basename(drafts) !== 'drafts'
      || dirname(input) !== dirname(scratch) || dirname(input) !== dirname(drafts)) fail('NATIVE_EXECUTION_DIRECTORY_MAPPING_INVALID')
  safeDirectory(dirname(input))
  for (const path of [input, scratch, drafts]) if ([stateRoot, sourceHome].some(root => overlaps(resolve(root), path))) fail('NATIVE_EXECUTION_DIRECTORY_OVERLAP')
  const { binding: configuration, packages, configurations, fixedToolchain } = measureNativeConfiguration({
    skills, skillConfiguration, nativeExecution, toolchain, excludedRoots: [input, scratch, drafts, stateRoot] })
  const binding = Object.freeze({ schemaVersion: 1, executionId: nativeExecution.executionId,
    input: directoryIdentity(input), scratch: directoryIdentity(scratch), drafts: directoryIdentity(drafts), ...configuration })
  return Object.freeze({ inputDirectory: input, scratchDirectory: scratch, draftsDirectory: drafts,
    skills: Object.freeze(packages), skillConfiguration: Object.freeze(configurations), toolchain: fixedToolchain, binding, digest: canonicalSha256(binding) })
}

export const NATIVE_PERMISSION_PROFILE = 'native-execution'
export const nativeFilesystemPermissions = Object.freeze({
  '/': 'read', '/workspace': 'write', '/outputs': 'write', '/proc': 'write',
  // procfs cannot contain ordinary metadata directories. Explicit entries avoid
  // Codex 0.164's implicit placeholder mounts here; real Home stays read-only.
  '/proc/.git': 'write', '/proc/.agents': 'write', '/proc/.codex': 'write', '/proc/.aws': 'write'
})
// Native processes already run behind the measured namespace/nft + exact-origin
// proxy boundary. Keep local socket syscalls available: Codex's network=false
// seccomp also rejects shutdown(AF_UNIX), preventing Chromium's own sandbox.
// This setting grants no destinations; layout.networkOrigins remains authoritative.
export const buildNativeExecutionCodexConfig = (readOnlyConfig, { webSearch = 'disabled' } = {}) =>
  readOnlyConfig.replace('web_search = "disabled"', `web_search = "${nativeSkillWebSearch(webSearch)}"`).replace('sandbox_mode = "read-only"', `default_permissions = "${NATIVE_PERMISSION_PROFILE}"`)
  + `\n[permissions.${NATIVE_PERMISSION_PROFILE}]\nfilesystem = { ${Object.entries(nativeFilesystemPermissions).map(([path, mode]) => `${JSON.stringify(path)} = ${JSON.stringify(mode)}`).join(', ')} }\n[permissions.${NATIVE_PERMISSION_PROFILE}.network]\nenabled = true\n`

// CHAT gets file-reading tools, not execution callbacks, skill credentials or outputs.
// Keep the same procfs placeholder workaround as native permissions above;
// regular file writes are restricted to the dedicated temporary directory.
export const CHAT_FILE_PERMISSION_PROFILE = 'chat-files'
export const CHAT_FILE_TOOL_INSTRUCTIONS = 'For authorized LOCAL_FILE carriers, read the supplied paths directly with the available shell and /usr/bin/python3 -I -B. Python already provides docx, openpyxl and pypdf; do not install or discover packages. Use docx.Document, openpyxl.load_workbook(read_only=True), or pypdf.PdfReader as appropriate; extract_text() reads text PDF pages, not scanned images. Inspect multiple needed files in one command when practical. Inputs and conversation state are read-only; temporary files belong under TMPDIR. Do not create deliverables, submit artifacts or execute business actions in CHAT. Report unreadable/encrypted/scanned material limitations instead of inventing content.'
export const buildChatFileCodexConfig = readOnlyConfig =>
  readOnlyConfig.replace('sandbox_mode = "read-only"', `default_permissions = "${CHAT_FILE_PERMISSION_PROFILE}"`)
  + `\n[permissions.${CHAT_FILE_PERMISSION_PROFILE}]\nfilesystem = { "/" = "read", "/tmp/chat-files" = "write", "/proc" = "write", "/proc/.git" = "write", "/proc/.agents" = "write", "/proc/.codex" = "write", "/proc/.aws" = "write" }\n[permissions.${CHAT_FILE_PERMISSION_PROFILE}.network]\nenabled = false\n`

// Shared immutable dependency mounts; no execution state or credentials.
// Only verified installed images grant directory roots. Explicit diagnostic
// file manifests retain their exact file view; no automatic directory grouping.
export const nativeToolchainMountArgs = toolchain => {
  const args = []
  const directories = new Set()
  if (toolchain.imageRoot && verifiedToolchains.has(toolchain)) {
    const roots = [...new Set(toolchain.files.map(file => `/${file.sandboxPath.split('/')[1]}`))].sort()
    return roots.flatMap(path => ['--ro-bind', `${toolchain.imageRoot}${path}`, path])
  }
  for (const file of toolchain.files) {
    const parents = []; let cursor = dirname(file.sandboxPath)
    while (cursor !== '/') { parents.unshift(cursor); cursor = dirname(cursor) }
    for (const path of parents) if (!directories.has(path)) { args.push('--dir', path); directories.add(path) }
    args.push('--ro-bind', file.sourcePath, file.sandboxPath)
  }
  return args
}

// Append to an unshare-all bwrap view. HOME is neutral/read-only; only the
// engine's request state is writable, with config and skill roots overmounted ro.
export const nativeExecutionMountArgs = ({ layout, engineState, neutralDirectory, skillsDirectory, skillConfigurationDirectory, businessSocket }) => {
  // A non-root identity inside the outer user namespace permits the engine's
  // nested tool sandbox to map its own UID without CAP_SETFCAP. The mapping
  // still resolves to this process's host UID; no host account is changed.
  const args = ['--uid', '65534', '--gid', '65534', '--cap-drop', 'ALL', '--dir', '/execution', '--ro-bind', neutralDirectory, '/execution',
    '--dir', '/state', '--dir', '/state/codex-home', '--bind', engineState.codexHome, '/state/codex-home',
    '--ro-bind', resolve(engineState.codexHome, 'config.toml'), '/state/codex-home/config.toml',
    '--dir', '/state/home', '--ro-bind', neutralDirectory, '/state/home',
    '--dir', '/state/codex-home/skills', '--ro-bind', skillsDirectory, '/state/codex-home/skills',
    '--dir', '/workspace', '--bind', layout.scratchDirectory, '/workspace',
    '--dir', '/outputs', '--bind', layout.draftsDirectory, '/outputs']
  if (layout.binding.businessApi) {
    if (!businessSocket || !lstatSync(businessSocket).isSocket()) fail('NATIVE_BUSINESS_SOCKET_BINDING_INVALID')
    args.push('--ro-bind', businessSocket, BUSINESS_API_SOCKET)
  }
  if (engineState.modelCatalogPath) args.push('--ro-bind', engineState.modelCatalogPath, '/state/codex-home/model-catalog.json')
  if (layout.skillConfiguration.length) {
    if (!skillConfigurationDirectory || resolve(skillConfigurationDirectory) !== resolve(engineState.directory, 'skill-config')) fail('NATIVE_SKILL_CONFIG_BINDING_INVALID')
    args.push('--dir', '/skill-config', '--ro-bind', skillConfigurationDirectory, '/skill-config', '--setenv', 'CYF_SKILL_CONFIG_DIR', '/skill-config')
  }
  for (const skill of layout.skills) args.push('--ro-bind', skill.packageRoot, `/state/codex-home/skills/${skill.skillKey}`)
  args.push(...nativeToolchainMountArgs(layout.toolchain))
  if (layout.toolchain.files.some(file => file.sandboxPath === '/usr/bin/python3')) {
    args.push('--setenv', 'LD_LIBRARY_PATH', '/usr/lib:/usr/lib64:/lib:/lib64', '--setenv', 'PYTHONDONTWRITEBYTECODE', '1')
  }
  args.push('--setenv', 'CYF_PROVIDER_USAGE_DIR', '/workspace/.provider-usage', '--setenv', 'TMPDIR', '/workspace', '--setenv', 'PATH', '/runtime/bin:/usr/bin:/bin', '--setenv', 'SHELL', layout.toolchain.shell, '--remount-ro', '/')
  return args
}

export const verifyNativeExecutionConfig = (readback, webSearch = 'disabled', modelCatalog = null) => {
  const config = readback?.config?.config
  const permissions = config?.permissions?.[NATIVE_PERMISSION_PROFILE]
  const filesystem = permissions?.filesystem
  if (config?.web_search !== webSearch
      || (config?.model_catalog_json ?? null) !== (modelCatalog ? '/state/codex-home/model-catalog.json' : null)
      || config?.default_permissions !== NATIVE_PERMISSION_PROFILE || config?.approval_policy !== 'never'
      || permissions?.network?.enabled !== true
      || !filesystem || Object.entries(nativeFilesystemPermissions).some(([path, mode]) => filesystem[path] !== mode)
      || Object.keys(filesystem).some(path => path !== 'glob_scan_max_depth' && !Object.hasOwn(nativeFilesystemPermissions, path))) fail('NATIVE_EXECUTION_CONFIG_READBACK_MISMATCH')
}

export const verifyNativeExecutionSkillCatalog = (result, layout) => {
  const rows = result?.data
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.cwd !== '/execution' || !Array.isArray(rows[0].skills) || !Array.isArray(rows[0].errors) || rows[0].errors.length) fail('NATIVE_EXECUTION_SKILL_DISCOVERY_UNVERIFIED')
  const expected = new Set(layout.skills.map(skill => `/state/codex-home/skills/${skill.skillKey}/SKILL.md`)); const seen = new Set()
  // No system-scope allowlist is implied by the inspection measurement. A
  // delivered engine exposing built-ins needs its own pinned inventory first.
  for (const skill of rows[0].skills) {
    if (!expected.has(skill.path) || skill.enabled !== true || seen.has(skill.path)) fail('NATIVE_EXECUTION_SKILL_DISCOVERY_OUTSIDE_AUTHORIZATION')
    seen.add(skill.path)
  }
  if (seen.size !== expected.size) fail('NATIVE_EXECUTION_SKILL_DISCOVERY_UNVERIFIED')
  return Object.freeze({ measured: true, cwd: '/execution', paths: Object.freeze([...seen].sort()) })
}
