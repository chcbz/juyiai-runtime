import { ModelTransition } from '../../codex-bridge/model-transition.mjs';
// Wire r1 boundary, API fixture87c894dc. One transport/client per full subject.
// Session credentials live only here; outbound work checkpoints hold no proof.
import { isManagementMessage } from '../../codex-bridge/skill-management-wire.mjs';
import { costProfileReporter } from '../../codex-bridge/cost-profile-report.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { toAgentWire, fromAgentWire } from '../../codex-bridge/agent-message-wire.mjs';
import { RuntimeV1Client, classifyRuntimeError, runtimeErrorFacts, runtimeAckWireContext } from './runtime-client.mjs';
const adapterError = code => Object.assign(new Error(code), { code });
// Correlate rejected transport bytes without logging payloads, identities or credentials.
// Keep the existing event code for consumers; decoderCode is an explicit safe allowlist.
const WIRE_REJECTION_CODES = new Set(['AGENT_MESSAGE_INVALID', 'SKILL_INSTALL_COMMAND_INVALID',
  'SKILL_RESULT_CONFLICT', 'SKILL_DOWNLOAD_FORBIDDEN', 'PROTOCOL_INVALID_MESSAGE',
  'PROTOCOL_VERSION_UNSUPPORTED', 'PROTOCOL_INVALID_JSON']);
const REJECTION_REASONS = new Set(['DATA_SHAPE','RETIRED_MANAGEMENT','PROBE_FIELDS','RESERVED_FIELD','REVISION',
  'TIME','RETIRED_COMMAND','CHAT_RECEIPT','REGISTRATION']);
const REJECTION_KINDS = new Set(['connected','ping','pong','agent_registered','agent_capability_index','agent_status',
  'agent_status_updated','agent_message_saved','chat_dispatch_acknowledged','task_reported','started','delta','done','stopped','protocol_error','other']);
export function rejectedWireFacts(bytes, error, subjectKey) {
  return { code: 'INVALID_JSON', decoderCode: WIRE_REJECTION_CODES.has(error?.code) ? error.code : 'WIRE_DECODE_FAILED',
    ...(error?.code === 'AGENT_MESSAGE_INVALID' && REJECTION_REASONS.has(error.reason) && REJECTION_KINDS.has(error.kind)
      ? { reason: error.reason, kind: error.kind } : {}),
    subjectKey, byteLength: Buffer.byteLength(bytes), wireSha256: createHash('sha256').update(bytes).digest('hex') };
}

const wait = (ms, signal) => new Promise(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true });
});

// Called only after the exact correlated authenticated registration ACK. The session
// response intentionally has no owner; take it from the server's installation-derived
// runtimeAuth receipt, never profile/model/presence. Return no credentials.
export function skillSessionBinding(receipt, session) {
  const auth = receipt?.runtimeAuth;
  if (!session || !auth || typeof auth !== 'object' || Array.isArray(auth) || auth.scheme !== 'native-runtime-v1'
      || typeof auth.ownerJiacn !== 'string' || !auth.ownerJiacn || auth.ownerJiacn !== auth.ownerJiacn.trim()
      || [...auth.ownerJiacn].length > 50 || /[\x00-\x1f\x7f]/u.test(auth.ownerJiacn)
      || auth.agentId !== session.canonicalAgentId
      || ['tenantId', 'clientId', 'installationId', 'hostId', 'runtimeInstanceId', 'sessionGeneration']
        .some(key => auth[key] !== session[key])) return null;
  return Object.freeze({ scope: Object.freeze({ tenantId: session.tenantId, clientId: session.clientId,
    ownerJiacn: auth.ownerJiacn, agentId: session.canonicalAgentId }), fence: Object.freeze({
    installationId: session.installationId, hostId: session.hostId,
    runtimeInstanceId: session.runtimeInstanceId, sessionGeneration: session.sessionGeneration }) });
}

