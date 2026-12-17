// Outbound transport for the existing HostingControl lifecycle. No listener,
// business execution authority, payment decisions or second lifecycle journal.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { encodeHttpRequest, decodeHttpResponse } from './api-envelope.mjs';
import { validateMessage } from './message-envelope.mjs';
import { validateHostingRequest, hostingReply } from './hosting-wire.mjs';
import { exactHostingId, hostingError } from './hosting-config.mjs';
import { normalizeRuntimeOrigin, classifyRuntimeError } from './runtime-client.mjs';
import { readPrivateJson, writePrivateJson } from './security.mjs';
import { acquireRuntimeOwnership } from './runtime-host.mjs';
import { stableJson } from './manifest.mjs';

export const HOSTING_EXCHANGE_PATH = '/agent/runtime/v1/hosting/exchanges';
const WAIT_PREFERENCE = 'wait=15';
const subjectFields = ['tenantId', 'clientId', 'ownerJiacn', 'canonicalAgentId'];
const tokenPattern = /^rth1_[0-9a-f]{64}$/;
const fail = code => { throw hostingError(code); };
const same = (a, b) => stableJson(a) === stableJson(b);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const wait = (ms, signal) => new Promise(done => {
  if (signal.aborted) return done();
  const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); done(); };
  const timer = setTimeout(stop, ms); signal.addEventListener('abort', stop, { once: true });
});

/** One immutable Agent authorization on the existing RuntimeHost. API owns
 * SETUP/CONTROL admission; transport identity never changes at payment. */
