#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readRuntimeHostConfig, readConcurrencyUpdate } from './lib/manifest.mjs';
import { readPrivateJson, createLogger, readEnrollmentSecret, readRuntimeProviderEnvironments, writePrivateJson } from './lib/security.mjs';
import { classifyRuntimeError, RuntimeV1Client } from './lib/runtime-client.mjs';
import { RuntimeHost } from './lib/runtime-host.mjs';
import { createExecutionAdapterFactory } from './lib/execution-adapter.mjs';
import { createHostingControlServer } from './lib/hosting-server.mjs';
import { readKnowledgeMaintenanceConfig, createKnowledgeMaintenance } from './lib/knowledge-maintenance.mjs';
export const PERMANENT_RUNTIME_EXIT_STATUS = 78;

export function runtimeExitStatus(error) {
  return ['transient-network', 'transient-http'].includes(classifyRuntimeError(error).kind)
    ? 1
    : PERMANENT_RUNTIME_EXIT_STATUS;
}


const failure = code => Object.assign(new Error(code), { code });
function parseArgs(argv) {
  const [command, ...rest] = argv; const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!(command==='inspect-discussion-receipts' && rest[i]==='--expected-sources') && !['--config', '--subject', '--api-base-url', '--workspace-policies'].includes(rest[i]) || !rest[i + 1]
        || rest[i + 1].startsWith('--') || Object.hasOwn(options, rest[i].slice(2))) throw failure('RUNTIME_ARGUMENT_INVALID');
    options[rest[i].slice(2)] = rest[i + 1];
  }
  if (!options.config || !['validate', 'enroll', 'run', 'certify-native-release', 'inspect-discussion-receipts'].includes(command)) throw failure('RUNTIME_CONFIG_REQUIRED');
  return { command, options };
}
const wait = (ms, signal) => new Promise(resolveWait => {
  if (signal.aborted) return resolveWait();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolveWait(); };
  const timer = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true });
});

// One lifetime host; enrollment is an explicit per-subject management operation.
// No sidecar heartbeat-only run mode, legacy API-key entry or second ACK queue.
export async function runUnifiedRuntime({ config, apiOrigin, instanceId = randomUUID(), signal,
  createAdapters = createExecutionAdapterFactory, workspacePolicies, providerEnvironments, extractKnowledge, logger = () => {},
  heartbeatIntervalMs = 30000, waitFn = wait, createControl = createHostingControlServer } = {}) {
  const { hostSkillSlots: slots, SkillExecutionSlots } = await import('../codex-bridge/skill-conversation.mjs');
  const { hostCompute: pool, defaultComputeLimit } = await import('../codex-bridge/program-executor.mjs');
  const { probeInstalledToolchain } = await import('../codex-bridge/native-document-toolchain.mjs');
  const base = new SkillExecutionSlots();
  const defaults = { total: base.limit, agent: base.agentLimit, program: base.programLimit, compute: defaultComputeLimit };
  let limits, updatedAt, rejected = false;
  function apply(next) {
    if (limits && Object.keys(defaults).every(key => limits[key] === next[key])) return;
    pool.resize(next.compute);
    slots.resize(next);
    limits = next;
    updatedAt = Date.now();
  }
  apply(config.concurrency ?? defaults);
  const adapters = await createAdapters({ config, instanceId, apiOrigin, workspacePolicies, providerEnvironments, extractKnowledge, logger });
  const host = new RuntimeHost({ config, instanceId, createExecutor: adapters.createExecutor, flushEvidence: adapters.flushEvidence, cleanPrivateData: adapters.cleanPrivateData, admitRelationship: adapters.admitRelationship, logger });
  let controlServer = null;
  try {
    // Outbound control has no listener. Validate its journal and ownership before
    // activating any local subject; defer its workers until static boot is joined.
    const early = !config.hostingControl || (config.agents.length > 0 && Boolean(config.hostingControl.outbound));
    const openControl = async deferOutboundResume => {
      controlServer = await createControl({ host, config: config.hostingControl, apiOrigin, workspacePolicies, logger, deferOutboundResume, certifyInstallation: async (agent,origin) => {
        const {certifyNewInstallation} = await import('../codex-bridge/agent-client.mjs');
        await certifyNewInstallation(agent,origin);
      } });
    };
    const activate = key => {
      if (!signal.aborted && !controlServer?.control.managesActivation(key) && host.agents.get(key).phase === 'INITIALIZED')
        void host.activate(key).catch(error => logger('runtime-agent-isolated', { subjectKey: key, category: classifyRuntimeError(error).kind }));
    };
    const stop = () => { void controlServer?.close().catch(() => {}); void adapters.close().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await host.start(early ? { onOwned: config.hostingControl ? () => openControl(true) : undefined, onInitialized: activate } : undefined);
      if (!signal.aborted) {
        if (!early) { await openControl(false); for (const agent of config.agents) activate(agent.subjectKey); }
        else controlServer?.resumeAfterStaticBoot?.();
      }
      if (signal.aborted) stop();
      while (!signal.aborted) {
        // Reload only operator-owned grants. One malformed replacement leaves existing
        // transports intact; API revocation remains authoritative on every exchange.
        // A removed grant may still be joining an unknown operation; do not
        // hold every Agent's heartbeat behind that one transport.
        void Promise.resolve().then(() => controlServer?.refresh?.()).catch(() =>
          logger('hosting-outbound-config-rejected', { code: 'HOSTING_OUTBOUND_CONFIG_REJECTED' }));
        try {
          const next = await readConcurrencyUpdate(config);
          if (next !== undefined) apply(next ?? defaults);
          rejected = false;
        } catch {
          if (!rejected) logger('runtime-concurrency-rejected', { code: 'RUNTIME_CONCURRENCY_REJECTED' });
          rejected = true;
        }
        await adapters.heartbeat();
        if (!signal.aborted) probeInstalledToolchain();
        // Observation only: no credentials, business payloads or authority. A failed write
        // cannot stop healthy channels; the external monitor detects stale/missing evidence.
        if (adapters.health) {
          try { await writePrivateJson(resolve(config.stateRoot, 'runtime-health.json'), {
            version: 1, pid: process.pid, instanceId, observedAt: Date.now(), heartbeatIntervalMs,
            concurrency: { ...limits, active: slots.active.size, computing: pool.active, updatedAt, rejected },
            agents: adapters.health()
          }); } catch { logger('runtime-health-write-failed', { code: 'HEALTH_SNAPSHOT_UNAVAILABLE' }); }
        }
        if (!signal.aborted) await waitFn(heartbeatIntervalMs, signal);
      }
    } finally { signal.removeEventListener('abort', stop); }
  } finally {
    try { await controlServer?.close(); }
    finally {
      try { await host.stop(); }
      finally {
        try { await adapters.close(); }
        finally { if (!host.releaseHost) await controlServer?.control.releaseOwnership(); }
      }
    }
  }
  return host.snapshot();
}