export async function createExecutionAdapterFactory({ config, instanceId, apiOrigin, workspacePolicies,
  providerEnvironments, extractKnowledge, loadEngine, socketFactory, clientFactory, logger = () => {} } = {}) {
  const module = await (loadEngine || (() => import('../../codex-bridge/agent-client.mjs')))();
  const Socket = socketFactory || await module.loadWebSocketClient();
  const { RegistrationAckObserver } = await import('../../codex-bridge/registration-ack.mjs');
  const engine = module.createRuntimeExecutionHost({ agents: config.agents, runtimeInstanceId: instanceId,
    apiOrigin, workspacePolicies, providerEnvironments, webSocketClient: Socket, logger });
  const attached = new Map();
  const known = new Set(config.agents.map(agent => agent.subjectKey));
  let closing = false;
  return {
    flushEvidence: async ({ agent, ownerJiacn }) => {
      const { flushStoppedEvidence } = await import('./evidence-handover.mjs');
      return flushStoppedEvidence({ agent, ownerJiacn, apiOrigin, hostId: config.hostId, instanceId, clientFactory });
    },
    cleanPrivateData: async options => {
      const { cleanStoppedPrivateData } = await import('./private-data-cleanup.mjs');
      const policyId = options.agent.profile.workspacePolicyId;
      const policy = policyId ? workspacePolicies?.get(policyId) : null;
      if (policyId && !policy) throw adapterError('RUNTIME_CLEANUP_WORKSPACE_POLICY_REQUIRED');
      return cleanStoppedPrivateData({ ...options, apiOrigin, instanceId,
        publicFiles: options.agent.publicFiles,
        // codexWorkdir is the retained public project, including a managed Agent
        // without a workspace policy. Private materials have dedicated roots.
        publicRepositoryRoots: [...new Set([options.agent.profile.codexWorkdir, ...(policy ? [policy.repository, policy.root] : [])])],
        extractKnowledge, flushPlatformCosts: extractKnowledge?.flushPlatformCosts });
    },
    // Called only by the host's stopped CLEANED -> new relationship transition.
    // Does not enroll, attach a session, initialize an executor or invoke a model.
    admitRelationship: async ({ agent, previousAgent, operationId, previousOwnerJiacn, ownerJiacn }) => {
      if (closing || attached.has(agent.subjectKey)) throw adapterError('RUNTIME_EXECUTOR_SUBJECT_INVALID');
      const { stoppedSkillManager } = await import('./evidence-handover.mjs');
      const manager = stoppedSkillManager({ agent: previousAgent, apiOrigin, instanceId });
      if (manager) {
        manager.initialize();
        const identity = (entry, owner) => ({ tenantId: entry.manifest.tenantId, clientId: entry.manifest.clientId,
          ownerJiacn: owner, agentId: entry.manifest.canonicalAgentId, runtimeInstallationId: entry.manifest.installationId });
        await manager.admitRetiredRelationship({ operationId,
          previousIdentity: identity(previousAgent, previousOwnerJiacn), nextIdentity: identity(agent, ownerJiacn) });
      }
      engine.admitAgent(agent, previousAgent.manifest);
      known.add(agent.subjectKey);
    },
    createExecutor: options => {
      if (closing || attached.has(options.subjectKey)) throw adapterError('RUNTIME_EXECUTOR_SUBJECT_INVALID');
      if (!known.has(options.subjectKey)) { engine.addAgent(options.agent); known.add(options.subjectKey); }
      const executor = engine.createExecutor(options);
      const client = (clientFactory || (settings => new RuntimeV1Client(settings)))({ manifest: options.agent.manifest,
        apiBaseUrl: apiOrigin, stateDir: options.agent.stateRoot, hostId: config.hostId, runtimeInstanceId: instanceId });
      let socket = null; let observer = null; let abort = null; let loop = null; let channelConfirmed = false;
      let admitted = true; let activation = null; let resolveActivated; let rejectActivated; let closed = null;
      let lastPresenceSentAt = null; let lastPresenceAckAt = null; let channelState = 'initializing'; let lastFailure = null;
      let resultWorkEnabled = false;
      let nativeWorkEnabled = false, messageWorkEnabled = false;
      let positionWorkEnabled = false, positionDue = 0, positionDirty = false, positionFlight = null;
      // O(1) state per activated subject, no per-task subscriptions. Presence samples only after an
      // authenticated comparison requested observation. A new server session fences the entire sequence.
      let profileSequence = 0n, profileSha = null, recheckProfile = null;
      const observeProfile = sha => {
        if (profileSequence === 0n || profileSha !== sha) { profileSha = sha; profileSequence++; }
        return {sequence:profileSequence.toString(),profileSha256:profileSha};
      };
      const profileDigest = group => typeof group?.profileSha256 === 'string' && /^[0-9a-f]{64}$/.test(group.profileSha256) ? group.profileSha256 : null;
      let reportCosts = costProfileReporter();
      let confirmedCatalog = null, pendingCatalog = null, costsDeferred = false;
      const pricingReport = (healthy, catalog) => {
        pendingCatalog = catalog?.catalogRevision ?? null;
        costsDeferred = false;
        if (healthy) try {
          const profiles = executor.pricingProfiles?.(client.currentSession) ?? [];
          // The server validates costs before it commits this registration's catalog.
          // Never consume a new measured sequence against the previous installation.
          costsDeferred = pendingCatalog !== null && pendingCatalog !== confirmedCatalog && profiles.length > 0;
          if (!costsDeferred) return reportCosts(profiles);
        } catch { /* Missing evidence withdraws costs, never execution permission. */ }
        return reportCosts([]);
      };
      let registrationEpoch = 0;
      let managementSession = null; // Confirmed session authority survives catalog-only re-registration.
      const inFlightSkillReceipts = new Set();
      let ingress = Promise.resolve(); let requestTypes = []; let declaredHealthy = false; let registeredAt = null; let serviceReadyAt = null; let replay = null;
      const durable = () => executor.durableStateHealthy() === true;
      const usable = () => executor.readyCommandTypes().length > 0 || executor.chatReady() || executor.skillManagementReady?.() === true;
      const readyWithHealth = healthy => admitted && channelConfirmed && declaredHealthy && healthy && usable() && socket?.readyState === 1;
      const ready = () => admitted && channelConfirmed && declaredHealthy && readyWithHealth(durable());
      // A hint only invalidates discovery. The authenticated reconciler owns commands and receipts.
      const reconcilePositions = (hint = false) => {
        if (!executor.reconcilePositionSkills || !channelConfirmed) return;
        if (hint) positionDirty = true;
        if (positionFlight || !ready() || (positionWorkEnabled && !positionDirty && performance.now() < positionDue)) return;
        positionDirty = false;
        const session = client.currentSession;
        const run = async () => {
          try {
            const result = await executor.reconcilePositionSkills();
            if (session === client.currentSession) positionDue = result?.processed > 0 ? 0 : performance.now() + 300_000;
          } catch (error) {
            if (session === client.currentSession) positionDue = 0;
            if (error.status !== 404) logger('position-skill-reconciliation-deferred', { code: error.code || 'POSITION_UNAVAILABLE' });
          }
        };
        positionFlight = run().finally(() => {
          positionFlight = null;
          if (positionDirty) reconcilePositions();
        });
      };
      const send = envelope => {
        if (!client.currentSession || socket?.readyState !== 1) return false;
        if (isManagementMessage(envelope)) {
          if (envelope.messageType === 'command.ack' && executor.matchesSkillManagementAck?.(envelope) !== true) return false;
          if (envelope.messageType === 'work.result' && executor.matchesSkillInstallResult?.(envelope) !== true) return false;
          if (!['command.ack', 'work.result'].includes(envelope.messageType)) return false;
          // Credentials are transport-only; never rewrite immutable management facts.
          socket.send(JSON.stringify(toAgentWire(envelope))); return true;
        }
        if (envelope.messageType === 'command.ack') return false;
        const session = client.currentSession;
        const current = { ...envelope, tenantId: session.tenantId, clientId: session.clientId,
          agentId: session.canonicalAgentId, sourceAgentId: session.canonicalAgentId,
          hostId: session.hostId, sessionGeneration: session.sessionGeneration,
          installationId: session.installationId, runtimeInstanceId: session.runtimeInstanceId };
        socket.send(JSON.stringify(toAgentWire(current, session))); return true;
      };
      const register = () => {
        if (!client.currentSession || socket?.readyState !== 1) return false;
        const healthy = durable(); const retainConfirmed = channelConfirmed && declaredHealthy && healthy;
        declaredHealthy = healthy; requestTypes = healthy ? executor.readyCommandTypes() : [];
        const capabilities = executor.registrationPayload();
        const envelope = module.buildProtocolEnvelope('agent.register', { ...capabilities,
          ...(executor.resultWorkAvailable ? { resultWorkNotifications: 1 } : {}),
          ...(executor.messageWorkAvailable ? { messageWorkNotifications: 1 } : {}),
          ...(executor.reconcilePositionSkills ? { positionWorkNotifications: 1 } : {}), pricingProfiles: pricingReport(healthy, capabilities.skillExecution),
          messageId: randomUUID(), durableStateHealthy: healthy, readyCommandTypes: requestTypes }, executor.state().profile, instanceId);
        // Updating the capability catalog is not a new authenticated connection.
        // Initial registration/disconnect/rejection still withdraw authority; health
        // and actual executor capabilities remain part of ready() while ACK is pending.
        registrationEpoch++; observer.begin(envelope.messageId); channelConfirmed = retainConfirmed;
        if (!channelConfirmed) { positionWorkEnabled = false; positionDue = 0; resultWorkEnabled = false; messageWorkEnabled = false; nativeWorkEnabled = false; registeredAt = null; serviceReadyAt = null; }
        if (!send(envelope)) observer.sendFailed(envelope.messageId);
        return true;
      };
      const modelConfig = options.agent.profile?.modelSync;
      const models = modelConfig?.enabled === true ? new ModelTransition({
        current: ready, idle: () => executor.modelIdle(),
        prepare: (model, revision) => executor.prepareModel(model, revision, modelConfig),
        reread: () => { void api.heartbeat(); },
        refresh: () => { try { if (!register()) socket?.close(); } catch { socket?.close(); } },
        report: status => logger('runtime-model-transition', { subjectKey:options.subjectKey, status })
      }) : null;
      const transport = {
        ready, reportReady: () => admitted && channelConfirmed && !!client.currentSession && socket?.readyState === 1, send, readyCommandTypes: () => ready() ? executor.readyCommandTypes().filter(type => requestTypes.includes(type)) : [], headers: () => client.sessionHeaders(),
        acknowledge: (command, status, version) => client.acknowledge(runtimeAckWireContext(command), status, version, { signal: abort?.signal }), nativeFetch: (url, opts) => client.nativeFetch(url, opts),
        messageWorkEnabled: () => messageWorkEnabled,
        refreshCapabilities: register
      };
      // Resume can await this subject's durable/native reconciliation. Never let
      // that network work hold the shared presence loop or stack duplicate work.
      const resume = (heartbeat = false) => {
        if (replay || !admitted || !channelConfirmed) return;
        replay = Promise.resolve().then(() => executor.resume({ heartbeat })).catch(error => logger('runtime-replay-failed', { code: error.code || 'REPLAY_FAILED' }));
        void replay.finally(() => { replay = null; });
      };
      const disconnect = () => { resultWorkEnabled = false; models?.reset();
        reportCosts = costProfileReporter(); confirmedCatalog = pendingCatalog = null; costsDeferred = false;
        profileSequence=0n;profileSha=null;recheckProfile=null;registrationEpoch++; channelState = 'disconnected'; lastPresenceAckAt = null; registeredAt = null; serviceReadyAt = null; channelConfirmed = false; managementSession = null; observer?.disconnect(); executor.disconnected(); client.invalidateSession(); };
      const connectOnce = async signal => {
        channelState = 'connecting';
        const authStart=performance.now();
        const session = await client.session({ signal });
        try { logger('runtime-channel-timing',{subjectKey:options.subjectKey,phase:'authenticate',durationMs:performance.now()-authStart}); } catch {}
        const authenticated=performance.now(); let opened=null,reported=false;
        if (signal.aborted) return;
        observer = new RegistrationAckObserver({ agentId: session.canonicalAgentId, runtimeInstanceId: instanceId,
          sessionProof: session, logger: { log() {}, warn() {} } });
        const current = new Socket(client.websocketUrl(), client.websocketOptions()); socket = current;
        executor.attachSocket(current); executor.state().registration = observer; executor.bindTransport(transport);
        return new Promise((resolveConnection, rejectConnection) => {
          const stopped = () => current.close(); signal.addEventListener('abort', stopped, { once: true });
          let ended = false;
          const end = error => { if (ended) return; ended = true; signal.removeEventListener('abort', stopped); if (socket === current) disconnect(); error ? rejectConnection(error) : resolveConnection(); };
          current.on('open', () => { if (socket === current && !signal.aborted) { opened=performance.now();register(); } });
          current.on('error', error => { if (socket === current && !signal.aborted) logger('runtime-channel-error', runtimeErrorFacts(error)); });
          current.on('close', (code) => end(code === 1008 ? Object.assign(adapterError('RUNTIME_CHANNEL_REVOKED'), { status: 403 }) : null));
          current.on('unexpected-response', (_request, response) => { current.terminate(); end(Object.assign(adapterError('RUNTIME_HANDSHAKE_REJECTED'), { status: response.statusCode })); });
          current.on('message', bytes => {
            if (socket !== current || signal.aborted) return;
            let frame;
            try { frame = fromAgentWire(bytes.toString()); } catch (error) { logger('runtime-frame-rejected', rejectedWireFacts(bytes, error, options.subjectKey)); return; }
            if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
            const payload = frame;
            const proofMismatch = layer => {
              if (isManagementMessage(layer)) {
                if (layer.messageType === 'work.result.receipt') return executor.matchesSkillInstallReceipt?.(layer) === true ? null : 'correlationId';
                const data = layer.data;
                return Object.entries({ tenantId: session.tenantId, clientId: session.clientId, agentId: session.canonicalAgentId,
                  runtimeInstallationId: session.installationId }).find(([key, value]) => data[key] !== value)?.[0] || null;
              }
              if (Object.hasOwn(layer, 'runtimeInstallationId') && layer.runtimeInstallationId !== session.installationId) return 'runtimeInstallationId';
              if (layer.messageType === 'command.dispatch') {
                if (layer.tenantId !== session.tenantId) return 'tenantId';
                if (layer.clientId !== session.clientId) return 'clientId';
                if (layer.targetAgentId !== session.canonicalAgentId) return 'targetAgentId';
              }
              return ['installationId', 'tenantId', 'clientId', 'canonicalAgentId', 'hostId', 'runtimeInstanceId', 'sessionGeneration']
                .find(key => Object.hasOwn(layer, key) && layer[key] !== session[key]);
            };
            const mismatchField = proofMismatch(frame) || proofMismatch(payload);
            if (mismatchField) { logger('runtime-frame-rejected', { code: 'RUNTIME_FRAME_GENERATION_MISMATCH', field: mismatchField }); return; }
            // A type-only control event is not a business envelope. Check both
            // supported wrapper shapes: even null/invalid explicit messageType
            // must reach the original strict business validator, never be eaten
            // by a cosmetic control type (including registration/error replies).
            const layers = [frame, payload, frame.payload, payload.payload].filter(layer => layer && typeof layer === 'object' && !Array.isArray(layer));
            const declared = layers.filter(layer => Object.hasOwn(layer, 'messageType'));
            const typeOnlyControl = declared.length === 0;
            const registrationError = (frame.type === 'error' || frame.type === 'protocol_error'
              || !Object.hasOwn(frame, 'type') && frame.messageType === 'protocol.error')
              && declared.every(layer => layer.messageType === 'protocol.error');
            const observed = typeOnlyControl || registrationError ? observer.observe(frame) : null;
            if (observed === 'registered') {
              if (Object.hasOwn(payload, 'archiveJobDiscovery') && ![0, 1].includes(payload.archiveJobDiscovery)) {
                channelConfirmed = false; rejectActivated?.(adapterError('RUNTIME_REGISTRATION_SERVICE_INVALID')); current.close(); return;
              }
              // Historical capability fields are read-only compatibility; never restart retired jobs.
              if (payload.readyCommandTypes.length !== requestTypes.length || payload.readyCommandTypes.some(type => !requestTypes.includes(type)) || payload.durableStateHealthy !== declaredHealthy) {
                channelConfirmed = false; managementSession = null; rejectActivated?.(adapterError('RUNTIME_REGISTRATION_READINESS_MISMATCH')); current.close(); return;
              }
              channelConfirmed = true; managementSession = session; registeredAt = Date.now(); serviceReadyAt = ready() ? registeredAt : null;
              const positionStartup = !positionWorkEnabled && payload.positionWorkNotifications === 1;
              positionWorkEnabled = payload.positionWorkNotifications === 1;
              resultWorkEnabled = !!executor.resultWorkAvailable && payload.resultWorkNotifications === 1;
              messageWorkEnabled = !!executor.messageWorkAvailable && payload.messageWorkNotifications === 1;
              nativeWorkEnabled = payload.nativeWorkNotifications === 1;
              executor.bindWorkNotifications?.(nativeWorkEnabled ? 1 : null);
              // The first ACK supplies owner scope. If it starts a catalog measurement,
              // activation waits for the follow-up catalog registration ACK; otherwise the
              // shared host could freeze INITIALIZED while re-registration is in flight.
              confirmedCatalog = pendingCatalog;
              const measuring = executor.bindSkillSession?.(skillSessionBinding(payload, session)) === true;
              if (positionStartup) positionDirty = true;
              if (costsDeferred && !measuring && admitted && declaredHealthy) {
                // Only the correlated ACK reaches here. Re-read the current catalog and
                // measurements; never retain or replay a report across a skill change.
                try { if (!register()) current.close(); } catch { current.close(); }
                return;
              }
              if (!measuring) executor.bindResultWork?.(resultWorkEnabled);
              if (positionWorkEnabled && !measuring && positionDirty) reconcilePositions();
              if (models && !measuring && ready()) {
                models.registered(executor.state().profile.codexModel);
                void api.heartbeat();
              }
              if (!measuring) { if(!reported && opened!==null && ready()){ reported=true;try{logger('runtime-channel-timing',{subjectKey:options.subjectKey,phase:'registered-ready',socketOpenMs:opened-authenticated,registrationMs:performance.now()-opened})}catch{} } resolveActivated?.(); resume(); }
              return;
            }
            if (observed === 'rejected') {
              channelConfirmed = false; managementSession = null;
              // The observer has already checked this registration's exact trace and
              // session. A server-side availability failure is not a revocation.
              // Drop the old proof and reconnect through the existing backoff loop;
              // only a fresh authenticated registration ACK can restore readiness.
              if (payload.code === 'AGENT_REGISTRATION_UNAVAILABLE') {
                end(Object.assign(adapterError('RUNTIME_REGISTRATION_UNAVAILABLE'), { status: 503 }));
                current.close(); return;
              }
              rejectActivated?.(Object.assign(adapterError('RUNTIME_REGISTRATION_REJECTED'), { status: 403 }));
              current.close(1008); return;
            }
            if (typeOnlyControl && (frame.type === 'connected' || frame.type === 'agent_registered')) return;
            if (typeOnlyControl && frame.type === 'ping') { send({ schemaVersion: 1, messageType: 'pong', messageId: randomUUID(), correlationId: frame.messageId, requestId: frame.requestId }); return; }
            // Skill management keeps its existing authenticated subject while capability ACK is pending.
            // This never grants task readiness or admits a never-confirmed/replaced session.
            const managementFacts = isManagementMessage(frame) ? { subjectKey: options.subjectKey,
              wireSha256: createHash('sha256').update(bytes).digest('hex'), messageType: frame.messageType,
              commandId: frame.data.commandId } : null;
            const managementAuthorized = () => managementSession === session && !!managementFacts;
            if (!channelConfirmed && !managementAuthorized()) {
              if (managementFacts) logger('runtime-management-not-admitted', { ...managementFacts, code: 'CHANNEL_NOT_CONFIRMED' });
              return;
            }
            if (frame.messageType === 'runtime.model.changed') {
              if (models && ready() && frame.agentId === session.canonicalAgentId && frame.notificationVersion === 1
                  && ['tenantId','clientId','installationId','hostId','runtimeInstanceId','sessionGeneration'].every(key => frame[key] === session[key])) void api.heartbeat();
              return;
            }
            // Read-only, task preparation only. No command ingress, durable ACK, engine startup or remote action.
            if (frame.messageType === 'runtime.task.configuration.probe') {
              const instruction = frame.preparationKind === 'TASK_NATIVE_INSTRUCTION_V1';
              const pin = frame.instructionSkill;
              if (instruction && (!pin || typeof pin !== 'object' || Object.keys(pin).length !== 5
                  || !['installationId','key','version'].every(k => typeof pin[k] === 'string' && pin[k].trim() === pin[k] && pin[k].length)
                  || pin.policy !== 'NATIVE_SKILL_SCRIPT_V1' || typeof pin.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.packageSha256))) return;
              const keys=['messageType','messageId','requestId','installationId','tenantId','clientId','agentId','hostId','runtimeInstanceId','sessionGeneration','intentSha256','preparationKind','outputs',...(instruction?['instructionSkill']:[])];
              if (!ready() || !(instruction ? executor.comparePreparedInstruction : executor.comparePreparedLocalTask) || Object.keys(frame).some(k=>!keys.includes(k)) || frame.agentId!==session.canonicalAgentId
                  || ['installationId','tenantId','clientId','hostId','runtimeInstanceId','sessionGeneration'].some(k=>frame[k]!==session[k])
                  || (!instruction && frame.preparationKind!=='TASK_NATIVE_LOCAL_FILES_V1') || typeof frame.intentSha256!=='string' || !/^[0-9a-f]{64}$/.test(frame.intentSha256)
                  || !frame.outputs || !Object.hasOwn(frame.outputs,'dataSchema') || !Array.isArray(frame.outputs.mimeTypes)
                  || typeof frame.outputs.multiple!=='boolean' || typeof frame.outputs.artifactsRequired!=='boolean'
                  || Buffer.byteLength(bytes)>16384 || (frame.outputs.dataSchema!==null && (typeof frame.outputs.dataSchema!=='object'||Array.isArray(frame.outputs.dataSchema)))) return;
              // Keep only the last authenticated subject probe. Re-read registry and live profile
              // at presence; never replace a selected skill with a local-text baseline.
              const compare = instruction ? outputs => executor.comparePreparedInstruction(outputs,pin,session) : outputs => executor.comparePreparedLocalTask(outputs);
              recheckProfile = () => compare(frame.outputs);
              let measurement=null, sha=null;
              try {
                const group=recheckProfile();
                sha=profileDigest(group);
                if(sha && group?.version==='NATIVE_DISPATCH_GROUP_V1' && ['executionConfigSha256','routeSha256','toolConfigSha256'].every(k=>typeof group[k]==='string' && /^[0-9a-f]{64}$/.test(group[k])))
                  measurement={version:group.version,executionConfigSha256:group.executionConfigSha256,routeSha256:group.routeSha256,toolConfigSha256:group.toolConfigSha256,capturePolicyVersion:instruction?'NATIVE_PINNED_IMAGE_V1':'NATIVE_LOCAL_ARTIFACT_TEXT_V1'};
              } catch { /* drift or unavailable: never infer a configuration */ }
              send({messageType:'runtime.task.configuration.measured',messageId:randomUUID(),requestId:frame.requestId,correlationId:frame.messageId,intentSha256:frame.intentSha256,measurement,configurationEpoch:observeProfile(measurement?sha:null)});
              return;
            }
            // This is a lossy scheduling hint, never an executable command or durable ACK.
            if (frame.messageType === 'runtime.work.available') {
              const position = frame.lane === 'POSITION_SKILL';
              const result = frame.lane === 'RESULT_ACTION';
              const message = frame.lane === 'RESULT_MESSAGE';
              const enabled = result ? resultWorkEnabled : position ? positionWorkEnabled : message ? messageWorkEnabled :
                frame.lane === 'NATIVE_CONVERSATION' && nativeWorkEnabled;
              if (frame.notificationVersion !== 1 || !enabled
                  || frame.agentId !== session.canonicalAgentId
                  || ['installationId', 'tenantId', 'clientId', 'hostId', 'runtimeInstanceId', 'sessionGeneration']
                    .some(key => frame[key] !== session[key])) {
                logger('runtime-frame-rejected', { code: 'RUNTIME_WORK_HINT_INVALID' }); return;
              }
              if (result) { executor.resultWorkAvailable(); return; }
              if (message) { executor.messageWorkAvailable(); return; }
              if (position) { reconcilePositions(true); return; }
              const receivedAtMs = Date.now();
              if (typeof frame.messageId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(frame.messageId)) {
                try { logger('native-work-received', { messageId: frame.messageId, receivedAtMs }); } catch {}
              }
              executor.nativeWorkAvailable?.();
              return;
            }
            // AgentWebSocketHandler.updateAgentStatus sends copyTrace(presence)
            // plus agentId/status as agent_status_updated, without messageType.
            // Consume ONLY this receipt, after session gates, without granting
            // readiness, changing lifecycle state or re-registering. Unknown and
            // error frames still take the existing registration/business paths.
            if (typeOnlyControl && frame.type === 'agent_status_updated') {
              if (layers.some(proofMismatch) || payload.schemaVersion !== 1
                  || payload.agentId !== session.canonicalAgentId || payload.runtimeInstanceId !== session.runtimeInstanceId
                  || typeof payload.messageId !== 'string' || !payload.messageId.trim() || payload.messageId.trim() !== payload.messageId
                  || Buffer.byteLength(payload.messageId) > 128 || /[\x00-\x1f\x7f]/u.test(payload.messageId)
                  || !['online', 'busy', 'offline', 'error'].includes(payload.status)) {
                logger('runtime-frame-rejected', { code: 'RUNTIME_CONTROL_RECEIPT_INVALID' }); return;
              }
              // Do not log the frame, arbitrary trace fields, error text or tokens.
              lastPresenceAckAt = Date.now();
              if (models && payload.code === 'E0' && payload.status === 'online'
                  && ['installationId','hostId','sessionGeneration'].every(key => payload[key] === session[key])) {
                models.receive(payload.correlationId, payload.modelTarget);
              }
              logger('runtime-control-receipt', { type: 'agent_status_updated' }); return;
            }
            // Validated informational control events never enter the durable business processor.
            // Session proof checks above still apply. These events grant no readiness or ACK state.
            // chat.message.receipt MUST continue below to its persistence receipt handler.
            if (typeOnlyControl && ['agent_status', 'agent_capability_index', 'pong',
                'task_reported', 'chat_dispatch_acknowledged', 'protocol_error', 'error'].includes(frame.type)) {
              logger('runtime-control-receipt', { type: frame.type }); return;
            }
            // Results/CHAT persistence receipts remain WS business confirmations.
            // Commands go through the existing durable processor, never a new queue.
            if (frame.messageType === 'command.ack') return;
            if (managementFacts) logger('runtime-management-queued', managementFacts);
            const queuedAt = performance.now();
            const acceptCurrentFrame = async () => {
              if (socket === current && current.readyState === 1 && client.currentSession === session && (channelConfirmed || managementAuthorized()) && !signal.aborted) {
                const beganAt = performance.now();
                const result = await executor.acceptFrame(frame);
                if (managementFacts) { try { logger('runtime-management-timing', { ...managementFacts, queueWaitMs: beganAt - queuedAt, handlerMs: performance.now() - beganAt }); } catch {} }
                if (managementFacts) logger('runtime-management-handled', managementFacts);
                return result;
              }
              if (managementFacts) logger('runtime-management-not-admitted', { ...managementFacts, code: 'SESSION_NO_LONGER_CURRENT' });
            };
            const rejected = error => logger('runtime-frame-rejected', { code: error.code || 'INVALID_FRAME', ...(managementFacts || {}) });
            if (managementFacts && frame.messageType === 'work.result.receipt') {
              // Exact durable-result correlation and session gates were checked above.
              // Catalog refresh is outside the manager transaction: do not make an
              // already committed receipt wait for it. The manager's own tail/lock
              // still serializes receipt writes with downloads, switches and commands.
              const pending = Promise.resolve().then(acceptCurrentFrame).catch(rejected);
              inFlightSkillReceipts.add(pending);
              const retire = () => inFlightSkillReceipts.delete(pending);
              void pending.then(retire, retire);
            } else {
              ingress = ingress.catch(() => {}).then(acceptCurrentFrame).catch(rejected);
            }
          });
          if (signal.aborted) current.close();
        });
      };
      const startChannel = () => {
        if (loop) return activation;
        abort = new AbortController(); activation = new Promise((resolve, reject) => { resolveActivated = resolve; rejectActivated = reject; });
        loop = (async () => {
          let attempt = 0;
          while (!abort.signal.aborted) {
            try { await connectOnce(abort.signal); attempt = 0; }
            catch (error) {
              if (abort.signal.aborted) break;
              lastFailure = runtimeErrorFacts(error);
              const category = lastFailure.category;
              if (!['transient-network', 'transient-http'].includes(category)) { channelState = 'isolated'; rejectActivated(error); admitted = false; logger('runtime-agent-isolated', { subjectKey: options.subjectKey, ...lastFailure }); return; }
              channelState = 'retrying';
              logger('runtime-channel-retry', { subjectKey: options.subjectKey, ...lastFailure });
            }
            if (!abort.signal.aborted) await wait(Math.min(1000 * 2 ** Math.min(attempt++, 6), 60000), abort.signal);
          }
        })();
        return activation;
      };
      const api = {
        initialize: () => executor.initialize(), activate: async () => { await startChannel(); }, ready,
        pause: async () => { admitted = false; executor.state()?.processor.pause(); },
        heartbeat: async () => {
          if (!client.currentSession || socket?.readyState !== 1) return;
          const healthy = durable();
          // Before the first connection ACK, silence is not an offline declaration.
          // Catalog-only refresh keeps the confirmed session online; actual health
          // loss/pause still withdraws readiness and is reported immediately.
          if (healthy && declaredHealthy && admitted && usable() && !channelConfirmed) return;
          let epoch = null;
          if (profileSequence !== 0n) {
            let sha=null;
            if (readyWithHealth(healthy)) try {
              sha=profileDigest(recheckProfile?.());
            } catch { /* a changed/unavailable toolchain withdraws, never warms the engine */ }
            epoch=observeProfile(sha);
          }
          const presence = module.buildProtocolEnvelope('agent.presence', { messageId:randomUUID(), ...(epoch?{configurationEpoch:epoch}:{}),
            ...(models ? { modelSync:1, modelTransition:models.snapshot() } : {}),
            status: readyWithHealth(healthy) ? 'online' : 'offline', durableStateHealthy: healthy }, executor.state().profile, instanceId);
          models?.sent(presence.messageId);
          if (send(presence)) lastPresenceSentAt = Date.now();
          // Health revocation never removes authorization to report known outcomes.
          if (!healthy) { declaredHealthy = false; executor.suspendAdmission(); }
          else if (!declaredHealthy) register();
          if (channelConfirmed) {
            resume(true);
            reconcilePositions();
          }
        },
        close: () => {
          if (!closed) closed = (async () => {
            admitted = false; abort?.abort(); socket?.close(); rejectActivated?.(adapterError('RUNTIME_CHANNEL_STOPPED'));
            await loop; await ingress; await Promise.allSettled([...inFlightSkillReceipts]); await replay; await models?.close(); await executor.close(); client.invalidateSession();
            if (attached.get(options.subjectKey) === api) { attached.delete(options.subjectKey); known.delete(options.subjectKey); }
          })().catch(error => { closed = null; throw error; });
          return closed;
        },
        cancelActivation: () => { admitted = false; abort?.abort(); socket?.close(); rejectActivated?.(adapterError('RUNTIME_CHANNEL_STOPPED')); },
        health: () => { const isReady = ready(); return ({ subjectKey: options.subjectKey, agentId: options.agent.manifest.canonicalAgentId,
          connected: !!client.currentSession && socket?.readyState === 1, registered: channelConfirmed,
          ready: isReady, channelState: isReady ? 'ready' : channelState,
          ...(models ? { modelTransition:models.snapshot() } : {}), lastPresenceSentAt, lastPresenceAckAt, lastFailure }); },
        sessionGeneration: () => client.lastGeneration,
        evidence: () => {
          if (!ready() || !registeredAt || !serviceReadyAt || !client.currentSession) return null;
          const { installationId, tenantId, clientId, canonicalAgentId, hostId, runtimeInstanceId, sessionGeneration } = client.currentSession;
          return { installationId, tenantId, clientId, canonicalAgentId, hostId, runtimeInstanceId, sessionGeneration,
            registeredAt, serviceReadyAt, executorReady: true, durableReady: true };
        },
        state: () => executor.state()
      };
      attached.set(options.subjectKey, api); return api;
    },
    health: () => [...attached.values()].map(executor => executor.health()),
    heartbeat: () => Promise.allSettled([...attached.values()].map(executor => executor.heartbeat())),
    close: async () => { closing = true; await Promise.all([...attached.values()].map(executor => executor.close())); await engine.close(); }
  };
}

