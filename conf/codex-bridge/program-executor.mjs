/** Offline, single-output programs. No catalog, model, account, shell command or host output mount. */
import { spawn } from 'node:child_process'
import { closeSync, openSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { nativeToolchainMountArgs, prepareProgramToolchain, validateNativeExecutionToolchain } from './native-execution-profile.mjs'
import { verifyBwrapIdentity } from './isolated-engine-profile.mjs'
import { NATIVE_PROGRAM_POLICY, skillId, skillDigest, skillHash } from './skill-executor.mjs'
import { validateNativeOutputSnapshot } from './native-output-format.mjs'

const limit = 8 * 1024 * 1024
const failure = () => Object.assign(new Error('NATIVE_EXECUTION_TURN_FAILED'), { code: 'NATIVE_EXECUTION_TURN_FAILED' })
const languages = new Map([
  ['python', ['main.py', '/usr/bin/python3', '-I', '-B']],
  ['node', ['main.mjs', '/usr/bin/node', '--jitless', '--max-old-space-size=128']]
])

// Additional seccomp restrictions inside the private user/pid/net/mount namespaces.
// x86_64 only. Reject x32/compat calls; clone3 returns ENOSYS so libc uses clone
// for interpreter threads. Process creation, sockets, new namespaces and IPC are disabled.
function sandboxFilter() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw failure()
  const instructions = [], ret = value => instructions.push([6, 0, 0, value])
  const load = offset => instructions.push([32, 0, 0, offset])
  const match = nr => instructions.push([21, 0, 1, nr])
  load(4); instructions.push([21, 1, 0, 0xc000003e]); ret(0x80000000)
  load(0); instructions.push([53, 0, 1, 0x40000000]); ret(0x80000000)
  match(435); ret(0x50026)
  for (const nr of [41, 42, 53, 57, 58, 101, 155, 165, 166, 246, 248, 249, 250, 272, 298, 304, 308, 310, 311, 319, 321, 323, 425, 428, 429, 430, 431, 432, 433, 442]) {
    match(nr); ret(0x50001)
  }
  instructions.push([21, 0, 3, 56]); load(16)
  instructions.push([69, 1, 0, 0x10000]); ret(0x50001)
  ret(0x7fff0000)
  const filter = Buffer.alloc(instructions.length * 8)
  instructions.forEach(([code, jt, jf, k], index) => {
    const at = index * 8
    filter.writeUInt16LE(code, at); filter[at + 2] = jt; filter[at + 3] = jf; filter.writeUInt32LE(k, at + 4)
  })
  return filter
}

function collect(args, fd, data, signal) {
  return new Promise((accept, reject) => {
    const child = spawn('/usr/bin/prlimit', args, { cwd: '/', env: { LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore', fd] })
    const parts = []
    let stopped = false, size = 0
    const stop = () => { stopped = true; child.kill('SIGKILL') }
    const timer = setTimeout(stop, 20000)
    signal?.addEventListener('abort', stop, { once: true })
    child.on('error', stop)
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > limit) stop()
      else if (!stopped) parts.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer); signal?.removeEventListener('abort', stop)
      if (code !== 0 || stopped || !size) reject(failure())
      else accept(Buffer.concat(parts, size))
    })
    if (signal?.aborted) stop()
    else child.stdin.end(JSON.stringify(data))
  })
}

export async function executeOffline({ store, command, inputs, signal, checkActive }, profile) {
  const p = command.parameters, interpreter = languages.get(p?.language)
  if (command.toolPolicyRef !== NATIVE_PROGRAM_POLICY || command.scope.kind !== 'TASK' || command.usageMode ||
      !interpreter || p.mode !== 'program' || p.entry !== interpreter[0] || typeof p.text !== 'string' ||
      typeof p.source !== 'string' || !p.source.trim() || Buffer.byteLength(p.source) > 32768 ||
      Object.keys(p).sort().join(',') !== 'entry,language,mode,source,text') throw failure()
  const started = performance.now()
  const prepared = prepareProgramToolchain(profile.nativeToolchain)
  const toolchain = prepared === profile.nativeToolchain ? prepared : validateNativeExecutionToolchain(await prepared)
  checkActive()
  console.info(JSON.stringify({ event: 'native-toolchain-timing', phase: 'program-guard', durationMs: performance.now()-started, refreshed: prepared !== profile.nativeToolchain }))
  verifyBwrapIdentity(profile.bwrap)
  if (!toolchain.files.some(f => f.sandboxPath === interpreter[1])) throw failure()
  const byRef = new Map(inputs.map(input => [input.inputRef, input]))
  const work = mkdtempSync(resolve(store.directory, 'program-'))
  let fd
  try {
    const source = resolve(work, p.entry), filter = resolve(work, 'filter')
    writeFileSync(source, p.source, { mode: 0o400, flag: 'wx' })
    writeFileSync(filter, sandboxFilter(), { mode: 0o400, flag: 'wx' })
    fd = openSync(filter, 'r')
    const args = ['--cpu=12', '--as=805306368', '--core=0', '--nofile=128', '--fsize=0', '--', profile.bwrap.path,
      '--unshare-all', '--die-with-parent', '--new-session', '--uid', '65534', '--gid', '65534', '--cap-drop', 'ALL',
      '--seccomp', '3', '--dir', '/inputs', '--ro-bind', source, `/program/${p.entry}`,
      '--dev-bind', '/dev/null', '/dev/null', '--dev-bind', '/dev/urandom', '/dev/urandom',
      ...nativeToolchainMountArgs(toolchain), '--setenv', 'LD_LIBRARY_PATH', '/usr/lib:/usr/lib64:/lib:/lib64']
    const files = command.inputRefs.map(ref => {
      const input = byRef.get(ref), path = `/inputs/${ref}`
      if (!skillId(ref) || input?.path !== resolve(store.directory, 'inputs', ref)) throw failure()
      args.push('--ro-bind', input.path, path)
      return { path, contentMimeType: input.contentMimeType }
    })
    args.push('--chdir', '/program', '--remount-ro', '/', '--', ...interpreter.slice(1), `/program/${p.entry}`)
    checkActive()
    return await collect(args, fd, { text: p.text, files }, signal)
  } finally {
    if (fd !== undefined) closeSync(fd)
    rmSync(work, { recursive: true, force: true })
  }
}

