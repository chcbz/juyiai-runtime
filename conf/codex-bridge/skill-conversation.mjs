import { SkillUsageDelivery } from './skill-usage-delivery.mjs'
/** Protocol6 shares the existing conversation inbox/session/lease/output transport.
 * This lane never consumes or resumes v1/v2/v3/v4/v5 commands or grants authority from model prose. */
import { openAsBlob } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { NATIVE_PROGRAM_POLICY, executeSkill, parseSkillCommand, skillDigest, skillId, skillSha } from './skill-executor.mjs'
import { EffectSuspended, SkillEffects, SkillExecutionStore, validateSkillInputReceipts } from './skill-execution-store.mjs'
import { nativePositiveLong } from './conversation-native.mjs'
import { parseSkillJson, validateSkillData } from './skill-manifest.mjs'
const BASE = '/internal/agent/executions'
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (code, cause = null) => { throw Object.assign(new Error(code), { code, ...(cause ? { cause } : {}) }) }
const fenceValid = value => object(value) && nativePositiveLong(value.version) && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value.token || '')
export const leaseValid = (lease, command) => fenceValid(lease) && Object.keys(lease).length === 4 && ['executionId', 'version', 'token', 'expiresAt'].every(key => Object.hasOwn(lease, key)) && lease.executionId === command.executionId && Number.isSafeInteger(lease.expiresAt) && lease.expiresAt > Date.now()
// Public field names are projected once. Saved commands/effects/manifests retain their original hash preimages.
export function skillCommandFromWire(value) {
  if (!object(value) || !Object.hasOwn(value, 'snapshotSha256') || Object.hasOwn(value, 'snapshotDigest')) fail('SKILL_COMMAND_INVALID')
  const { snapshotSha256, ...command } = value
  return parseSkillCommand({ ...command, snapshotDigest: snapshotSha256 })
}
const effectRequest = body => ({ effectSha256: body.effectDigest, providerBindingRevision: body.providerBindingRevision,
  ...(Object.hasOwn(body, 'status') ? { status: body.status, providerRequestId: body.providerRequestId, resultSha256: body.resultDigest,
    ...(body.resumeAfterSeconds == null ? {} : { resumeAfterSeconds: body.resumeAfterSeconds }) } : {}) })
const effectReceipt = value => {
  const keys = ['schemaVersion', 'disposition', 'status', 'providerRequestId', 'resultSha256']
  if (!object(value) || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key)) ||
      value.resultSha256 !== null && !skillSha(value.resultSha256)) fail('SKILL_EFFECT_REPORT_UNCONFIRMED')
  const { resultSha256, ...receipt } = value
  return { ...receipt, resultDigest: resultSha256 }
}
const resultReceipt = value => {
  const keys = ['manifestId', 'state', 'phase', 'resultSha256']
  if (!object(value) || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key)) ||
      !skillSha(value.resultSha256)) fail('SKILL_COMMIT_UNCONFIRMED')
  const { resultSha256, ...receipt } = value
  return { ...receipt, resultDigest: resultSha256 }
}
// Existing recovery timing, also used for command-local transport/authority/environment
// failures. Never grant a new execution, rewrite UNKNOWN or expire accepted work.
const deferredRecoveryCodes = new Set(['SKILL_RESULT_UNKNOWN', 'SKILL_TRANSPORT_UNKNOWN', 'SKILL_INPUT_READ_UNCERTAIN',
  'SKILL_API_RESPONSE_UNCONFIRMED', 'SKILL_EFFECT_REPORT_UNCONFIRMED', 'SKILL_EFFECT_CONFLICT', 'SKILL_DOMAIN_COMMIT_UNCONFIRMED', 'SKILL_DOMAIN_AWAITING_FENCE', 'TYPED_INSPECTION_ENGINE_STATE_BINDING_CONFLICT',
  'NATIVE_EXECUTION_ADAPTER_BINDING_CONFLICT', 'NATIVE_EXECUTION_RECOVERY_ENVIRONMENT_CHANGED'])