// Authoritative unified execution-library catalog, not the retired installer list.
// No legacy auth templates/broker/install tools, private state or wildcard copy.
// Model/provider configuration is distinct from Agent transport credentials.
export const EXECUTION_PAYLOAD_FILES = Object.freeze([
  ".gitignore",
  "agent-client.mjs",
  "agent-message-wire.mjs",
  "api-envelope.mjs",
  "message-envelope.mjs",
  "native-json.mjs",
  "native-poll-diagnostic.mjs",
  "native-conversation-wakeup.mjs",
  "native-artifact-snapshot.mjs",
  "native-artifact-session.mjs",
  "tool-result-preview.mjs",
  "native-output-format.mjs",
  "native-image-invocation.mjs",
  "native-installed-capability.mjs",
  "native-host-job.mjs",
  "native-image-adapter.mjs",
  "native-image-tool.mjs",
  "native-image-transport.mjs",
  "native-office-format.mjs",
  "native-execution.mjs",
  "team-node.mjs",
  "team-node-wire.mjs",
  "team-node-synthetic.py",
  "native-message.mjs",
  "native-video.mjs",
  "native-smtp.mjs",
  "fixed-output.mjs",
  "program-executor.mjs",
  "cost-profile-report.mjs",
  "native-installation-selection.mjs",
  "execution-business-api.mjs",
  "metered-cost-route.mjs",
  "metered-capture-files.mjs",
  "metered-capture-closure.mjs",
  "metered-image-reference.mjs",
  "metered-usage-delivery.mjs",
  "metered-request-capture.mjs",
  "metered-responses-route.mjs",
  "metered-response-observation.mjs",
  "metered-response-json.mjs",
  "metered-usage-attribution.mjs",
  "metered-request-scope.mjs",
  "native-usage-receipts.mjs",
  "provider-usage-receipts.mjs",
  "chat-usage-delivery.mjs",
  "native-skill-config.mjs",
  "skill-inventory.mjs",
  "native-execution-profile.mjs",
  "native-document-toolchain.mjs",
  "native-release-readiness.mjs",
  "model-transition.mjs",
  "model-candidate.mjs",
  "native-browser-toolchain.mjs",
  "app-server-adapter.mjs",
  "app-server-usage.mjs",
  "sandbox-startup.mjs",
  "app-server-integrity-worker.mjs",
  "executable-integrity.mjs",
  "chat-runtime.mjs",
  "chat-context-delivery.mjs",
  "conversation-tools.mjs",
  "codex-home.example.toml",
  "contracts/api-hosted-wire-v1.json",
  "contracts/api-hosted-wire-v1.provenance.json",
  "controlled-image-bounty-capability.mjs",
  "controlled-image-bounty-v3-capability.mjs",
  "controlled-image-gpt-cli-config.mjs",
  "controlled-image-gpt-cli-egress-gate.mjs",
  "controlled-image-http-config.mjs",
  "controlled-image-http-provider-binding.mjs",
  "controlled-image-v3-files.mjs",
  "conversation-native.mjs",
  "conversation-reference-inputs-v3.mjs",
  "conversation-reference-inputs.mjs",
  "evidence/typed-inspection-local-image-gpt-5.6-terra-1f95df2.json",
  "juyiting-action-outcome.mjs",
  "juyiting-review-basis.mjs",
  "juyiting-typed-outcome-stream.mjs",
  "juyiting-typed-outcome.mjs",
  "managed-chat-scope-config.mjs",
  "managed-image-scope-config.mjs",
  "managed-image-scopes.example.json",
  "native-bounty-capability.mjs",
  "package-lock.json",
  "package.json",
  "registration-ack.mjs",
  "report-outbox.mjs",
  "skill-install-manager.mjs",
  "materials-input.mjs",
  "image-input.mjs",
  "image-input-file.mjs",
  "materials-chat.mjs",
  "chat-material-byte-cache.mjs",
  "action-chat-final.mjs",
  "skill-bindings.mjs",
  "skill-runners/local-script.mjs",
  "skill-runners/local-tool-measurement.mjs",
  "skill-runners/image-http-codec.mjs",
  "skill-config-candidate.mjs",
  "skill-conversation.mjs",
  "skill-usage-delivery.mjs",
  "skill-executor.mjs",
  "position-skill-reconciler.mjs",
  "skill-execution-store.mjs",
  "skill-manifest.mjs",
  "skill-registry.mjs",
  "skill-management-wire.mjs",
  "schemas/management-contract-v1.schema.json",
  "schemas/execution-binding-v6.schema.json",
  "schemas/skill-manifest-v1.schema.json",
  "toolchain/delivery_tool.py",
  "toolchain/document_probe.py",
  "toolchain/pdf-probe.mjs",
  "toolchain/documents/README.md",
  "toolchain/requirements.txt",
  "toolchain/browser-session.mjs",
  "toolchain/browser-probe.mjs",
  "toolchain/browser-fonts.conf",
  "toolchain/browser/README.md",
  "toolchain/browser/package.json",
  "toolchain/browser/package-lock.json",
  "toolchain/browser/sources.json",
  "typed-inspection-input-carriers.mjs",
  "typed-inspection-network.mjs",
  "typed-inspection-profile.mjs",
  "isolated-engine-profile.mjs",
  "model-auth.mjs",
  "native-execution-runtime.mjs",
  "typed-inspection-runtime.mjs",
  "native-api-origin.mjs",
  "workspace-manager.mjs",
  "workspace-policies.example.json"
]);

