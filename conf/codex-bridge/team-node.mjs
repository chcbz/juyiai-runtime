/** Test-only team-node-1 gateway. Only the server's single STARTED CAS winner
 * can send START to a fresh offline process. No model, resume or effect path. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseStrictJson } from './api-envelope.mjs'
import { nativePositiveLong } from './conversation-native.mjs'
import { leaseValid } from './skill-conversation.mjs'
import { skillId, skillSha } from './skill-executor.mjs'
import { TeamExecutionJournal } from './skill-execution-store.mjs'
import { exact, prepareResult, protocol, requireTeam, teamDigest, validateAdmission,
  validateContext, validateMaterial, validateSnapshot, validateTeamCommand } from './team-node-wire.mjs'

const runPath = c => `/internal/agent/executions/${c.executionId}/runs/${c.runId}`
const synthetic = fileURLToPath(new URL('./team-node-synthetic.py', import.meta.url))
const terminal = new Set(['STAGED','ADOPTED','SUBMITTED','REJECTED','LATE'])
const uncertain = 'SKILL_TEAM_RECONCILING'
const inactive = 'SKILL_TEAM_INACTIVE'
const isolation = 'SKILL_TEAM_ISOLATION_UNAVAILABLE'
const readinessWindow = 120000
const storageFull = error => ['ENOSPC', 'EDQUOT'].includes(error?.code)
const delay = ms => Math.min(2147483647, Math.max(1, Math.floor(ms)))

// Only the interpreter, its libraries, this exact adapter and a new read-only
// directory. No shell, host root, environment, workspace, credentials or HOME.
function worker(directory, signal) {
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch]
  const version = realpathSync('/usr/bin/python3').match(/^\/usr\/bin\/(python3\.\d+)$/)?.[1]
  requireTeam(arch && version && realpathSync(synthetic) === synthetic, isolation)
  const libs = `/usr/lib/${arch}-linux-gnu`, stdlib = `/usr/lib/${version}`
  const loader = arch === 'aarch64' ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2'
  const args = ['--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session',
    '--uid','65534','--gid','65534','--cap-drop','ALL','--ro-bind','/usr/bin/python3','/usr/bin/python3',
    '--ro-bind',stdlib,stdlib,'--ro-bind',libs,libs,'--ro-bind',loader,loader,
    '--ro-bind',synthetic,'/synthetic.py','--ro-bind',directory,'/inputs','--remount-ro','/',
    '--','/usr/bin/python3','-ISB','/synthetic.py']
  const child = spawn('/usr/bin/bwrap', args, { cwd: '/', env: { LANG: 'C.UTF-8' }, stdio: ['pipe','pipe','ignore'] })
  let launchError
  const kill = () => child.kill('SIGKILL')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = new Promise(resolve => child.once('close', resolve))
  child.on('error', error => { launchError = error.code; kill() })
  child.stdin.on('error', kill); child.stdout.on('error', kill)
  signal.addEventListener('abort', kill, { once: true })
  if (signal.aborted) kill()
  async function read() {
    const line = await lines.next()
    requireTeam(!line.done, isolation)
    return parseStrictJson(line.value, { integerTokensOnly: true })
  }
  return {
    async ready() {
      // Bound only the empty handshake, never a lease, material read or execution.
      let expired = false
      const timer = setTimeout(() => { expired = true; kill() }, 5000)
      try {
        const message = await read()
        requireTeam(!expired && message.ready === true, isolation)
      } catch {
        throw Object.assign(new Error(isolation), { code: expired ? 'ETIMEDOUT' : launchError })
      } finally { clearTimeout(timer) }
    },
    async prepare({ template, kind, nodeId, inputManifest, retained, outputPorts }) {
      child.stdin.write(JSON.stringify({ template, kind, nodeId, inputManifest, retained, outputPorts }) + '\n')
      requireTeam((await read()).supported === true, isolation)
    },
    async mount(inputManifest) {
      child.stdin.write('MOUNT\n')
      const { mountedRefs } = await read()
      requireTeam(teamDigest(mountedRefs) === teamDigest(inputManifest), isolation)
      return mountedRefs
    },
    async start() {
      child.stdin.end('START\n')
      const result = await read()
      requireTeam((await lines.next()).done && await closed === 0, 'SKILL_TEAM_RESULT_INVALID')
      return result
    },
    async close() { signal.removeEventListener('abort', kill); kill(); await closed }
  }
}

// Only a closed local diagnosis may survive the startup boundary. In particular,
// an early worker exit does not prove any specific host policy denied it.
async function openSandbox(directory, signal) {
  let adapter
  try {
    adapter = worker(directory, signal)
    await adapter.ready()
    requireTeam(!signal.aborted, inactive)
    return adapter
  } catch (error) {
    await adapter?.close()
    requireTeam(!signal.aborted, inactive)
    const code = storageFull(error) ? 'SKILL_TEAM_STORAGE_FULL'
      : error.code === 'ENOENT' ? 'SKILL_TEAM_DEPENDENCY_MISSING'
      : ['EACCES', 'EPERM'].includes(error.code) ? 'SKILL_TEAM_LAUNCH_DENIED'
      : error.code === 'ETIMEDOUT' ? 'SKILL_TEAM_HANDSHAKE_TIMEOUT' : 'SKILL_TEAM_HANDSHAKE_FAILED'
    throw Object.assign(new Error(isolation), { code: isolation, cause: { code } })
  }
}

// /lease and /lease/renew are the atomic dual-lease projection. Never extend
// either locally; a heartbeat cannot change the token, epoch or hard cutoff.
function guard(command, request, controller, current) {
  let expiry = Infinity, hard = Infinity, timer, alarm, renewal, fence, stopped = false, refreshing = false
  function check() {
    current()
    requireTeam(!controller.signal.aborted && Date.now() < Math.min(expiry, hard), inactive)
  }
  function schedule() {
    clearTimeout(alarm); clearTimeout(timer)
    const now = Date.now()
    alarm = setTimeout(() => {
      if (Date.now() >= Math.min(expiry, hard)) controller.abort()
      else schedule()
    }, delay(Math.min(expiry, hard) - now))
    if (!refreshing && expiry < hard) timer = setTimeout(() => { renewal = renew() }, delay((expiry - now) / 2))
  }
  async function renew() {
    refreshing = true
    try {
      check()
      const next = await request('/lease/renew', fence)
      if (stopped) return
      check()
      requireTeam(leaseValid(next, command) && next.token === fence.token && next.version === fence.version && next.expiresAt >= expiry)
      expiry = next.expiresAt; refreshing = false; schedule()
    } catch { controller.abort() }
  }
  return {
    check,
    async acquire() {
      check()
      const lease = await request('/lease', { commandId: command.commandId, messageId: command.messageId })
      requireTeam(leaseValid(lease, command) && typeof lease.token === 'string', inactive)
      fence = { version: lease.version, token: lease.token }; expiry = lease.expiresAt
      schedule(); check(); return fence
    },
    limit(ms) { hard = Math.min(hard, Number(ms)); check(); schedule() },
    async stop() { stopped = true; clearTimeout(timer); clearTimeout(alarm); controller.abort(); await renewal }
  }
}

export class TeamNode {
  constructor(lane) {
    this.lane = lane
    this.session = new AbortController()
    this.nextAt = Infinity
    this.reads = new Map()
    this.teamFirst = false
    const { tenantId, clientId, ownerJiacn, agentId } = lane.scope
    requireTeam([tenantId, clientId, ownerJiacn, agentId].every(v => typeof v === 'string' && v.trim()) && agentId === lane.agentId)
    this.journal = new TeamExecutionJournal(dirname(lane.root), {
      tenantId, clientId, ownerJiacn, agentId, installationId: lane.teamInstallation, apiOrigin: lane.origin })
  }
  stop() {
    this.readiness = null
    this.lane.teamDiscoveryAt = 0
    this.session.abort()
    this.session = new AbortController()
    for (const entry of this.reads.values()) entry.notify?.()
    this.reads.clear()
    this.lateWake = null
  }
  // Probe only the real sandbox startup handshake. No command, material,
  // claim, lease or START is involved. Hints reuse one renewal window.
  cachedReadiness(now = this.lane.now()) {
    const cached = this.readiness
    if (cached && cached.fence === this.lane.registry.fence && now < cached.until) return cached.ready
  }
  beginDiscovery(call) {
    const now = this.lane.now(), cached = this.cachedReadiness(now)
    // A GET reusing either result must not grant another window to that probe.
    // Arm before awaiting the handshake so even a stalled read can be retired.
    if (call.live) this.lane.teamDiscoveryAt = cached === undefined ? now + readinessWindow
      : Math.min(now + readinessWindow, this.readiness.until)
    return cached
  }
  rememberReadiness(ready, at, cause) {
    this.readiness = { fence: this.lane.registry.fence, ready, until: at + readinessWindow, cause }
  }
  async probeIsolation(call) {
    this.check(call)
    const now = this.lane.now()
    let dir, adapter, cause
    try {
      dir = this.journal.inputs()
      adapter = await openSandbox(dir, call.signal)
    } catch (error) {
      // Capacity loss is a failed probe. Never downgrade an unsafe journal.
      if (storageFull(error)) cause = { code: 'SKILL_TEAM_STORAGE_FULL' }
      else if (error.code === isolation) cause = error.cause
      else throw error
    } finally {
      await adapter?.close()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
    this.check(call)
    // A concurrent job may have run out of space during this handshake.
    if (this.cachedReadiness() === false) return false
    this.rememberReadiness(!!adapter, now, cause)
    return !!adapter
  }
  flushWake() {
    if (this.lane.active || !this.lateWake) return
    const { live, signal } = this.lateWake
    this.lateWake = null
    if (!signal.aborted && live.current()) live.wake()
  }

  // A live host can be woken by a late page. Keep at most one read per
  // protocol and session: a stalled GET must not block or multiply on hints.
  async mixedPages(call, read, renew, teamOnly) {
    const { live } = call
    const fetchPage = async (team, signal) => {
      try { return await read(team, signal) } catch (error) { return { team, error } }
    }
    if (!live) return Promise.all([fetchPage(false), fetchPage(true)])
    for (const [team, { call: prior, controller }] of this.reads) {
      // A stale read cannot renew the declaration. Abort only that GET,
      // never the session or any running job.
      if ((renew && team) || prior.signal !== call.signal || prior.proof !== call.proof || !prior.live.current()) {
        controller?.abort()
        this.reads.delete(team)
      }
    }
    // Drain a late wake without starting a self-sustaining pair of new GETs.
    const ready = Promise.withResolvers()
    const drain = [...this.reads.values()].some(entry => entry.page)
    for (const team of teamOnly ? [true] : [false, true]) {
      let entry = this.reads.get(team)
      if (!entry) {
        if (drain && !(renew && team)) continue
        const controller = team ? new AbortController() : null
        entry = { call, controller }
        this.reads.set(team, entry)
        fetchPage(team, team ? AbortSignal.any([call.signal, controller.signal]) : undefined).then(page => {
          if (this.reads.get(team) !== entry) return
          entry.page = page
          if (entry.notify) entry.notify()
          else if (live.current() && !call.signal.aborted && page.items?.length) {
            // Under pressure retain just the wake, not a team-only page that
            // would suppress ordinary discovery when the shared slot opens.
            if (teamOnly && !live.slots.canDiscover()) this.reads.delete(team)
            // A page may finish during usage delivery; waking a BUSY poll loses the hint.
            this.lateWake = call
            this.flushWake()
          } else {
            this.reads.delete(team)
            if (live.current() && !call.signal.aborted && page.error) live.onError?.(page.error)
          }
        })
      }
      // A renewal has no ordinary GET racing it. Use the late-page wake
      // path so even a stalled renewal cannot pin the host poller.
      if (teamOnly) return []
      entry.notify = ready.resolve
      if (entry.page) ready.resolve()
    }
    await ready.promise
    const pages = []
    for (const [team, entry] of this.reads) {
      entry.notify = null
      if (entry.page) {
        pages.push(entry.page)
        this.reads.delete(team)
      }
    }
    return pages
  }

  begin(live) {
    const call = { teamNode: true, requestId: randomUUID(), signal: this.session.signal, live,
      proof: JSON.stringify(this.lane.headers()) }
    this.check(call)
    return call
  }
  check(call) {
    const proof = this.lane.headers(), fence = this.lane.registry.fence
    requireTeam(fence && fence.installationId === this.lane.teamInstallation && fence.hostId === proof['X-Agent-Host-Id'] &&
      fence.runtimeInstanceId === this.lane.instanceId && fence.sessionGeneration === proof['X-Agent-Session-Generation'] &&
      !call.signal.aborted && (!call.live || call.live.current()) && proof['X-Agent-Installation-Id'] === this.lane.teamInstallation &&
      JSON.stringify(proof) === call.proof, inactive)
  }
  validate(c) {
    try { return validateTeamCommand(c, this.lane.agentId) } catch { requireTeam(false, 'SKILL_COMMAND_INVALID') }
  }
  pending(call) {
    this.check(call)
    this.nextAt = Infinity
    const records = this.journal.unresolved()
    if (records.length) this.nextAt = Date.now() + 15000
    return records.map(r => this.validate(r.command))
  }
  async receipt(command, binding, call) {
    this.nextAt = Math.min(this.nextAt, Date.now() + 15000)
    this.check(call)
    requireTeam(exact(binding, ['bindingDigest','workEpoch','nativeEpoch']) && skillSha(binding.bindingDigest) &&
      nativePositiveLong(binding.workEpoch) && nativePositiveLong(binding.nativeEpoch))
    let r
    try {
      r = await this.lane.request(`${runPath(command)}/team/receipt`, 'POST', binding, [200],
        { teamNode: true, requestId: randomUUID(), signal: call.signal })
    } catch (error) {
      this.check(call)
      // The service alone can reconcile after loss of access. Forget only
      // the query index, never the immutable no-replay marker.
      if ([403, 404].includes(error.status)) {
        this.journal.settled(command)
        requireTeam(false, inactive)
      }
      throw error
    }
    this.check(call)
    requireTeam(terminal.has(r?.disposition) && ((exact(r, ['receiptId','disposition']) && skillId(r.receiptId)) ||
      (exact(r, ['disposition']) && ['REJECTED','LATE'].includes(r.disposition))), uncertain)
    this.journal.settled(command)
    requireTeam(!['REJECTED','LATE'].includes(r.disposition), inactive)
  }
  async download(path, fence, ref, signal, check) {
    check()
    const url = new URL(`${path}/inputs/${ref.refId}/content`, this.lane.origin)
    const headers = { ...this.lane.headers(), 'Team-Protocol': protocol, 'Content-Type': 'application/json',
      Accept: 'application/octet-stream', 'X-Request-Id': randomUUID() }
    const reply = await this.lane.fetch(url, { method: 'POST', redirect: 'error', signal, headers, body: JSON.stringify(fence) })
    try {
      check()
      requireTeam(reply.status === 200 && !reply.redirected && reply.url === url.href &&
        reply.headers.get('content-length') === ref.byteLength && !reply.headers.has('content-encoding') &&
        reply.headers.get('content-type')?.split(';')[0] === 'application/octet-stream')
      const bytes = Buffer.alloc(Number(ref.byteLength))
      let length = 0
      for await (const chunk of reply.body) {
        check(); requireTeam(length + chunk.length <= bytes.length)
        bytes.set(chunk, length); length += chunk.length
      }
      check(); requireTeam(length === bytes.length)
      return bytes
    } finally { if (!reply.bodyUsed) await reply.body?.cancel() }
  }
  async execute(command, call) {
    try {
      this.check(call); this.validate(command)
      if (!this.journal.claim(command)) {
        const [saved] = this.journal.unresolved(command)
        if (saved) await this.receipt(command, saved.binding, call)
        return
      }
      await this.attempt(command, call)
    } catch (error) {
      if (!call.signal.aborted && (error?.code === isolation || storageFull(error))) {
        // A successful empty probe cannot disprove a failed material write.
        if (storageFull(error)) this.rememberReadiness(false, this.lane.now(), { code: 'SKILL_TEAM_STORAGE_FULL' })
        else if (error.cause) this.rememberReadiness(false, this.lane.now(), error.cause)
        else if (this.cachedReadiness() !== false) this.readiness = null
        this.lane.teamDiscoveryAt = 0
        call.live?.wake()
      }
      // Never emit upstream message text, a path, token, material or worker stderr.
      const code = [inactive, uncertain, isolation, 'SKILL_TEAM_WIRE_INVALID', 'SKILL_TEAM_CONFLICT', 'SKILL_TEAM_RESULT_INVALID'].includes(error?.code)
        ? error.code : 'SKILL_TEAM_UNCONFIRMED'
      requireTeam(false, code)
    }
  }
  async attempt(command, call) {
    const path = runPath(command), controller = new AbortController()
    const signal = AbortSignal.any([call.signal, controller.signal])
    const request = async (suffix, data, statuses = [200]) => {
      lease.check()
      const requestId = randomUUID()
      const result = await this.lane.request(path + suffix, 'POST', data, statuses,
        { teamNode: true, signal, requestId, callId: requestId })
      lease.check()
      return result
    }
    const lease = guard(command, request, controller, () => this.check(call))
    let dir = this.journal.inputs()
    let adapter, fence, binding, recorded = false, executing = false
    try {
      adapter = await openSandbox(dir, signal)
      // The declaration may have expired or been withdrawn during startup.
      requireTeam(this.cachedReadiness(), inactive)
      fence = await lease.acquire()
      const context = await request('/team/context', fence)
      binding = validateContext(context, command, fence)
      lease.limit(context.expiresAtMs)
      requireTeam(context.template === 'notice:1' || this.lane.teamPromotion)
      await adapter.prepare(context)
      validateSnapshot(await request('/inputs', fence), command, fence, context)
      for (const ref of context.inputManifest) {
        const bytes = await this.download(path, fence, ref, signal, lease.check)
        validateMaterial(context, ref, bytes)
        this.journal.mount(dir, ref, bytes)
      }
      const mountedRefs = await adapter.mount(context.inputManifest)
      // The child verified and retained the exact bytes. Drop the only host
      // copies before any potentially ambiguous admission or receipt request.
      rmSync(dir, { recursive: true, force: true }); dir = null
      lease.check()
      this.journal.remember(command, binding); recorded = true
      const admission = await request('/team/admission', { fence, ...binding, inputDigest: context.inputDigest, mountedRefs })
      validateAdmission(admission, context)
      lease.limit(admission.expiresAtMs)
      const started = await request('/team/consume', { fence, ...binding, admissionId: admission.admissionId })
      requireTeam(exact(started, ['admissionId','disposition']) && started.admissionId === admission.admissionId && started.disposition === 'STARTED', uncertain)
      lease.limit(BigInt(Date.now()) + BigInt(admission.limits.maxDurationMs))
      executing = true
      const result = prepareResult(context, admission, await adapter.start(), fence)
      executing = false
      for (const { filename, mime, bytes, artifact } of result.files) {
        const form = new FormData()
        form.set('file', new Blob([bytes], { type: mime }), filename)
        for (const [k, v] of Object.entries({ ...fence, byteLength: artifact.byteLength, sha256: artifact.sha256 })) form.set(k, v)
        const stage = await request(`/outputs/${artifact.outputId}/content`, form, [200, 201])
        requireTeam(exact(stage, ['outputId','byteLength','sha256','state']) && stage.state === 'STAGED' &&
          Object.keys(artifact).every(k => stage[k] === artifact[k]), uncertain)
      }
      const ack = await request(`/result-commits/${result.manifestId}`, result.payload)
      requireTeam(exact(ack, ['receiptId','disposition']) && skillId(ack.receiptId) && ack.disposition === 'STAGED', uncertain)
      this.journal.settled(command)
    } catch (error) {
      // Failure is a local observation, not evidence of zero spend. Lost writes
      // (especially admission/consume/commit) may only be followed by a query.
      if (fence && (executing || (!recorded && ['SKILL_TEAM_WIRE_INVALID', isolation, 'PROTOCOL_INVALID_RESPONSE'].includes(error.code)))) {
        try { await request('/failure', { fence, code: 'AGENT_DELIVERY_FAILED' }) } catch {}
      }
      if (recorded) {
        await lease.stop()
        await this.receipt(command, binding, call)
        return
      }
      throw error
    } finally {
      await lease.stop()
      await adapter?.close()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }
}