const engineTerminalCodes = new Set(['NATIVE_EXECUTION_TURN_FAILED', 'NATIVE_EXECUTION_TURN_INTERRUPTED'])
const sourceKinds = new Set(['WORKSPACE_VERSION', 'TASK_LINKED_WORKSPACE_VERSION', 'CURRENT_CONVERSATION_ASSET', 'EXECUTION_RESULT', 'FORMAL_ARTIFACT'])
const byteLength = value => {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) fail('SKILL_INPUT_SNAPSHOT_INVALID')
  return value
}
export function parseSkillInputSnapshot(snapshot, command, fence) {
  if (!object(snapshot) || snapshot.schemaVersion !== 6 || !nativePositiveLong(snapshot.leaseVersion) || snapshot.executionId !== command.executionId || snapshot.leaseVersion !== fence.version
      || snapshot.snapshotSha256 !== command.snapshotDigest || !Array.isArray(snapshot.inputs) || snapshot.inputs.length !== command.inputRefs.length
      || snapshot.noReferencedMaterials !== (snapshot.inputs.length === 0)) fail('SKILL_INPUT_SNAPSHOT_INVALID')
  const seen = new Set()
  return snapshot.inputs.map(input => {
    if (!object(input) || !command.inputRefs.includes(input.inputRef) || seen.has(input.inputRef) || !skillSha(input.sha256)
        || typeof input.contentMimeType !== 'string' || !sourceKinds.has(input.sourceKind) || !object(input.sourceIdentity)) fail('SKILL_INPUT_SNAPSHOT_INVALID')
    seen.add(input.inputRef)
    return { inputRef: input.inputRef, sourceKind: input.sourceKind, sourceIdentity: structuredClone(input.sourceIdentity),
      contentMimeType: input.contentMimeType, byteLength: byteLength(input.byteLength), sha256: input.sha256 }
  })
}
// Result digest is the server's canonical preimage, not the local checkpoint envelope.
export function skillResultPayload(manifest) {
  return { schemaVersion: 2, data: manifest.result.data, effectDependencies: manifest.result.effectDependencies, artifacts: manifest.result.artifacts.map(item => ({
    outputId: item.outputId, sha256: item.sha256, byteLength: Number(item.byteLength) })), inputReceipts: manifest.result.inputReceipts }
}
export function validateCommittedSkillResult(manifest, command, descriptor, phase, local = null) {
  const fields = ['schemaVersion', 'data', 'artifacts', 'inputReceipts', 'effectDependencies', 'resultDigest', 'manifestId']
  if (!object(manifest) || Object.keys(manifest).length !== fields.length || !fields.every(key => Object.hasOwn(manifest, key))
      || manifest.schemaVersion !== 2 || !skillId(manifest.manifestId) || !skillSha(manifest.resultDigest)
      || !Array.isArray(manifest.artifacts) || !Array.isArray(manifest.effectDependencies) || manifest.effectDependencies.length !== 0 || !['ARCHIVING', 'COMPLETE'].includes(phase)) fail('SKILL_COMMIT_UNCONFIRMED')
  const ids = new Set()
  for (const artifact of manifest.artifacts) {
    if (!object(artifact) || Object.keys(artifact).length !== 3 || !skillId(artifact.outputId) || ids.has(artifact.outputId)
        || !skillSha(artifact.sha256) || !Number.isSafeInteger(artifact.byteLength) || artifact.byteLength < 0) fail('SKILL_COMMIT_UNCONFIRMED')
    ids.add(artifact.outputId)
  }
  const outputs = command.outputs
  if ((outputs.artifactsRequired && !manifest.artifacts.length) || (!outputs.multiple && manifest.artifacts.length > 1)
      || (!outputs.dataSchema && manifest.data !== null)) fail('SKILL_COMMIT_UNCONFIRMED')
  if (outputs.dataSchema) validateSkillData(outputs.dataSchema, manifest.data)
  validateSkillInputReceipts(manifest.inputReceipts, command.inputRefs, null, 'native-execution')
  const preimage = { schemaVersion: 2, data: manifest.data, artifacts: manifest.artifacts, inputReceipts: manifest.inputReceipts, effectDependencies: manifest.effectDependencies }
  if (skillDigest(preimage) !== manifest.resultDigest || (local && skillDigest(skillResultPayload(local)) !== manifest.resultDigest)) fail('SKILL_COMMIT_UNCONFIRMED')
  return { manifestId: manifest.manifestId, state: 'RESULT_COMMITTED', phase, resultDigest: manifest.resultDigest }
}

// Shared by the profiles of one unified host process. Queued work remains in the
// authenticated API inbox; never claim a lease before a slot becomes available.
export class SkillExecutionSlots {
  constructor(limit = 10, agentLimit = 5, programLimit = 6) {
    this.limit = limit
    this.agentLimit = agentLimit
    this.programLimit = programLimit
    this.active = new Set()
    this.agents = new Set()
    this.waiters = new Map()
  }
  resize({ total, agent, program }) {
    const grow = total > this.limit || agent > this.agentLimit || program > this.programLimit
    this.limit = total
    this.agentLimit = agent
    this.programLimit = program
    // No revocation on shrink. Bound wakeups even if a lane re-registers immediately.
    if (grow) {
      const count = Math.min(total - this.active.size, this.waiters.size)
      for (let i = 0; i < count; i++) if (!this.wakeOne()) break
    }
  }
  available(program) {
    // Contexts span materialization, execution and delivery. CPU permits do not.
    return this.active.size < this.limit && (program
      ? this.active.size - this.agents.size < this.programLimit
      : this.agents.size < this.agentLimit)
  }
  canDiscover() {
    return this.available(true) || this.available(false)
  }
  acquire(program) {
    if (!this.available(program)) return null
    const token = Symbol()
    this.active.add(token)
    if (!program) this.agents.add(token)
    return token
  }
  wait(live, eligible, idle, suppressed = false) {
    const prior = this.waiters.get(live.wake)
    const entry = prior ?? { since: performance.now(), suppressed: 0, yielded: false }
    entry.eligible = eligible
    entry.idle = idle
    if (suppressed) entry.suppressed++
    this.waiters.set(live.wake, entry)
    if (!prior) this.pressure('queued', entry)
  }
  pressure(phase, entry) {
    // Local queue signals only: never log commands, identities or user content.
    try { console.info(JSON.stringify({ event: 'native-slot-pressure', phase,
      active: this.active.size, agents: this.agents.size, waitingLanes: this.waiters.size,
      coalesced: entry.suppressed, waitMs: Math.round(performance.now() - entry.since) })) } catch {}
  }
  wakeOne() {
    if (this.active.size >= this.limit) return
    let selected
    for (const [wake, entry] of this.waiters) {
      if (!entry.eligible()) continue
      // Give an idle lane a turn ahead of a busy one, at most once per FIFO head.
      if (!selected) {
        selected = { wake, entry }
        if (entry.yielded || entry.idle()) break
      } else if (entry.idle()) {
        selected.entry.yielded = true
        selected = { wake, entry }
        break
      }
    }
    if (!selected) return
    this.waiters.delete(selected.wake)
    this.pressure('wake', selected.entry)
    selected.wake()
    return true
  }
  release(token) {
    if (!this.active.delete(token)) return
    this.agents.delete(token)
    this.wakeOne()
  }
}
export const hostSkillSlots = new SkillExecutionSlots()