// Reject accidentally collated historical entrypoints/tools even when their files
// are not imported. lstat also detects symlinks/dangling links without following.
export const RETIRED_EXECUTION_PAYLOAD_PATHS = Object.freeze([
  'README.md', 'codex-profiles.conf', 'env.example', '.env.example',
  'managed-host.mjs', 'install-candidate', 'install-policy-check.mjs',
  'migrate-ack-high-water.mjs', 'contracts/probes'
]);

const payloadError = code => Object.assign(new Error(code), { code });

// Offline collation only. Does not install packages, initialize an engine or
// adopt an existing release. Layout: artifact/runtime + artifact/codex-bridge.
export async function collateExecutionPayload(sourceRoot, targetRoot) {
  const { constants, lstat, mkdir, open, realpath } = await import('node:fs/promises');
  const { dirname, resolve } = await import('node:path');
  const source = await realpath(sourceRoot);
  if (source !== resolve(sourceRoot)) throw payloadError('RUNTIME_PAYLOAD_SOURCE_UNSAFE');
  if (resolve(targetRoot) !== targetRoot || await realpath(dirname(targetRoot)) !== dirname(targetRoot)) throw payloadError('RUNTIME_PAYLOAD_TARGET_UNSAFE');
  await mkdir(targetRoot, { mode: 0o755 }); // no recursive adoption of an existing target
  for (const relativePath of EXECUTION_PAYLOAD_FILES) {
    const path = resolve(source, relativePath);
    if (await realpath(path) !== path) throw payloadError('RUNTIME_PAYLOAD_SOURCE_UNSAFE');
    const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await input.stat({ bigint: true });
      if (!stat.isFile()) throw payloadError('RUNTIME_PAYLOAD_SOURCE_UNSAFE');
      const bytes = await input.readFile();
      const after = await input.stat({ bigint: true });
      const current = await lstat(path, { bigint: true });
      if (stat.dev !== current.dev || stat.ino !== current.ino || stat.mtimeNs !== after.mtimeNs
          || stat.ctimeNs !== after.ctimeNs || stat.size !== after.size) throw payloadError('RUNTIME_PAYLOAD_SOURCE_CHANGED');
      const outputPath = resolve(targetRoot, relativePath);
      await mkdir(dirname(outputPath), { recursive: true, mode: 0o755 });
      const output = await open(outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        relativePath === 'toolchain/delivery_tool.py' ? 0o755 : 0o644);
      try { await output.writeFile(bytes); await output.sync(); } finally { await output.close(); }
    } finally { await input.close(); }
  }
  return validateExecutionPayload(targetRoot, { dependencies: false, toolchain: false });
}