async function certifyNativeReleaseCommand(config, options, env) {
  // Fixed artifact / explicit subject only. No service, session, enrollment or order.
  const origin = options['api-base-url'] || env.CYF_RUNTIME_V1_API_BASE_URL;
  if (!origin || !options.subject) throw failure('RUNTIME_EXACT_SUBJECT_REQUIRED');
  const {receiptInspectionAgent, HostingControl} = await import('./lib/hosting-control.mjs');
  let agent = await receiptInspectionAgent(config, options.subject);
  if (!config.agents.some(row => row.subjectKey === options.subject)) {
    const journal = await readPrivateJson(resolve(config.hostingControl.managedRoot, 'hosting-journal.json'));
    const control = new HostingControl({host:{config},config:config.hostingControl,apiOrigin:origin});
    const materialized = control.subjectAgent(journal.subjects[options.subject]);
    if (materialized.manifest.manifestSha256 !== agent.manifest.manifestSha256 || materialized.subjectKey !== agent.subjectKey) throw failure('RUNTIME_SUBJECT_CHANGED');
    agent = materialized;
  }
  const {mkdtemp,rm} = await import('node:fs/promises');
  const {fileURLToPath} = await import('node:url');
  const scratch = await mkdtemp(fileURLToPath(new URL('../.native-release-test-', import.meta.url)));
  try {
    const {certifyAgentNativeRelease} = await import('../codex-bridge/agent-client.mjs');
    const declaration = await certifyAgentNativeRelease(agent, new URL(origin).origin, scratch);
    process.stdout.write(JSON.stringify({subjectKey:agent.subjectKey, declaration})+'\n');
    return 0;
  } finally { await rm(scratch,{recursive:true,force:true}); }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { command, options } = parseArgs(argv);
  const config = await readRuntimeHostConfig(resolve(options.config));
  if (command === 'certify-native-release') return certifyNativeReleaseCommand(config, options, env);
  if (command === 'inspect-discussion-receipts') {
    if (Object.keys(options).some(k=>!['subject','config','expected-sources'].includes(k))) throw failure('RUNTIME_EXACT_SUBJECT_REQUIRED');
    const {receiptInspectionAgent}=await import('./lib/hosting-control.mjs');
    const agent=await receiptInspectionAgent(config,options.subject);
    const {inspectLocalDiscussionEvidence}=await import('./lib/evidence-handover.mjs');
    let expected;
    if (options['expected-sources']) {
      const entry=await readPrivateJson(options['expected-sources'],null);
      const {origin,manifest}=entry ?? {};
      const local=agent.manifest;
      if (!origin || origin.tenant_id!==local.tenantId || origin.client_id!==local.clientId
          || origin.target_agent_id!==local.canonicalAgentId || origin.installation_id!==local.installationId
          || origin.host_id!==config.hostId || manifest?.subjectKey!==agent.subjectKey || !Array.isArray(manifest.captureIds) || !manifest.captureIds.length
          || manifest.captureIds.some(id=>typeof id!=='string'||id.length!==64||!/^[0-9a-f]+$/.test(id))
          || new Set(manifest.captureIds).size!==manifest.captureIds.length) throw failure('RUNTIME_EXPECTED_SOURCES_INVALID');
      expected=manifest.captureIds;
    }
    const result=await inspectLocalDiscussionEvidence(agent,expected);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.sources>0 && result.sources===result.acknowledged && !result.missing && !result.unexpected ? 0 : 2;
  }
  const knowledgeConfig = await readKnowledgeMaintenanceConfig(env.CYF_RUNTIME_KNOWLEDGE_CONFIG_FILE, config);
  const providerEnvironments = await readRuntimeProviderEnvironments(env.CYF_RUNTIME_PROVIDER_ENVIRONMENTS_FILE, config.agents);
  if (providerEnvironments.size) {
    const { resolveControlledImageHttpConfig } = await import('../codex-bridge/controlled-image-http-config.mjs');
    for (const agent of config.agents) if (providerEnvironments.has(agent.subjectKey))
      resolveControlledImageHttpConfig(agent.profile, { env: providerEnvironments.get(agent.subjectKey) });
  }
  const logger = createLogger({ knownSecrets: [...[...providerEnvironments.values()].flatMap(value => Object.values(value)), knowledgeConfig?.credential].filter(Boolean) });
  if (command === 'validate') {
    process.stdout.write(`${JSON.stringify({ valid: true, hostId: config.hostId, agentCount: config.agents.length })}\n`); return 0;
  }
  const apiOrigin = options['api-base-url'] || env.CYF_RUNTIME_V1_API_BASE_URL;
  if (!apiOrigin) throw failure('RUNTIME_API_ORIGIN_REQUIRED');
  if (command === 'enroll') {
    const agent = config.agents.find(agent => agent.subjectKey === options.subject);
    if (!agent) throw failure('RUNTIME_EXACT_SUBJECT_REQUIRED');
    const client = new RuntimeV1Client({ manifest: agent.manifest, apiBaseUrl: apiOrigin, stateDir: agent.stateRoot });
    await client.enroll((await readEnrollmentSecret(env)).value);
    logger('runtime-enrolled', { subjectKey: agent.subjectKey }); return 0;
  }
  const policyFile = options['workspace-policies'] || env.CYF_RUNTIME_WORKSPACE_POLICIES_FILE;
  const workspacePolicies = policyFile ? (await import('../codex-bridge/workspace-manager.mjs')).loadWorkspacePolicies({ CODEX_WORKSPACE_POLICIES_FILE: policyFile }) : new Map();
  const interval = Number(env.CYF_RUNTIME_V1_HEARTBEAT_INTERVAL_MS || 30000);
  if (!Number.isSafeInteger(interval) || interval < 1) throw failure('RUNTIME_HEARTBEAT_INTERVAL_INVALID');
  const controller = new AbortController(); const stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  const instanceId = randomUUID();
  const extractKnowledge = createKnowledgeMaintenance({ hostConfig: config, knowledgeConfig, apiOrigin, instanceId });
  try { await runUnifiedRuntime({ config, apiOrigin, instanceId, signal: controller.signal, logger, workspacePolicies, providerEnvironments, extractKnowledge, heartbeatIntervalMs: interval }); return 0; }
  finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
}
const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) main().then(status => { process.exitCode = status; }).catch(error => {
  const category = classifyRuntimeError(error);
  console.error(JSON.stringify({ event: 'runtime-error', category: category.kind, ...(category.status ? { status: category.status } : {}) }));
  process.exitCode = runtimeExitStatus(error);
});