// Preserve recovery-before-discovery order within each inbox. Rotate the
// first admitted class across wakes, including when there is only one slot.
function* interleave(commands, teams, teamFirst) {
  const ordinary = [], team = []
  for (const command of commands.values()) (teams.has(command.executionId) ? team : ordinary).push(command)
  const [first, second] = teamFirst ? [team, ordinary] : [ordinary, team]
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (first[i]) yield first[i]
    if (second[i]) yield second[i]
  }
}

export class SkillConversationLane extends SkillUsageDelivery {
  constructor({ registry, runners, teamSyntheticOrigin, teamPromotion = false, installationId, runNative = null, onCommitted = async () => {}, onFailed = async () => {}, ...delivery }) {
    super(delivery)
    if (!registry) fail('SKILL_LANE_CONFIG_INVALID')
    // A host opt-in for one exact, numeric loopback origin. No profile, user
    // command or remote API response can opt a production lane into team work.
    if (teamSyntheticOrigin === this.origin && ['127.0.0.1', '[::1]'].includes(new URL(this.origin).hostname) && skillId(installationId)) {
      // The isolated canary has only a fence, never the ordinary host's
      // execution adapter and installed-skill registry. No wire flag opts in.
      this.teamOnly = typeof runNative !== 'function' || typeof registry.requireExact !== 'function'
      this.teamInstallation = installationId
      this.teamDiscoveryAt = 0
      this.teamPromotion = teamPromotion === true
    }
    this.registry = registry; this.runners = runners; this.active = false; this.onCommitted = onCommitted; this.onFailed = onFailed
    this.jobs = new Map(); this.busyScopes = new Set(); this.runNative = runNative; this.unknownRetries = new Map()
  }
  async readInput(path, command, fence, input, checkLease, signal) {
    checkLease()
    const endpoint = new URL(`${path}/inputs/${input.inputRef}/content`, `${this.origin}/`)
    let reply
    try { reply = await this.fetch(endpoint, { method: 'POST', redirect: 'error', signal, headers: { ...this.headers(), Accept: 'application/octet-stream', 'Content-Type': 'application/json' }, body: JSON.stringify(fence) }) }
    catch (cause) { fail('SKILL_INPUT_READ_UNCERTAIN', cause) }
    if (reply?.status !== 200 || reply.redirected || reply.url !== endpoint.href || reply.headers?.get?.('content-length') !== input.byteLength
        || reply.headers?.get?.('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') fail('SKILL_INPUT_READ_UNCERTAIN')
    checkLease()
    return reply.body
  }

  async materializeInputs(store, inputs, path, currentFence, checkLease, executionSignal) {
    // The snapshot has already established unique refs. Keep program input order
    // independent of transfer completion, with at most two streams per order.
    const { command } = store
    const width = command.toolPolicyRef === NATIVE_PROGRAM_POLICY ? 2 : 1
    const result = new Array(inputs.length)
    const stop = new AbortController()
    const signal = AbortSignal.any([executionSignal, stop.signal])
    const active = () => { checkLease(); signal.throwIfAborted() }
    let next = 0
    const transfer = async () => {
      while (next < inputs.length && !signal.aborted) {
        const index = next++, input = inputs[index]
        try {
          result[index] = await store.materializeInput(input,
            () => this.readInput(path, command, currentFence(), input, active, signal), active)
        } catch (error) {
          stop.abort(error)
          return
        }
      }
    }
    // Drain cancelled streams and temporary files before recovery can start.
    await Promise.all(Array.from({ length: Math.min(width, inputs.length) }, transfer))
    checkLease()
    if (signal.aborted) {
      const cause = signal.reason
      if (typeof cause?.code === 'string' && /^SKILL_/.test(cause.code)) throw cause
      fail('SKILL_INPUT_READ_UNCERTAIN', cause)
    }
    return result
  }

  nextRecoveryAt() {
    let at = this.teamNode?.nextAt ?? Infinity
    if (this.teamOnly) return at
    for (const command of this.pendingCommands()) {
      const retry = this.unknownRetries.get(command.executionId)
      // Backend scheduled notification is primary; allow an extra five seconds
      // before a local, inbox-free recovery if the notification went missing.
      at = Math.min(at, retry?.code === 'SUSPENDED' ? retry.nextAt + 5000 : retry?.nextAt ?? this.now() + 3000)
    }
    for (const item of this.pendingUsage) at = Math.min(at,
      this.usageRetries.get(item.endpoint ? `${item.endpoint}:${item.command.executionId}` : item.command.executionId)?.nextAt ?? this.now() + 3000)
    return at
  }

  async poll({ discover = true, live = null, renewTeam = false, teamOnly = false } = {}) {
    if (this.active) return { status: 'BUSY', processed: 0, deferred: 0, executionErrors: [] }
    this.active = true
    let admitted = false
    try {
      this.discoveryHasMore = false
      // A notification is only a hint. When neither class can start, keep
      // a single rediscovery per lane instead of rebuilding an authenticated page.
      // Register synchronously before awaiting usage delivery to avoid lost wakes.
      const full = discover && !!live && !live.slots.canDiscover() && live.current()
      const renew = renewTeam && discover && !!live && !!this.teamInstallation
      const teamPageOnly = renew && (teamOnly || full)
      if (full && !(renew && teamOnly)) {
        live.slots.wait(live, () => live.current() && live.slots.canDiscover(), () => !this.jobs.size, true)
      }
      if (full && !renew) {
        const usageErrors = this.teamOnly ? [] : await this.deliverPendingUsage()
        return { status: 'DEFERRED', processed: 0, deferred: 1, executionErrors: [],
          ...(usageErrors.length ? { usageErrors } : {}) }
      }
      if (this.teamInstallation && !this.teamNode) {
        const { TeamNode } = await import('./team-node.mjs')
        this.teamNode = new TeamNode(this)
      }
      const teamCall = this.teamNode?.begin(live)
      const mixed = !!teamCall && !this.teamOnly
      const read = async (team, signal) => {
        const call = team ? { ...teamCall, signal: signal ?? teamCall.signal } : undefined
        if (team) {
          // Keep hot GETs in the same scheduling turn as ordinary discovery.
          if (this.teamNode.beginDiscovery(call) === undefined) await this.teamNode.probeIsolation(call)
          this.teamNode.check(call)
          // A worker can withdraw supply while the probe continuation is waiting.
          // Advertise the current session's readiness, not the completed promise's value.
          const ready = this.teamNode.cachedReadiness()
          call.teamReady = ready === true
          if (!call.teamReady) call.cause = ready === false ? this.teamNode.readiness.cause : { code: 'SKILL_TEAM_READINESS_EXPIRED' }
        }
        const requestedAtMs = Date.now(), started = performance.now()
        const page = await this.request(`${BASE}/commands`, 'GET', undefined, [200], call)
        if (team && !call.teamReady) fail('SKILL_TEAM_ISOLATION_UNAVAILABLE', call.cause)
        if (!object(page) || !Array.isArray(page.items) || page.items.length > 16) fail('SKILL_INBOX_INVALID')
        return { team, items: page.items, requestedAtMs, returnedAtMs: Date.now(), requestMs: performance.now() - started }
      }
      const pages = !discover ? [] : mixed ? await this.teamNode.mixedPages(teamCall, read, renew, teamPageOnly) : [await read(!!teamCall)]
      this.teamNode?.check(teamCall)
      const commands = new Map(this.teamOnly ? [] : this.pendingCommands().map(command => [command.executionId, command]))
      const inboxErrors = []
      // Each authenticated lane owns its busy scopes. New team attempts
      // share one; journal recovery can only query a prior receipt.
      const teamScopes = new Map()
      for (const saved of this.teamNode?.pending(teamCall) ?? []) {
        if (commands.has(saved.executionId)) fail('SKILL_STORE_IDENTITY_CONFLICT')
        teamScopes.set(saved.executionId, `team-receipt:${saved.executionId}`)
        commands.set(saved.executionId, saved)
      }
      const pageErrors = []
      for (const page of pages) {
        if (page.error) {
          if (/^SKILL_(SESSION|STORE|SCOPE|LANE_CONFIG|API_ORIGIN)_/.test(page.error.code)) throw page.error
          pageErrors.push(page.error)
          continue
        }
        const { team, requestedAtMs, returnedAtMs, requestMs } = page
        for (const raw of page.items) {
          let command
          try {
            // The request, not a response field, selects the permitted decoder.
            command = team ? this.teamNode.validate(raw) : skillCommandFromWire(raw)
          } catch (error) {
            if (error?.code !== 'SKILL_COMMAND_INVALID') throw error
            if (!skillId(raw?.executionId)) {
              if (!mixed) throw error
              pageErrors.push(error)
              continue
            }
            if (commands.has(raw.executionId)) fail('SKILL_STORE_IDENTITY_CONFLICT')
            inboxErrors.push({ executionId: raw.executionId, code: error.code })
            continue
          }
          const previous = commands.get(command.executionId)
          if (previous && (team !== teamScopes.has(command.executionId) || skillDigest(previous) !== skillDigest(command))) fail('SKILL_STORE_IDENTITY_CONFLICT')
          if (team && !previous) teamScopes.set(command.executionId, 'team')
          commands.set(command.executionId, command)
          if (/^pwe_[0-9a-f]{60}$/.test(command.executionId)) {
            try { console.info(JSON.stringify({ event: 'native-work-discovered', executionId: command.executionId, requestedAtMs, returnedAtMs, requestMs })) } catch {}
          }
        }
      }
      // Scheduling only: never an execution admission or a terminal failure.
      if (!pageErrors.length && pages.some(page => !page.team)) {
        for (const id of this.unknownRetries.keys()) if (!commands.has(id) && !this.jobs.has(id)) this.unknownRetries.delete(id)
      }
      let deferred = 0
      let processed = 0
      const pendingErrors = this.teamOnly ? [] : this.pendingCommandErrors || []
      const executionErrors = [...pendingErrors.map(({ executionId, error }) => ({ executionId, code: error.code })), ...inboxErrors]
      const proof = JSON.stringify(this.headers())
      // Neither recovery nor a team-only refresh supersedes an ordinary waiter.
      if (live && discover && !teamPageOnly) live.slots.waiters.delete(live.wake)
      const blocked = new Map()
      const canStart = (scope, program) => !this.busyScopes.has(scope) && live.slots.available(program)
      const ordered = mixed ? interleave(commands, teamScopes, this.teamNode.teamFirst) : commands.values()
      for (const command of ordered) {
        // A command-local UNKNOWN must not starve unrelated work. A changed
        // subject/session or unsafe shared checkpoint tree ends the whole poll.
        if (proof !== JSON.stringify(this.headers())) fail('SKILL_SESSION_CHANGED')
        const retry = this.unknownRetries.get(command.executionId)
        if (retry && this.now() < retry.nextAt) { deferred++; continue }
        const team = teamScopes.has(command.executionId)
        const scopeKey = teamScopes.get(command.executionId) ?? JSON.stringify([command.scope.kind, command.scope.taskId ?? command.scope.conversationId])
        if (live && (!live.current() || this.jobs.has(command.executionId))) continue
        // A delayed page may outlive the probe or a concurrent job may have lost isolation.
        // Wait for fresh discovery before a new claim; journal receipts need no sandbox.
        if (scopeKey === 'team' && !this.teamNode.cachedReadiness()) { deferred++; continue }
        const program = command.toolPolicyRef === NATIVE_PROGRAM_POLICY
        if (live && !canStart(scopeKey, program)) {
          // Only retain scheduling keys, never a lease or executable payload.
          blocked.set(scopeKey, program || blocked.get(scopeKey) === true)
          if (live.current() && !live.slots.waiters.has(live.wake)) live.slots.wait(live, () => {
            if (!live.current()) return false
            for (const [scope, fixed] of blocked) if (canStart(scope, fixed)) return true
            return false
          }, () => !this.jobs.size)
          deferred++; continue
        }
        if (mixed && !admitted) this.teamNode.teamFirst = !team
        admitted = true
        const execute = async () => {
          try {
            if (team) await this.teamNode.execute(command, teamCall)
            else await this.process(command)
            this.unknownRetries.delete(command.executionId)
          } catch (error) {
            if (error instanceof EffectSuspended) {
              // A targeted work hint can arrive before the local recovery fallback.
              this.unknownRetries.set(command.executionId, { code: 'SUSPENDED', nextAt: error.nextAt })
              return
            }
            const code = error?.code
            if (typeof code !== 'string' || !/^(?:SKILL|MATERIALS|NATIVE|TYPED_INSPECTION)_[A-Z_]{1,80}$/.test(code)
                || /^(?:SKILL_SESSION_|SKILL_STORE_|SKILL_SCOPE_|SKILL_LANE_CONFIG_|SKILL_API_ORIGIN_)/.test(code)) throw error
            if (deferredRecoveryCodes.has(code)) {
              const attempt = Math.min((retry?.code === code ? retry.attempt : 0) + 1, 6)
              // Input reads retain the fast first recovery but back off repeated failures.
              const inputRead = code === 'SKILL_INPUT_READ_UNCERTAIN'
              const base = inputRead ? 3000 : 15000
              const delay = Math.floor(Math.min(inputRead ? 30000 : 300000, base * 2 ** (attempt - 1)) * (0.8 + 0.2 * this.random()))
              this.unknownRetries.set(command.executionId, { code, attempt, nextAt: code === 'SKILL_DOMAIN_AWAITING_FENCE' ? Math.max(this.now() + delay, error.expiresAt) : this.now() + delay })
            } else this.unknownRetries.delete(command.executionId)
            return { executionId: command.executionId, code, ...(Number.isInteger(error.status) ? { httpStatus: error.status } : {}) }
          }
        }
        if (live) {
          const token = live.slots.acquire(program)
          this.busyScopes.add(scopeKey)
          const job = execute().then(issue => { if (issue) live.onIssue(issue) }, live.onError).finally(() => {
            this.jobs.delete(command.executionId); this.busyScopes.delete(scopeKey); live.slots.release(token)
            live.settled()
          })
          this.jobs.set(command.executionId, job); live.track?.(job); processed++
        } else {
          const issue = await execute(); if (issue) executionErrors.push(issue); else processed++
        }
      }
      // Command-local failures remain explicit without misreporting the entire lane as unavailable.
      // Shared/session/store and unknown exceptions still escape above with their original cause.
      this.discoveryHasMore = pages.some(page => page.items?.length === 16) && processed > 0
      for (const error of pageErrors) live?.onError?.(error)
      const status = executionErrors.length || pageErrors.length ? 'PARTIAL' : processed ? 'PROGRESSED' : deferred ? 'DEFERRED' : 'IDLE'
      const usageErrors = this.teamOnly ? [] : await this.deliverPendingUsage()
      return { status, processed, deferred, executionErrors, ...(usageErrors.length ? { usageErrors } : {}) }
    } finally {
      this.active = false
      // A notified inbox can be empty after cancellation. Pass on spare capacity.
      if (live && discover && !admitted) live.slots.wakeOne()
      this.teamNode?.flushWake()
    }
  }
  async process(command) {
    const path = `${BASE}/${command.executionId}/runs/${command.runId}`
    const store = new SkillExecutionStore({ rootDirectory: this.root, scope: { ...this.scope, apiOrigin: this.origin }, command })
    this.pendingExecutionIds?.add(command.executionId)
    const executionAbort = new AbortController()
    let fence = null, expiry = 0, timer, expiryTimer, renewalPromise, renewalError, running = true, proof
    const checkLease = () => {
      if (renewalError || !fence || Date.now() >= expiry) fail('SKILL_LEASE_UNCERTAIN', renewalError)
      if (JSON.stringify(proof) !== JSON.stringify(this.headers())) fail('SKILL_SESSION_CHANGED')
    }
    const armLeaseExpiry = () => {
      clearTimeout(expiryTimer)
      expiryTimer = setTimeout(() => {
        renewalError = Object.assign(new Error('SKILL_LEASE_UNCERTAIN'), { code: 'SKILL_LEASE_UNCERTAIN' })
        executionAbort.abort(renewalError)
      }, Math.max(1, expiry - Date.now()))
    }
    const renew = async () => {
      try {
        const next = await this.request(`${path}/lease/renew`, 'POST', fence)
        if (!leaseValid(next, command) || next.version !== fence.version || next.token !== fence.token) fail('SKILL_LEASE_UNCERTAIN')
        expiry = next.expiresAt; armLeaseExpiry()
        if (running) timer = setTimeout(() => { renewalPromise = renew() }, Math.max(1, Math.floor((expiry - Date.now()) / 2)))
      } catch (error) { renewalError = error; executionAbort.abort(error) }
    }
    const common = () => ({ executionId: command.executionId, snapshotSha256: command.snapshotDigest, fence })
    // Optional presentation only. No await on the skill path, no dispatch/replay authority.
    // This run synchronously sequences observations before starting either async POST.
    let activitySeq = 0
    store.observeBlockingCall = command.scope.kind !== 'TASK' ? null : (waiting => {
      if (!running || !fence || executionAbort.signal.aborted) return
      const sequence = String(++activitySeq)
      void this.request(`${path}/activity`, 'POST', { snapshotSha256: command.snapshotDigest, fence,
        sequence, waiting }, [200], { requestId: randomUUID(), signal: AbortSignal.any([executionAbort.signal, AbortSignal.timeout(4500)]) }).catch(() => {})
    })
    let resume = null
    const outstanding = new Map()
    const bindInstallation = async installationId => {
      checkLease(); const receipt=await this.request(`${path}/skill-selection`,'POST',{installationId,fence,snapshotSha256:command.snapshotDigest},[200],{requestId:randomUUID(),signal:executionAbort.signal})
      checkLease(); if(!object(receipt) || (receipt.installationId??null)!==installationId || typeof receipt.domainApi!=='boolean' || (installationId===null && receipt.domainApi))fail('NATIVE_DOMAIN_BINDING_UNCONFIRMED')
      return receipt.domainApi
    }
    const exchangeBusiness = async (resource, data, socketSignal, action = 'lookup', attachment) => {
      checkLease()
      const signal = AbortSignal.any([executionAbort.signal, socketSignal])
      const send = async verb => {
        checkLease(); signal.throwIfAborted()
        const requestId=randomUUID(), dataWithProof={...data,fence,snapshotSha256:command.snapshotDigest}
        let body=dataWithProof
        if(verb==='commit' && attachment){
          body=new FormData()
          body.set('metadata',new Blob([JSON.stringify({protocolVersion:1,requestId,data:dataWithProof})],{type:'application/json'}),'metadata.json')
          body.set('file',attachment,'attachment.bin')
        }
        const result = await this.request(`${path}/business/${resource}/${verb}`, 'POST',body,verb === 'receipt' ? [200,404] : [200],{requestId,signal,selectedInstallation:store.read('planned-installation')?.installationId})
        checkLease(); return result
      }
      if (action === 'lookup') return send(action)
      const key = `domain-${skillDigest({resource,data})}`
      // Checkpoint before any asynchronous I/O. A crash (including before send) is uncertainty,
      // not permission to resend. Repeated calls can only retrieve the original API receipt.
      const prior = store.read(key), marker = {resource,data}
      const settle = async verb => {
        const value = await send(verb)
        if (outstanding.has(key)) { store.write(key,{settled:true}); outstanding.delete(key) }
        return value
      }
      if (action === 'receipt' || prior) return settle('receipt')
      store.write(`${key}-fence`,{version:fence.version}); store.write(key,marker); outstanding.set(key,marker)
      try { return await settle('commit') } catch (error) {
        if ([400,403,404,409,422].includes(error.status)) {
          store.write(key,{settled:true}); outstanding.delete(key); throw error
        }
        return settle('receipt')
      }
    }
    const reconcileDomain = async () => {
      for (const [key,{resource,data}] of outstanding) {
        try { await exchangeBusiness(resource,data,executionAbort.signal,'receipt') }
        catch (error) {
          // Only the authorized, request-correlated transactional ABSENCE from the API counts.
          // Same-generation absence can race an in-flight commit. A newer generation fences it out.
          if (error.failureClass !== 'http' || error.status !== 404 || error.code !== 'DOMAIN_RECEIPT_NOT_FOUND') fail('SKILL_DOMAIN_COMMIT_UNCONFIRMED',error)
          checkLease()
          const name = `${key}-fence`, sent = store.read(name)
          if (sent && (!nativePositiveLong(sent.version) || BigInt(sent.version) > BigInt(fence.version))) fail('SKILL_STORE_UNSAFE')
          if (!sent || sent.version === fence.version) {
            if (!sent) store.write(name,{version:fence.version}) // legacy marker: conservatively observe one fence first
            throw Object.assign(new Error('SKILL_DOMAIN_AWAITING_FENCE'),{code:'SKILL_DOMAIN_AWAITING_FENCE',expiresAt:expiry})
          }
          store.write(key,{settled:true,outcome:'NOT_COMMITTED',observedVersion:fence.version}); outstanding.delete(key)
        }
      }
    }
    const effectPost = async (id, action, body) => {
      checkLease()
      const receipt = await this.request(`${path}/effects/${id}/${action}`, 'POST', {
        executionId: command.executionId, snapshotSha256: command.snapshotDigest, fence, ...effectRequest(body)
      })
      checkLease()
      return effectReceipt(receipt)
    }
    const ctx = {
      registry: this.registry,
      runNative: request => {
        if (typeof this.runNative !== 'function') fail('SKILL_NATIVE_ADAPTER_MISSING')
        const mayStart = () => !resume || resume.allowedWork.includes('EXECUTE')
        const effects = new SkillEffects({ store, resume, checkLease, mayStart, now: () => this.now(),
          start: (id, body) => effectPost(id, 'start', body), report: (id, body) => effectPost(id, 'result', body) })
        return this.runNative({ ...request, store, effects, mayStartTurn: mayStart(), checkActive: checkLease,
          signal: executionAbort.signal, exchangeBusiness, bindInstallation })
      },
      claimOrResume: async () => {
        const attempted = store.read('attempt')
        // Write before claim; lost lease reply must use resume, not a new claim.
        if (!attempted) store.write('attempt', { schemaVersion: 1, executionId: command.executionId })
        proof = this.headers()
        if (attempted) {
          resume = await this.request(`${path}/resume`, 'POST', { executionId: command.executionId, snapshotSha256: command.snapshotDigest })
          if (!object(resume) || !Array.isArray(resume.allowedWork)) fail('SKILL_RESUME_INVALID')
        }
        if (resume?.turnFailureCode != null && !engineTerminalCodes.has(resume.turnFailureCode)) fail('SKILL_RESUME_INVALID')
        const knownTerminal = store.read('engine-failure')
        if (knownTerminal && resume?.turnFailureCode && knownTerminal.code !== resume.turnFailureCode) fail('SKILL_ENGINE_TERMINAL_INVALID')
        if (resume?.phase === 'CANCELLED') {
          // Only an authenticated response to this exact run/snapshot can retire recovery.
          // Never infer cancellation from a missing command, a revoked grant or a 404.
          if (resume.lease != null || resume.resultManifest != null || resume.allowedWork.length ||
              resume.turnFailureCode != null || !object(resume.effects) || Object.keys(resume.effects).length) fail('SKILL_RESUME_INVALID')
          const cancelled = { executionId: command.executionId, runId: command.runId,
            snapshotDigest: command.snapshotDigest, state: 'CANCELLED' }
          store.write('cancellation-receipt', cancelled)
          return { failureReceipt: cancelled }
        }
        if (resume?.phase === 'FAILED') {
          if (resume.lease != null || resume.resultManifest != null || resume.allowedWork.length) fail('SKILL_RESUME_INVALID')
          return { failureReceipt: await persistFailure(resume.turnFailureCode ?? null) }
        }
        const lease = resume ? resume.lease : await this.request(`${path}/lease`, 'POST', { commandId: command.commandId, messageId: command.messageId })
        if (!leaseValid(lease, command)) fail('SKILL_LEASE_UNCERTAIN')
        fence = { version: lease.version, token: lease.token }; expiry = lease.expiresAt; armLeaseExpiry()
        timer = setTimeout(() => { renewalPromise = renew() }, Math.max(1, Math.floor((expiry - Date.now()) / 2)))
        if (resume) {
          for (const [key,marker] of store.pendingDomainCalls()) outstanding.set(key,marker)
          await reconcileDomain()
        }
        if (resume?.turnFailureCode) {
          if (resume.phase !== 'RESULT_UNKNOWN' || resume.resultManifest != null || resume.allowedWork.some(work => work !== 'QUERY_EFFECT')) fail('SKILL_RESUME_INVALID')
          store.write('engine-failure', { code: resume.turnFailureCode, fence: { ...fence } })
          return { failureReceipt: await reportEngineTerminal(store.read('engine-failure')) }
        }
        return { resultManifest: resume?.resultManifest || null }
      },
      loadResult: async () => store.loadResult(),
      materializeAuthorizedInputs: async (_command, descriptor) => {
        checkLease()
        if (resume && !resume.allowedWork.includes('EXECUTE') && !resume.allowedWork.includes('RECOVER_LOCAL_RESULT')) fail('SKILL_RESULT_UNKNOWN')
        const snapshot = await this.request(`${path}/inputs`, 'POST', fence)
        const inputs = parseSkillInputSnapshot(snapshot, command, fence)
        const savedInputs = store.read('inputs-snapshot')
        if (savedInputs && skillDigest(savedInputs.inputs) !== skillDigest(inputs)) fail('SKILL_INPUT_SNAPSHOT_INVALID')
        if (!savedInputs) store.write('inputs-snapshot', { schemaVersion: 1, inputs })
        return this.materializeInputs(store, inputs, path, () => fence, checkLease, executionAbort.signal)
      },
      stageOutputs: async (_command, artifacts) => {
        for (const artifact of artifacts) {
          checkLease()
          const blob = store.verifyBlob(artifact.outputId, artifact), form = new FormData()
          // Native staging already owns the display name; retain it on the upload.
          // Older persisted artifacts have no displayName and keep their stable fallback.
          form.set('file', await openAsBlob(blob.path, { type: artifact.contentMimeType }), artifact.displayName || artifact.outputId)
          for (const [key, value] of Object.entries({ version: String(fence.version), token: fence.token, sha256: artifact.sha256, byteLength: artifact.byteLength })) form.set(key, value)
          const uploadStart = performance.now()
          let confirmed = false
          try {
            const staged = await this.request(`${path}/outputs/${artifact.outputId}/content`, 'POST', form, [200, 201])
            if (staged.outputId !== artifact.outputId || staged.sha256 !== artifact.sha256 || staged.byteLength !== artifact.byteLength
                || !['STAGED', 'COMMITTED'].includes(staged.state)) fail('SKILL_STAGE_UNCONFIRMED')
            confirmed = true
          } finally {
            if (artifact.contentMimeType === 'image/png') {
              try { store.write('image-upload-timing-' + artifact.sha256, { confirmed, durationMs: Math.round(performance.now() - uploadStart) }) } catch {}
            }
          }
        }
      },
      recoverCommittedResult: async (_command, descriptor, manifest) => {
        checkLease()
        const local = store.read('result') // committed bytes need not remain on this host
        return validateCommittedSkillResult(manifest, command, descriptor, resume?.phase, local)
      },
      commitResult: async (_command, manifest) => {
        checkLease()
        await reconcileDomain()
        const preimage = skillResultPayload(manifest), digest = skillDigest(preimage)
        const manifestId = `manifest_${digest}`
        const payload = { fence, snapshotSha256: command.snapshotDigest, data: preimage.data, artifacts: preimage.artifacts.map(item => ({ ...item, byteLength: String(item.byteLength) })), inputReceipts: preimage.inputReceipts, effectDependencies: preimage.effectDependencies }
        let receipt
        try { receipt = resultReceipt(await this.request(`${path}/result-commits/${manifestId}`, 'POST', payload)) } catch (original) {
          // Read back persistent server truth. Never restage or regenerate a committed result.
          let recovered
          try { recovered = await this.request(`${path}/resume`, 'POST', { executionId: command.executionId, snapshotSha256: command.snapshotDigest }) } catch { throw original }
          if (!recovered.resultManifest) throw original
          receipt = validateCommittedSkillResult(recovered.resultManifest, command, null, recovered.phase, manifest)
        }
        if (receipt?.manifestId !== manifestId || receipt.state !== 'RESULT_COMMITTED' || receipt.resultDigest !== digest
            || !['ARCHIVING', 'COMPLETE'].includes(receipt.phase)) fail('SKILL_COMMIT_UNCONFIRMED')
        return receipt
      },
      persistReceipt: async (_command, manifest, receipt) => {
        store.write('receipt', { schemaVersion: 1, executionId: command.executionId, snapshotDigest: command.snapshotDigest,
          localResultDigest: skillDigest(manifest), manifestId: receipt.manifestId, resultDigest: receipt.resultDigest,
          state: receipt.state, phase: receipt.phase })
        try {
          await this.onCommitted(command, receipt)
          store.releaseCommittedToolCopies(manifest)
        } catch { store.write('cleanup-pending', { schemaVersion: 1, code: 'SKILL_CLEANUP_PENDING' }) }
        // Leave checkpoint retention explicit. A receipt never clears another execution's tree.
      }
    }
    const persistFailure = async (engineCode, failureCode = null) => {
      const saved = { executionId: command.executionId, state: 'FAILED', failureCode, engineCode }
      store.write('failure-receipt', saved)
      try { await this.onFailed(command, saved) } catch { store.write('cleanup-pending', { schemaVersion: 1, code: 'SKILL_CLEANUP_PENDING' }) }
      return saved
    }
    const reportEngineTerminal = async terminal => {
      if (!engineTerminalCodes.has(terminal.code) || !fenceValid(terminal.fence)) fail('SKILL_ENGINE_TERMINAL_INVALID')
      // The fact is stable; a resumed execution must report under the newly
      // authorized lease, never reuse a previous runtime instance's fence.
      checkLease()
      await reconcileDomain()
      const receipt = await this.request(`${path}/failure`, 'POST', { fence: terminal.fence, code: terminal.code })
      if (!object(receipt) || receipt.executionId !== command.executionId || skillDigest(receipt.scope ?? null) !== skillDigest(command.scope)
          || receipt.runId !== command.runId || receipt.targetAgentId !== this.agentId
          || !['FAILED', 'QUEUED'].includes(receipt.state)) fail('SKILL_FAILURE_UNCONFIRMED')
      if (receipt.state === 'QUEUED') fail('SKILL_RESULT_UNKNOWN') // unresolved registered effects remain unknown
      if (receipt.failureCode !== 'AGENT_DELIVERY_FAILED') fail('SKILL_FAILURE_UNCONFIRMED')
      return persistFailure(terminal.code, receipt.failureCode)
    }
    try {
      const failureReceipt = store.read('failure-receipt') || store.read('cancellation-receipt')
      if (failureReceipt) return failureReceipt
      const terminal = store.read('engine-failure')
      if (terminal) {
        if (!engineTerminalCodes.has(terminal.code) || !fenceValid(terminal.fence)) fail('SKILL_ENGINE_TERMINAL_INVALID')
        const claim = await ctx.claimOrResume()
        if (claim.failureReceipt) return claim.failureReceipt
        if (claim.resultManifest) fail('SKILL_ENGINE_TERMINAL_INVALID')
        const rebound = { ...terminal, fence: { ...fence } }
        store.write('engine-failure', rebound)
        return await reportEngineTerminal(rebound)
      }
      try { return await executeSkill(command, ctx) } catch (error) {
        if (!engineTerminalCodes.has(error?.code) || !fence) throw error
        const terminal = { code: error.code, fence: { ...fence } }
        store.write('engine-failure', terminal)
        checkLease()
        return await reportEngineTerminal(terminal)
      }
    } finally { running = false; clearTimeout(timer); clearTimeout(expiryTimer); executionAbort.abort(); await renewalPromise }
  }
}