export async function validateExecutionPayload(root, { dependencies = true, toolchain = true } = {}) {
  const { lstat, readFile, realpath } = await import('node:fs/promises');
  const { dirname, relative, resolve } = await import('node:path');
  const canonical = await realpath(root);
  if (canonical !== resolve(root)) throw payloadError('RUNTIME_PAYLOAD_ROOT_UNSAFE');
  const known = new Set(EXECUTION_PAYLOAD_FILES);
  const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const requirements = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
  if (['start', 'prestart', 'poststart'].some(key => Object.hasOwn(packageJson.scripts || {}, key))
      || Object.hasOwn(packageJson, 'bin')) throw payloadError('RUNTIME_PAYLOAD_LEGACY_ENTRY_FORBIDDEN');
  for (const retiredPath of RETIRED_EXECUTION_PAYLOAD_PATHS) {
    try { await lstat(resolve(root, retiredPath)); } catch (cause) { if (cause.code === 'ENOENT') continue; throw cause; }
    throw payloadError('RUNTIME_PAYLOAD_LEGACY_ENTRY_FORBIDDEN');
  }
  for (const relativePath of EXECUTION_PAYLOAD_FILES) {
    const path = resolve(root, relativePath);
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw payloadError('RUNTIME_PAYLOAD_FILE_UNSAFE');
    if (!relativePath.endsWith('.mjs')) continue;
    const source = await readFile(path, 'utf8');
    // All existing engine imports are literal. Refuse a dangling relative import
    // or undeclared package; Node's own resolver is additionally tested at import.
    const imports = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+)['"]/g)].map(match => match[1]);
    for (const specifier of imports) {
      if (specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.')) {
        if (!known.has(relative(root, resolve(dirname(path), specifier)))) throw payloadError('RUNTIME_PAYLOAD_IMPORT_MISSING');
      } else {
        // Node package subpaths (including scoped packages) use the declared
        // package's dependency; actual export resolution remains Node's job.
        const parts = specifier.split('/');
        const packageName = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (!Object.hasOwn(packageJson.dependencies || {}, packageName)) throw payloadError('RUNTIME_PAYLOAD_DEPENDENCY_UNDECLARED');
      }
    }
  }
  for (const privatePath of ['.env', 'runtime.env', 'data', 'codex-session-map.json']) {
    try { await lstat(resolve(root, privatePath)); } catch (cause) { if (cause.code === 'ENOENT') continue; throw cause; }
    throw payloadError('RUNTIME_PAYLOAD_PRIVATE_STATE_FORBIDDEN');
  }
  if (dependencies) {
    // Includes transitive lock entries, not only the two direct dependencies.
    for (const [path, expected] of Object.entries(requirements.packages || {})) {
      if (!path) continue;
      if (!path.startsWith('node_modules/') || expected.link || !expected.integrity) throw payloadError('RUNTIME_DEPENDENCY_LOCK_INVALID');
      const packagePath = resolve(root, path, 'package.json');
      if (await realpath(packagePath) !== packagePath || !(await lstat(packagePath)).isFile()) throw payloadError('RUNTIME_DEPENDENCY_PATH_UNSAFE');
      const installed = JSON.parse(await readFile(packagePath, 'utf8'));
      if (installed.version !== expected.version) throw payloadError('RUNTIME_DEPENDENCY_VERSION_MISMATCH');
    }
  }
  if (toolchain) {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const environmentRoot = resolve(root, '.toolchain');
    const python = resolve(environmentRoot, 'bin/python');
    const resolvedPython = await realpath(python);
    if (await realpath(environmentRoot) !== environmentRoot || !resolvedPython.startsWith(`${environmentRoot}/`)
        || !(await lstat(resolvedPython)).isFile()) throw payloadError('RUNTIME_TOOLCHAIN_PATH_UNSAFE');
    const environment = { PATH: process.env.PATH || '', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' };
    // The existing helper checks real format imports; also prove the six pinned
    // distribution versions, not merely that similarly named imports exist.
    await promisify(execFile)(python, ['-c',
      'import pkg_resources, sys\nfor line in open(sys.argv[1]):\n line = line.strip()\n if line and not line.startswith("#"):\n  name, version = line.split("==")\n  assert pkg_resources.get_distribution(name).version == version, "PINNED_TOOLCHAIN_VERSION_MISMATCH"',
      resolve(root, 'toolchain/requirements.txt')], { env: environment });
    await promisify(execFile)(python, [resolve(root, 'toolchain/delivery_tool.py'), 'health'], { env: environment });
  }
  return Object.freeze({ payloadCount: known.size, dependenciesValidated: dependencies, toolchainValidated: toolchain });
}