// A process-wide FIFO. The admission layer already bounds the number of callers.
// Hand off directly: a newly arriving task cannot steal a released permit.
export class ComputePool {
  #active = 0
  #limit
  #queue = new Set()
  constructor(limit) { this.resize(limit) }
  get active() { return this.#active }
  get limit() { return this.#limit }
  resize(limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('compute limit')
    this.#limit = limit
    this.#drain()
  }
  #drain() {
    while (this.#active < this.#limit && this.#queue.size) {
      const next = this.#queue.values().next().value
      this.#queue.delete(next)
      this.#active++
      next()
    }
  }
  async run(signal, work) {
    signal?.throwIfAborted()
    if (this.#active < this.#limit) this.#active++
    else await new Promise((resolve, reject) => {
      const start = performance.now()
      const abort = () => { this.#queue.delete(grant); reject(signal.reason) }
      const grant = () => {
        signal?.removeEventListener('abort', abort)
        resolve()
        try { console.info(JSON.stringify({ event: 'native-compute-wake', waiting: this.#queue.size,
          waitMs: Math.round(performance.now() - start) })) } catch {}
      }
      this.#queue.add(grant)
      signal?.addEventListener('abort', abort, { once: true })
    })
    try {
      signal?.throwIfAborted()
      return await work()
    } finally {
      this.#active--
      this.#drain()
    }
  }
}

export const defaultComputeLimit = 3
export const hostCompute = new ComputePool(defaultComputeLimit)

export async function runProgram(request, profile) {
  const { command, store, inputs, checkActive, mayStartTurn, signal } = request
  checkActive()
  if (!mayStartTurn || command.executionId !== store.command.executionId || command.snapshotDigest !== store.command.snapshotDigest) throw failure()
  try {
    const bytes = await hostCompute.run(signal, () => {
      // Lease renewal stays active in the lane. Never journal a queued computation as started.
      checkActive()
      if (store.read('result') || store.read('native-turn') || store.read('native-terminal') ||
          !store.reserve('program-start', { snapshotDigest: command.snapshotDigest })) throw failure()
      return executeOffline(request, profile)
    })
    checkActive()
    const mime = command.outputs.mimeTypes[0]
    const extension = { 'application/pdf': 'pdf', 'image/png': 'png', 'text/plain': 'txt', 'text/markdown': 'md', 'application/json': 'json',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation':'pptx' }[mime] || 'bin'
    const name = `result.${extension}`
    // A program has one bounded stdout, no model turn or mutable draft. Keep the
    // existing output ID and fsynced result, without copying through /outputs or
    // manufacturing model call/selection journals. Only the result is recoverable.
    const outputId = `output_${skillDigest({ threadId: command.commandId, turnId: command.messageId, callId: 'program-output' })}`
    const artifact = { outputId, displayName: name, contentMimeType: mime, sha256: skillHash(bytes), byteLength: String(bytes.length) }
    store.writeBlob(outputId, bytes)
    const blob = store.verifyBlob(outputId, artifact)
    if (await validateNativeOutputSnapshot(blob.path, mime) !== mime) throw failure()
    checkActive()
    return store.persistNativeResult({ data: null, artifacts: [artifact], effectDependencies: [],
      inputReceipts: inputs.map(({ inputRef, sha256 }) => ({ inputRef, sha256, carrier: 'local-file', delivery: 'DELIVERED' })) })
  } catch (error) {
    checkActive()
    if (signal?.aborted) throw Object.assign(failure(), { code: 'SKILL_LEASE_UNCERTAIN' })
    throw failure()
  }
}