export class HostingOutbound {
  constructor({ control, authorization, credential, stateRoot, apiOrigin, fetchFn = fetch, logger = () => {} }) {
    if (!control || !object(authorization) || !exactHostingId(authorization.authorizationId)
        || !tokenPattern.test(credential?.token)
        || Object.keys(authorization).sort().join(',') !== ['authorizationId', 'hostId', ...subjectFields].sort().join(',')
        || subjectFields.some(field => !exactHostingId(authorization[field]))
        || authorization.hostId !== control.host.config.hostId
        || credential.host.hostId !== authorization.hostId
        || ['tenantId', 'clientId'].some(key => authorization[key] !== credential.host[key])
        || credential.host.mode === 'local' && authorization.ownerJiacn !== credential.host.ownerJiacn)
      fail('HOSTING_OUTBOUND_AUTHORIZATION_INVALID');
    this.origin = normalizeRuntimeOrigin(apiOrigin);
    const url = new URL(this.origin);
    if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) fail('HOSTING_OUTBOUND_HTTPS_REQUIRED');
    this.control = control; this.authorization = Object.freeze({ ...authorization }); this.credential = credential;
    this.identity = Object.freeze(Object.fromEntries(['authorizationId', 'hostId', ...subjectFields].map(key => [key, authorization[key]])));
    this.stateRoot = stateRoot; this.path = resolve(stateRoot, 'hosting-exchange.json');
    this.fetchFn = fetchFn; this.logger = logger; this.release = null; this.state = null; this.active = false;
  }

  async initialize() {
    if (this.release || !this.control.release || !this.control.host.releaseHost) fail('HOSTING_OUTBOUND_OWNERSHIP_REQUIRED');
    this.release = await acquireRuntimeOwnership(this.stateRoot, { hostId: this.identity.hostId,
      instanceId: this.control.host.instanceId, subjectKey: `hosting:${this.identity.authorizationId}` });
    try {
      this.state = await readPrivateJson(this.path, null);
      if (this.state === null) {
        this.state = { formatVersion: 1, identity: this.identity, command: null, result: null };
        await writePrivateJson(this.path, this.state, { exclusive: true });
      }
      this.validateState(this.state);
      return this;
    } catch (error) { await this.release(); this.release = null; throw error; }
  }

  validateCommand(command) {
    const request = validateHostingRequest(command);
    if (subjectFields.filter(field => field !== 'canonicalAgentId' || request.method !== 'capabilities')
      .some(field => request[field] !== this.identity[field])) fail('HOSTING_OUTBOUND_SUBJECT_REJECTED');
    return request;
  }

  validateState(state) {
    if (!object(state) || state.formatVersion !== 1 || !same(state.identity, this.identity)
        || !Object.hasOwn(state, 'command') || !Object.hasOwn(state, 'result')) fail('HOSTING_OUTBOUND_STATE_INVALID');
    if (state.command !== null) this.validateCommand(state.command);
    if (state.result !== null) {
      validateMessage(state.result);
      if (!state.command || state.result.correlationId !== state.command.messageId
          || state.result.requestId !== state.command.requestId || state.result.code !== 'E0'
          || state.result.messageType !== `${state.command.messageType}.result`) fail('HOSTING_OUTBOUND_STATE_INVALID');
    }
  }

  async persist(next) {
    this.validateState(next);
    // Do not process/send another command after an uncertain journal write.
    try { await writePrivateJson(this.path, next); this.state = next; }
    catch (cause) { this.state = null; throw cause; }
  }

  async executePending() {
    if (this.state.command === null || this.state.result !== null) return;
    const request = this.validateCommand(this.state.command);
    // Existing methods reconcile exact lifecycle operation IDs. On a crash
    // before response persistence, recover that same operation, never a new one.
    // Errors remain pending/unknown; never invent FAILED_NO_EFFECT or cleanup.
    const result = hostingReply(this.state.command, await this.control.handle(request, this.identity));
    await this.persist({ ...this.state, result });
  }

  async exchange(signal, allowWait = false) {
    if (this.active) fail('HOSTING_OUTBOUND_BUSY');
    if (!this.release || !this.state || !this.control.release || this.control.closing
        || !this.control.host.releaseHost || this.control.host.stopping) fail('HOSTING_OUTBOUND_OWNERSHIP_REQUIRED');
    this.active = true;
    try {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const requestId = randomUUID();
      const preferWait = allowWait && this.state.command === null && this.state.result === null;
      const response = await this.fetchFn(`${this.origin}${HOSTING_EXCHANGE_PATH}`, {
        method: 'POST', redirect: 'error',
        signal: preferWait ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : signal,
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId,
          ...(preferWait ? { Prefer: WAIT_PREFERENCE } : {}),
          Authorization: `RuntimeHosting ${this.credential.token}` },
        body: JSON.stringify(encodeHttpRequest({ authorizationId: this.identity.authorizationId,
          hostId: this.identity.hostId, runtimeInstanceId: this.control.host.instanceId, result: this.state.result }, requestId))
      });
      const reply = decodeHttpResponse(await response.text(), { status: response.status, requestId,
        responseRequestId: response.headers.get('x-request-id') ?? undefined }).value;
      if (!object(reply) || reply.authorizationId !== this.identity.authorizationId || reply.hostId !== this.identity.hostId
          || !Object.hasOwn(reply, 'acknowledgedMessageId') || !Object.hasOwn(reply, 'command')) fail('HOSTING_OUTBOUND_REPLY_INVALID');
      const pending = this.state.result;
      if (reply.acknowledgedMessageId !== null && reply.acknowledgedMessageId !== pending?.messageId)
        fail('HOSTING_OUTBOUND_ACK_INVALID');
      const acknowledged = pending !== null && reply.acknowledgedMessageId === pending.messageId;
      if (reply.command !== null) {
        this.validateCommand(reply.command);
        if (this.state.command && reply.command.messageId === this.state.command.messageId) {
          if (!same(reply.command, this.state.command)) fail('HOSTING_OUTBOUND_COMMAND_CONFLICT');
          // A duplicate command is an explicit request to replay the same result,
          // even when the previous result was acknowledged in this response.
          await this.executePending(); // Fresh API authorization precedes interrupted-command recovery.
          return;
        }
        if (this.state.command && !pending) fail('HOSTING_OUTBOUND_COMMAND_PENDING');
        if (pending && !acknowledged) fail('HOSTING_OUTBOUND_RESULT_PENDING');
      }
      if (this.state.command && !pending) return; // Unknown execution is not an empty queue.
      if (pending && !acknowledged) return; // Never drop an unconfirmed result on an empty poll.
      // Only a validated empty response against a clean journal is idle. An ACK
      // still needs a durable clear, even if it delivered no next command.
      if (!pending && reply.command === null) {
        return preferWait && response.headers.get('preference-applied') === WAIT_PREFERENCE ? 'recheck' : 'idle';
      }
      await this.persist({ ...this.state, command: reply.command, result: null });
      await this.executePending();
    } finally { this.active = false; }
  }

  async run({ signal, pollIntervalMs = 1000, waitFn = wait }) {
    if (!signal || !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) fail('HOSTING_OUTBOUND_RUN_INVALID');
    // This host credential cannot receive commands on an enrolled Agent's socket.
    // Bound the extra discovery delay, without speeding up slower configurations.
    const idleLimitMs = Math.max(pollIntervalMs, 5000);
    let delayMs = pollIntervalMs;
    let previousFastWake = false;
    while (!signal.aborted) {
      const previousResult = this.state?.result;
      let outcome;
      const started = performance.now();
      try { outcome = await this.exchange(signal, pollIntervalMs <= 15000); }
      catch (cause) {
        if (signal.aborted) return;
        const category = cause?.name === 'TimeoutError' ? 'transient-network' : classifyRuntimeError(cause).kind;
        if (!['transient-network', 'transient-http'].includes(category)) throw cause;
        // No message, URL, token, command content or raw exception in diagnostics.
        this.logger('hosting-outbound-retry', { category });
      }
      if (outcome !== 'idle') delayMs = pollIntervalMs;
      // A wakeup is not a command. Re-authenticate immediately, but guard
      // against a proxy erroneously echoing the preference on every reply.
      const fastWake = outcome === 'recheck' && performance.now() - started < pollIntervalMs;
      const throttle = fastWake && previousFastWake;
      previousFastWake = fastWake;
      if (outcome === 'recheck' && !throttle) continue;
      // Send a newly persisted receipt immediately. An unchanged receipt (lost
      // ACK or duplicate command) must still wait, never spin on the server.
      if (this.state?.result && this.state.result !== previousResult) continue;
      if (!signal.aborted) await waitFn(delayMs, signal);
      if (outcome === 'idle') delayMs = Math.min(idleLimitMs, delayMs * 2);
    }
  }

  async close() {
    if (this.active) fail('HOSTING_OUTBOUND_BUSY'); // Abort/join the caller's run before releasing its writer.
    await this.release?.(); this.release = null; this.state = null;
  }
}
