# Unified Agent Runtime (UR-01, 2026-10-08)

One Runtime host reuses `codex-bridge`; it is not a heartbeat sidecar or a new
model executor. Current package source is the **Runtime 1.1.0 candidate** (2026-10-13, skill-execution
base `b79558e4`); source availability does not prove a particular host is installed,
activated or business-accepted. The old engine CLI/API-key execution entry is
retired; do not run the old service with the new ACK format.

**Start here:** [Self-host install, enrollment and upgrade guide](../../docs/cyf-agent-runtime-v1-self-host.md).
It covers target-side manifest/secret preparation, owner-JWT installation
registration, protected enrollment, host/profile configuration, service ownership
and a new-item acceptance. The installer alone does not perform these operations.
The earlier M3/UR03 acceptance lists later in this document are historical scoped
evidence/gates, not a current declaration that all deployed hosts are unaccepted.

## Installation catalog and cost registration (1.3.157)

A changed skill catalog with measured costs is registered first with an empty cost
report. Only its correlated registration ACK permits a fresh measurement and a
follow-up registration. A newer catalog supersedes the pending one. Empty reports
and an unchanged catalog need no additional round trip. The ACK is not pricing or
execution authority: the API still checks every installed slot and the current
session. Disconnect discards the catalog and cost sequence together.

## Outbound hosting transport candidate (2026-11-12)

`lib/hosting-outbound.mjs` implements a per-authorization outbound HTTP worker
around the existing `HostingControl`, with no listener. It uses the common Q/R
HTTP and M lifecycle envelopes; the synthetic wire fixture is
`test/fixtures/hosting-outbound-v1.json`. SETUP is restricted to capabilities, isolated target preparation and
inventory reads; CONTROL is a separate API-issued authorization, not an Agent
execution credential. Each authorization fixes host, tenant, client, owner and
Agent. Pending commands/results use a private, exclusively owned transport file;
existing lifecycle operations remain in the existing hosting journal. A lost
reply resends the exact saved result. An interrupted command needs authenticated
API redelivery before recovery; an empty poll or revoked grant cannot resume it.

**Implementation boundary:** this is an unreleased candidate. The daemon now supervises
outbound workers on the same RuntimeHost, including empty-host bootstrap. Target preparation,
reserved CONTROL discovery and the Web registration/quote consumer have source implementations;
formal cross-end business acceptance and deployment remain outstanding. Do not configure an
inbound listener as an onboarding workaround or call local fixtures production proof.

An actual target inventory observation carries `inventorySource: "TARGET"`.
The legacy model-template empty inventory has no such marker and cannot satisfy
the new setup quote contract. An observation failure does not produce this marker.
The separate `hosting.target` operation creates the isolated directories without enrollment.
The historical `hosting-setup-v1.json` stays unchanged; the new complete target/control exchange
example is `test/fixtures/hosting-activation-v1.json`. See HOSTING-CONTROL.md for the private
one-time pairing utility; no production credentials are included.

## Artifact and configuration

`install.sh --target ABSOLUTE_NEW_DIRECTORY` prepares a new artifact containing
`runtime/`, `codex-bridge/` and supplied `node/bin/node`, npm lock graph
and release-local Python delivery tools. It neither enables services nor adopts,
rewrites, enrolls or deletes existing Agent state. The installer now copies the
base standard library and libpython into the staged Python prefix, removes its
external venv redirect, and verifies local prefix resolution. It does not copy
the base site-packages or host glibc/loader. Python still needs a compatible
target ABI; mocked installer tests do not prove clean-target installation.
This source change does not update the live installation or the existing Flow
recipe that reuses an installed venv; the release must ship and verify the
new self-contained toolchain before declaring Office support. Standard-library
files are shared read-only across Agents/requests, never copied into request Homes.

The current clean-target acceptance candidate targets **Python 3.11.13**.
`Pillow==10.4.0` and `reportlab==3.6.13` have published cp311/Linux x86_64
wheels matching the inspected tool tags; the previous Pillow 8.4.0 source build
actually failed because JPEG headers/libraries were absent. Wheel metadata is
not installation, ABI/API or six-format acceptance evidence: the new candidate
still requires the full isolated install/import, relocation and PNG/JPEG/PDF/
DOCX/XLSX/PPTX create/validate/reopen checks. Other four direct pins remain
unchanged; these six pins are not a full transitive dependency lock.
`python-docx==0.8.11` remains a permitted pure-Python source distribution; do
not add blanket binary-only installation, borrow host packages or install host
JPEG/compiler dependencies to bypass the private artifact checks. The existing
private `pip<22` bootstrap and Python dependency selection are unchanged. No compatibility
PASS, interpreter upgrade or production activation is implied by this source fix.

As of 2026-10-09, Node has no project version allowlist or minimum-version gate.
The installer records the packaged interpreter version in `runtime/node-version.txt`
and install/validation logs; the existing acceptance receipt also records actual
Node version and binary SHA-256. Release records use these measured values.
Real execution/import/dependency failures still fail the build; this does not
claim arbitrary Node versions work or change third-party dependency requirements.

Configuration lives **outside** the artifact. Static host config has these fields
plus optional `hostingControlPath` for the private managed-subject control channel:

```json
{
  "configVersion": 1,
  "hostId": "operator-provisioned-persistent-host",
  "stateRoot": "/private/host-state",
  "agents": [
    {
      "manifestPath": "/private/agent-a/manifest.json",
      "profilePath": "/private/agent-a/profile.json",
      "stateRoot": "/private/agent-a/state"
    }
  ]
}
```

Static Agent entries may also declare `publicFilesPath`, pointing to an operator-owned
0600 JSON file outside **all** Agent mutable roots and host state. Its exact schema is
`{ "tenantId": "...", "clientId": "...", "canonicalAgentId": "...", "files": { "config.toml": "..." } }`.
The three identity fields must match that Agent's sealed manifest. `files` permits only
`config.toml` and optional `auth.json`, with literal UTF-8 contents sourced from the
operator's classified public configuration/credentials, never copied from an old owner's
mutable HOME. This file is loaded once and frozen with the host config; it is not sent
on the control wire. Missing baseline leaves normal execution unchanged but cannot
satisfy final private cleanup. Managed subjects use their saved hosting template instead.
“Public” here means retained for the same Agent, not anonymous access to credentials.

Candidate cleanup additionally requires the original stopped/evidence-accepted handover
and a real knowledge-extraction adapter. These source capabilities alone do not enable
production finishing, revoke a relationship, or authorize a new owner. The CLI knowledge adapter can be configured with `CYF_RUNTIME_KNOWLEDGE_CONFIG_FILE`;
without it cleanup remains unavailable (normal execution is unchanged). The file must
be canonical, operator-owned 0600, outside host state and every Agent/managed root:

```json
{
  "configVersion": 1,
  "endpoint": "https://provider.example/v1/responses",
  "model": "gpt-6-luna",
  "channel": "platform-maintenance",
  "credential": "OPERATOR_PLATFORM_CREDENTIAL",
  "maxInputBytes": 8192
}
```

The byte capacity above is an example, **not a verified model context limit**. Set it
for the actual provider/model with headroom for instructions and output. Active and
archived sessions are read sequentially, only user/assistant text; images, tool results,
metadata and linked external files are excluded. UTF-8 text is split without loss.
Extraction and a separate privacy review have no tools or original thread continuation.
Only reviewed generic entries are saved under host state `public-knowledge/`; platform
usage STARTED/RESPONDED receipts are fsynced under `platform-usage/` before any private
cleanup. Both roots survive owner removal. No private transcript/draft is stored there.
Model privacy review is not an anonymity guarantee; semantic acceptance remains required.

As of 2026-11-10 this is an uninstalled source candidate: no production route is configured.
The candidate sends STARTED through original native authentication to
`POST /internal/agent/hosting-leases/{leaseId}/knowledge-usage` before spending;
the API retains the tariff snapshot, then receives actual RESPONDED usage. The same
runtime boot identity is reused without engine restart or channel registration.
Per-relationship host journals retain evidence and immutable ACKs. Cleanup flushes
pending receipts before deleting original private credentials; a failed upload blocks
erasure, but never retries model spend. Missing usage/prices remain pending platform
costs, not zero or user charges. No wallet/task settlement is performed by this path.
Full business finishing orchestration, real provider/privacy acceptance and production
rollout remain unfinished. Local receipts alone do not establish a priced RMB cost,
relationship release or new-owner admission.

Each sealed manifest contains exact `installationId`, `tenantId`, `clientId`,
`canonicalAgentId`, `manifestVersion`, `runtimeProtocolVersion: "v1"`, and
`manifestSha256` (`sha256:` + SHA256 of recursively key-sorted unsigned JSON).
Each profile explicitly selects the same `agentId`, a `profileId`, `codexBin`,
`codexHome`, `codexWorkdir`, and existing per-operation executor policies. For
example, `chatEngine: "app-server"` selects the modern CHAT adapter, whose formal
deliberation and real streaming are built in. The obsolete `typedDeliberationEnabled`,
`fastChatEnabled`, `appServerEnabled`, and `trueDeltaEnabled` inputs are ignored,
not toggles. Existing managed profile files may retain these four fields: recovery
ignores only those fields without rewriting the file or frozen template; identity,
paths and every other effective profile field must still match exactly.
Readiness still requires the measured live adapter and native execution
capability; profile/skill lifecycle policies and authorization remain unchanged. Skill management is built in: no
`skillInstallEnabled` opt-in is required (historical values are ignored). Installation,
position reconciliation and archive reconciliation still require a bound authenticated
session, intact durable state and their existing command authorization. Per-skill
enable/disable remains a user policy, not a host feature gate. No profile may
supply API keys, installation/session credentials or reserved Runtime identity.

Pre-create private state roots (0700, current UID). Config/manifest/profile files
must be current-UID regular files, not group/other writable; credential files are
0600. Duplicate full subjects/installations and equal/nested/symlink-alias writable
roots across Agents are rejected. Host state cannot overlap Agent writable roots.
Same-UID malicious code is **not** a strong isolation boundary. Provision workspace
policies separately; do not share writable workspaces between subjects. Existing
cross-process locks retain ownership until confirmed shutdown; crashed writer locks
require stopped-writer reconciliation, never automatic theft or state clearing.

## Entry and authorization

Use the artifact-local Node; installation/enrollment and service activation are
separate operations, requiring their own authorization:

```bash
ARTIFACT=/path/to/prepared-artifact
"$ARTIFACT/node/bin/node" "$ARTIFACT/runtime/agent-runtime.mjs" validate --config /private/host.json
"$ARTIFACT/runtime/validate.sh" --root "$ARTIFACT" --config /private/host.json
# Explicit enrollment for exactly one SHA256 full-subject storage key:
"$ARTIFACT/node/bin/node" "$ARTIFACT/runtime/agent-runtime.mjs" enroll --config /private/host.json --subject SUBJECT_KEY
"$ARTIFACT/node/bin/node" "$ARTIFACT/runtime/agent-runtime.mjs" run --config /private/host.json
```

`CYF_RUNTIME_V1_API_BASE_URL` must be an HTTP(S) origin without routing data or
credentials. Enrollment alone consumes one protected environment secret or
`CYF_RUNTIME_V1_ENROLLMENT_SECRET_FILE` (non-symlink 0600 regular file). Do not retain
that secret in the running service environment. Each Agent persists only its own
installation authorization in `stateRoot/runtime-authorization.json`.

Current shared wire r2 is pinned by API commit
**8911817e07cd938ecc77f14c4bb373a7f0246934**, fixture SHA256
**7a1b0b41d3d57634557401b1a6e9fdf1ccd6f2ef09e14eea1ce42acef6616312**.
Session/proof/version semantics remain as frozen in r1; the UR03 v1 fixture
is retained only as its unchanged historical test input, not a second protocol.
Session POST `/agent/runtime/v1/session` uses installation Bearer plus sealed
identity/host/boot. Only exact `JsonResult.data` identity, host, boot and increasing
server generation is accepted. WS `/ws/agent/channel`, native `/internal/agent/`
and command HTTP ACK use memory-only `AgentRuntime rts1_<64-lowercase-hex>` and
five X-Agent proof headers (Id, Installation-Id, Host-Id, Runtime-Id,
Session-Generation). No URL credentials, API-key fallback, registration-minted
replacement token or session secrets in logs/checkpoints.

## Frozen persistence and lifecycle boundaries

- Event catalog stays the mature Protocol v1 catalog, including command.dispatch,
  CHAT, exact chat.stop, work.result and their own business receipts. No new command.
- Unique command authority is the existing per-Agent ledger + inbox + ACK outbox
  checkpoint. No `pending-acks.json`, sidecar ACK CLI or duplicate durable queue.
- Lock order: lifetime host/Agent ownership → per-Agent lifecycle gate → existing
  short checkpoint locks. HTTP waits occur **outside** the short filesystem lock;
  response commits reacquire it, revalidate FIFO head/original-context digest,
  persist exact D06 receipt + emitted marker, then durably dequeue. A crash between
  these steps retains idempotent replay evidence.
- Immutable ACK context contains installation/full subject, original message,
  correlation, command, task, nullable workItem, nullable payloadReference and ISO expiresAt.
  Session proof is appended only when sending. First deliveryVersion is null;
  later it is the last confirmed value, not a predicted CAS version. Only matching
  status + valid monotonic version + ADVANCED/PRIOR confirms commit. Injected
  clients cannot bypass the checkpoint's independent result validation.
- RECEIVED follows durable fingerprint/inbox; STARTED is durable and HTTP-confirmed
  before business side effects. Unknown STARTED or business write outcomes are
  recovery-required, never automatic rerun. Expiry denies new admission, not known
  terminal reporting. Unknown native start/upload/commit retains recovery materials.
- Registration is token-free and request/identity/boot/session-correlated;
  readyCommandTypes comes from measured actual adapters, empty admits no commands.
  durableStateHealthy is computed from actual stores, not a heartbeat assertion.
  Health loss pauses admission but allows lawful terminal/result replay. Recovery
  refreshes registration before readmission. Chat `profiles.EXECUTE` stays disabled.
- Native v1, controlled-image v2/v3 and typed inspection receive the six exact
  current session headers from the trusted transport at every HTTP send. They
  reject old 32hex credentials, missing proof, wrong Agent/boot and non-canonical
  generation. They neither synthesize installation identity nor mint credentials.
  Session rotation aborts only its owned native network and rejects late responses;
  no new request deadline or forced business replay is added.
- Workspace material cleanup requires its known native terminal plus matching
  durable HTTP D06 terminal. The existing completed inbox/ledger stores only local
  command fingerprint/directory/device/inode, never session proof. After restart,
  cleanup uses that exact directory identity without input download or re-execution;
  absent paths are idempotent, replacement/symlink/foreign paths fail closed. Cleanup
  IO failure retains retry authority in the same ledger, not a new queue. Native
  v1/v2/v3 unknown START/upload/commit/failure also retains its private run.
- Stopping polls does not release an in-flight guard; shutdown awaits owned native
  operations (including an in-flight lease renewal) and engine closure before releasing writer locks. Exact CHAT stop
  remains request/turn/dispatch/Agent-correlated and current-channel/generation
  checked; unverified WORK_ITEM_CANCEL is not advertised.
- Each Agent has its own session, socket, reconnect and queues. Revocation isolates
  only that subject. SIGTERM aborts owned transport work and waits for confirmed
  engine shutdown before releasing writer locks. No permanent legacy auth path.

### Opt-in native text-file execution (核对日 2026-10-12; source baseline `5b902c1b`)

An operator-managed ordinary Runtime profile may set
`nativeConversationTextFileEnabled: true` only when the existing native HTTP poll
lane is enabled. The managed hosting-control template remains unchanged and does
not enable this lane; its profile boundary intentionally lacks native file roots.
Managed-image authorization does not inherit this flag. Registration advertises text
execution only on the initial/current online registration
when the actual native runtime reports `nativeTextFileV1Ready`; missing/old Runtime
state remains not-ready. Presence is status-only here and does not create a separate
readiness revocation path; API authorization remains bound to its live Runtime session.
The original installer execution-payload catalog explicitly includes
`conversation-text-file.mjs` and its existing native dependencies.

The executor accepts no references and only `text/plain`/`output_1`. It invokes the
existing Codex CLI once with a fresh session, the private native run directory,
`workspace-write`, and approval `never`; it then reads actual `outputs/result.txt`
bytes (uploaded with the existing fixed `output.txt` filename) and rejects missing/empty output, invalid UTF-8, NUL, symlink and hardlink
outputs. Chat remains read-only. The existing native lane retains the lease and
one-shot START fence, upload and commit protocol. This source capability defaults
off and does not imply installation, API authorization, image readiness, deployment,
or business acceptance. Runtime package version advances from 1.0.2 to 1.0.3.

## Owner test coverage and remaining gates

Targeted tests: `test/runtime-v1.test.mjs` (r1 request/proof/result/expiry/security),
`test/runtime-host.test.mjs` (config/locks/isolated lifecycle/generation/health/close),
engine `test/agent-client.test.mjs` (mature queue + D06 FIFO/STARTED/unknown result/
restart/conflicting payload; CHAT/result dedicated confirmation),
`test/registration-ack.test.mjs` and `test/skill-install-manager.test.mjs`.
Native lane/runtime, workspace-file-bridge and inspection tests cover the proof
migration, prior function/Provider-start/lease/input/output boundaries and recovery
retention. Integrated UR03 `unified-runtime-acceptance.test.mjs` keeps its cross-end
HTTP test explicitly NOT_RUN (skip), not a synthetic PASS.
They use private synthetic roots/mock HTTP/socket and a local WS handshake;
**they are not cross-end API, clean-target install, Flow or online evidence**.

Canonical dispatch projection **r2** uses the exact API codec fixture (commit
`a2dbe65062ff4c1c511094c19233b1b25c076f3e`, SHA256
`057a4626387846f4bf420cab046d7d0bb4d12cdae6569e90839af00161cbd5a3`).
Raw tenant/client/targetAgentId must first match the trusted manifest, without
nested identity aliases. ACK canonicalAgentId and Runtime installation then come
only from that manifest; session/host/boot/generation are added by the current
transport at send. Skill's root installationId is PRODUCT data, not Runtime proof;
using Runtime installation as product installation is rejected. An absent actual
payloadReference projects to null, never a fabricated source/ACL proof. Nullable
workItem follows the codec. A safe epoch integer within the JS date range projects
to ISO, without changing admission expiry or the original message. The existing
source/context/reference/reassignment/lease checks are not replaced by projection.

The Runtime fingerprint binds the original canonical raw wire, including original
epoch, product installation and actual business source/context, not ACK-normalized
fields. Before any HTTP ACK send, ledger projection and original inbox wire
fingerprint/projection must independently match; response commit still rechecks
FIFO/status/version under the original short lock. No second durable queue exists.
`test/canonical-dispatch-r2.test.mjs` covers the byte-pinned E05 fixture at a frozen
fake Date (the shared fixture clock `1001000`) through a **local real HTTP server**
and mature checkpoint, exact shared first-ACK projection, pre-checkpoint negatives,
expiry, lost terminal response and restart/current-session replay. This is an
Owner client boundary test, **not the actual Java API/D06/DB integration**. The
UR03 cross-end NOT_RUN skip is not removed or reclassified. Remaining M3 gates are
actual client/server HTTP/native/skill acceptance and exact WORK_ITEM_CANCEL
adapter/codec verification if that existing adapter can prove binding. Uncertain
recovery material is retained, never manually cleared or automatically reexecuted.
Dynamic online identity/maintenance ownership, stopped-writer state migration,
Flow version/commit/artifact proof and three-Agent real business acceptance remain
release gates. Current task is incomplete: **do not publish or switch production**.

## Legacy provisioning source retirement (UR-01, 2026-10-08)

The unified artifact does **not** generate an API-key Agent execution entry.
`codex-bridge` is an execution library, not a second service/provisioner:

| Exact source path | Minimal convergence |
| --- | --- |
| `shell/codex_ws_agent_install.sh`, `bin/codex_ws_agent.sh` | Deleted on 2026-10-09; no diagnostic wrapper or old launcher remains. The main dispatcher still rejects removed component names. |
| `conf/codex-bridge/managed-host.mjs` | Deleted: no API-key broker, ensure/observe admission, credential restore/copy, generation creation or Unix provisioning socket remains. Historical association/journal/credential files are not touched. |
| `conf/codex-bridge/agent-client.mjs` | Remove dead broker references; standalone CLI remains retired. Only the injected Runtime execution host is used. |
| `conf/codex-bridge/package.json` | No `start` script; not an alternate executable package. Model/provider credentials remain distinct from Agent authentication. |
| `conf/cyf-agent-runtime-v1/lib/execution-adapter.mjs` | Authoritative explicit execution-library catalog and import closure. Excludes/rejects the old broker, API-key env/profile templates, old engine execution README, old install-candidate/policy tools, offline ACK migration and diagnostic probes; also rejects reintroduced package start/prestart/poststart/bin entries and retired-path symlinks. |
| `shell/cyf_agent_runtime_v1_install.sh`, `conf/cyf-agent-runtime-v1/install.sh` | Existing sole artifact staging path retained: fresh canonical target only, no old `.env` or profile adoption, no enrollment, service activation or state migration. |

Existing scoped provider, CHAT, native/skill and checkpoint implementations are
not replaced. Long historical profile identifiers remain explicit provider-scope
regression inputs; they neither provision an identity nor authorize a Runtime.
The retired candidate/provenance checker, its templates and its dedicated tests
were deleted on 2026-10-09. Current configuration validation, manifest/session
contracts and execution tests remain; no old installer fixture is shipped.

### Registry, launcher and unit source convergence

`install.sh` advertises only `cyf-agent-runtime-v1`/`runtime-v1` for Agent artifacts;
profile `agent` selects the canonical Runtime component without a generic Node
upgrade. Other component mappings and full-profile order are preserved, with only
the retired Agent component replaced. `codex-bridge`/`codex` are rejected before
any component installation, even in a mixed argument list. `shell/sh_list.txt`
lists only the current Runtime installer. Explicit instance, prepared canonical
parent and executable Node prerequisites still apply; no identity is inferred.

The old launcher/installer stubs and API-key env/INI templates are deleted,
along with the dual-mode candidate checker, workspace migration pre-check and
historical API probe. The execution library no longer exports `loadRuntimeConfig`
or `observeTypedRuntimeAuthentication`; explicit JSON profiles are normalized
under the existing Runtime host. Current tests verify removed paths remain absent.

The old unit templates remain absent. Only the existing unified Runtime unit is
shipped. These are source changes, not removal or restart of installed services.
The separate active ACK workstream still references its offline migration tool;
that tool remains repository-only and excluded from the execution artifact.


## Old/new state migration requirements — no migration performed

1. Inventory **all** shared/dynamic profiles, exact tenant/client/canonical Agent,
   verified Runtime installation mapping, work roots and maintenance Owners. The
   three persona names are not exhaustive identities or authorization evidence.
   Preserve private historical association, journal and credential evidence for
   audit; never authorize a new installation using an old API key/hash or role.
2. Require an explicit, independently verifiable, unique full-subject mapping into
   each sealed manifest and protected installation enrollment. Ambiguous histories
   remain blocked and untouched; do not silently restore the old broker or infer
   ownership from directory/profile names. New session tokens and generations are
   transport-only authority, not migration inputs or persistent queue contents.
3. After an authorized stop of **all exact old writers**, back up code plus state
   formats, identity maps and owned directory/inode evidence. Account for inbox,
   original-wire fingerprints, ledger, ACK FIFO/head/last-confirmed-version and
   receipts; CHAT inbox/outbox/request/turn/thread/session; skill result evidence
   and outbox; execution reports; provider ledgers/fences and unknown outcomes;
   worktrees, materials and cleanup authority. No queue clearing, paid/business
   replay, re-delivery or inferred success from a historical WS send.
4. Pre-r2 fingerprints and ACK formats are not silently convertible to r2. A
   proved, explicit offline migration plan must preserve original work evidence
   and unknown/recovery-required outcomes. The offline ACK tool is deliberately
   **not** packaged as a Runtime startup step. Model-provider Codex home/auth is
   separate from retired Agent credential files; no cross-Agent template copying.
5. Cut over with one writer per full subject, never old/new simultaneous writers.
   Recovery covers code **and** format/state/identity mapping; binary-only rollback
   into new ACK state is unsafe. No production history migration, DDL, revocation,
   credential rewrite, chmod, deletion or service operation is authorized here.

Owned client source retirement and offline self-check can complete separately
from these **remaining gates**: main/runner's real Java/D06/isolated-MySQL and
native/skill cross-end acceptance (UR03 HTTP remains NOT_RUN), clean-target locked
toolchain/Flow verification and exact source/artifact binding, full online identity
and maintenance inventory, explicit stopped-writer migration/recovery plan,
versioned release/cutover/old-authorization revocation, and three-Agent real business
acceptance. Unverified WORK_ITEM_CANCEL stays unadvertised; exact CHAT cancellation
remains supported. These are not replaced by local mocks or by a task-branch push.


## Managed subject control (GSS-HOSTING-RUNTIME-20261010, 2026-10-10)

Development source adds private `runtime-hosting-v1` control inside this SAME
RuntimeHost: `capabilities/prepare/ensure/observe`, persistent candidates and dynamic
subject add/recreate. Static agents remain unchanged. New subjects use an explicit
operator-managed provider template and independent HOME/work/state. Registration
waits no longer block peer heartbeat. See [HOSTING-CONTROL.md](HOSTING-CONTROL.md)
for exact `hostingControlPath` schema, API/socket GID pairing, tmpfiles boot setup,
installation handoff, uncertainty guards and acceptance-to-test coverage.

The artifact installer only stages templates/modules; no production setup or
service restart occurs. Historical clean-target harness SOURCE5666fd remains its
frozen historical catalog, **not** current hosting payload/release evidence. Current
installer/validator catalog and local hosting tests cover the new source; Main must
fix a new artifact and perform authorized integration/release evidence separately.
No actual provider/production GSS readiness or rent settlement is claimed.


### Managed-state directory policy (2026-10-12)

New hosting configurations use `/home/isp/state/cyf-agent-runtime-v1-managed/unified`.
The operator example and tmpfiles template agree on this root (root:root 0700).
Program artifacts stay under `/home/isp/apps/cyf-agent-runtime-v1`, and external
configuration stays under `/home/isp/conf/cyf-agent-runtime-v1`.
Do not recreate `/var/lib/` CYF state entries, bind mounts or symlink fallbacks.
For an existing managed installation, move its complete state under controlled
service shutdown and update `managedRoot` and persisted per-subject profile paths
as one operation. Preserve journal, manifest, authorization, ACK and enrollment
state; do not generate replacement identities or enroll again. The installer
stages artifacts only and does not perform this migration. Static Agent state
is not implicitly moved by changing the managed-root example.

### Host configuration and static-subject image credentials (2026-10-11)

The canonical host configuration directory is `/home/isp/conf/cyf-agent-runtime-v1`.
Systemd units remain in `/etc/systemd/system`; program releases and persistent
state retain their existing paths. Update host `profilePath` / `hostingControlPath`
and operator-managed service drop-ins when migrating. Do not leave a second
configuration tree or symlink fallback. The artifact installer only packages the
unit template: it does not migrate private files or restart services.

Static subjects enabling `controlledImageHttpEnabled` require an explicit
`CYF_RUNTIME_PROVIDER_ENVIRONMENTS_FILE` in the service environment file. Its
JSON schema is `{ "configVersion": 1, "subjects": { "<full-subjectKey>": {
"CYF_PROVIDER_IMAGE_API_KEY": "<operator-supplied-secret>" } } }`.
Each subject must match a configured manifest identity, and the sole environment
key must exactly match that subject profile's `controlledImageHttpApiKeyEnv`
(`CYF_PROVIDER_*`). The file must be canonical, non-symlink, owned by the current
UID with no group/other permissions. Unknown subjects, missing enabled subjects,
arbitrary environment keys and malformed credentials fail validation without
logging file contents. `validate` and `run` use the same loader. Runtime injects
only the matching subject's values through the existing providerEnvironments
seam; no inherited process Provider environment or other Agent HOME fallback.
Managed-host templates retain their existing independent credential mechanism.

### Skill execution candidate (2026-10-13)

Protocol 4 uses the existing conversation poll, lease and authenticated output
transport. Public CHAT materials stay in the original native turn; delivery
receipts record verified bytes/carriers, not the correctness of model understanding.
The retired top-level INSPECT route does not admit new executions. Runner/tool/
binding/carrier absence is UNAVAILABLE, never inferred from an installed skill name.

The registered `local-script` adapter runs installed `.mjs`/`.js` entrypoints with
the artifact's existing Node interpreter and actual bubblewrap isolation. It does
not run a shell, install dependencies or support an arbitrary interpreter/argv.
Its readiness probe actually checks read-only package/input mounts, hidden host
HOME/canary, isolated network namespace, absent routes and a credential-free
environment. A missing tool or failed probe remains UNAVAILABLE; there is no
unsandboxed fallback. The only host ABI mounts are read-only library directories;
`/etc`, host HOME, runtime state and transport/provider credentials are not mounted.

The script receives one JSON value on stdin:
`{schemaVersion:1,executionId,instruction,parameters,inputs,outputDirectory:"/outputs"}`.
Each input has `inputRef,sha256,byteLength,contentMimeType,path` with the host-owned
path `/inputs/{inputRef}`. User text/parameters never become shell code, argv or
environment. Input bytes are SHA-checked and individually read-only mounted. Only
this execution's `/outputs` directory is writable; `/tmp` is private temporary
storage. The trusted launcher sets umask 077 before importing the entrypoint.

Stdout must contain exactly one JSON value `{data,artifacts}`; each artifact is
`{outputId,contentMimeType,path}` with a nonempty relative path under `/outputs`.
The host rejects traversal, symlinks, hardlinks, nonprivate files, undeclared MIME
and invalid declared output data/bytes. Scripts cannot supply input receipts. The host's `local-file` receipt is accepted
only for `local-script` and means raw bytes were delivered through the read-only
input manifest, not a native/parsed contribution or understanding claim. It does
not extend the public CHAT carrier enumeration.
Actual data/artifact bytes are persisted through the existing NEW-only effect
mechanism before stage/commit. A lost/unknown process result is never relaunched.
No PDF/XLSX/video package is added by this adapter; new tool names still require
separate genuine probes rather than speculative readiness.

## 断连诊断与健康观测（2026-10-21）

Runtime心跳仍使用现有presence协议与30秒默认间隔，不引入第二条连接/业务重试队列。
`UND_ERR_HEADERS_TIMEOUT`、`UND_ERR_BODY_TIMEOUT`与已有连接超时一样按传输错误重连；鉴权、TLS、重绑定和无法归类的协议错误仍隔离，不默认无限重试。重连/隔离日志只输出类别、允许字符集的错误码链和HTTP状态，不输出原报文、URL、令牌或错误message。历史只记录permanent的事件不能据此反推具体错误码。

注册阶段仅对已通过当前请求关联与会话核对的 `AGENT_REGISTRATION_UNAVAILABLE` 按临时服务故障处理：立即撤销本次就绪，失效旧会话，通过既有退避重连并重新认证；收到新会话精确注册回执前不得接纳执行。初次注册与能力刷新一致，不重建业务请求、不重放 UNKNOWN。其他注册拒绝、真实1008及401/403仍按原授权失败隔离。

持有host写锁后，在每轮心跳后原子更新`stateRoot/runtime-health.json`（0600）。只包含进程/实例、观测时间、间隔、各Agent连接/注册/执行就绪、最后presence发送与有效回执时间、脱敏错误事实。文件不是授权或业务状态来源；外部巡检核对当前PID与新鲜度，不能以systemd active代替可用。快照写失败不打断健康连接，外部以缺失/过期告警；停止后保留旧快照，由PID/时间拒绝。不得把快照改成在线来恢复Agent。


### 版本辨识与目录（2026-10-21）

CYF现用程序统一实体目录`/home/isp/apps/cyf-agent-runtime-v1/app/`，不以版本号命名，历史程序归档到`/home/isp/baks/cyf-agent-runtime-v1/<归档批次>/`；包版本、Git来源和制品摘要继续保留。安装器拒绝覆盖已存在目标，不自动启用服务；升级先验证候选、停写备份并归档旧程序，保留身份/会话/业务状态。路径迁移须校验Python生成路径和最终闭包。操作见`docs/cyf-agent-runtime-v1-self-host.md` §2.1、§7.1。

### 2026-10-21 已有成果提交契约（源码候选，未激活）
CYF协同任务遵循 `/home/isp/wsps/cyf/AGENTS.md` 与 `api/docs/interface-standard.md` v1.2；单Owner，不修改公共全局规则。
`codex-bridge` 现行v5 typed union增加 `SUBMISSION_REQUEST`，注册outcomeKinds同步。只有用户明确要求提交、存在冻结deliveryParent及非空deliveryTargets、没有待验收reviewBasis时可返回；SUBMIT引用原成果，deliverable=false、action/revision/clarification=null。操作说明不得成为文字RESULT；不得重新生成媒体，不得代验收。不按MIME决定主流程。
同步fixture `../codex-bridge/test/fixtures/existing-delivery-submit-v5.json`；API同内容fixture在chat-service tests/contracts。需要Web、API（含CHECK约束迁移）、Runtime同批协调就绪；源码更新/测试通过不等于主机runtime安装更新。发布必须固定runtime制品及实例版本并验注册/业务链，本次尚未激活。

## Native browser toolchain (1.3.28 candidate; deployment tracked separately)

Browser operations use ordinary app-server shell scripts, not a bridge browser
RPC or workflow. The optional fixed `.browser-toolchain/` contains one shared
Chromium/Playwright/font set; the namespace mounts its measured files read-only.
Per-request HOME, inputs, outputs and authorized network policy remain isolated.
Native execution uses the named `native-execution` permissions profile with
writable workspace/outputs and isolated procfs (required for Chromium's nested
sandbox); CHAT remains read-only. All native scripts use `/workspace` as TMPDIR,
including deployments without Python. Packaged tool instructions are read from
`/usr/lib/cyf-*/README.md`; those instructions do not grant network authority.

On the Flow worker, `build-browser-toolchain.sh NEW_STAGE` prepares SHA/lock-pinned
dependencies and retains vendor/font licenses. Archive/manifest creation and
extraction reuse `lib/python-artifact.py`, whose format is also suitable for this
file tree. The release binds both files' hashes to the fixed Run. Host installation
consumes them via `--browser-archive` and `--browser-manifest` (paired options),
without downloading/building another browser. CYF's fixed-app release adapter
uses the same extractor in its private candidate before any service stop.

The actual sandbox probe must run on a host that supports the required user
namespace. Missing optional dependencies disable only the browser capability;
base/document capabilities are measured separately. A successful synthetic probe
is not proof of a production model turn or a remote transaction. External effects
with unknown outcomes must not be automatically resubmitted.

### Outbound host integration (1.3.108 candidate, not deployed)

Keep the existing `hostingControlPath`, `configVersion`, `managedRoot`, `scopes`,
`template` and `enrollmentTtlMs`. Replace socket/TLS settings with:

```json
"outbound": {
  "credentialsPath": "/private/operator/hosting-host.json",
  "pollIntervalMs": 1000
}
```

`pollIntervalMs` is the active exchange interval. A clean worker requests
`Prefer: wait=15` on the existing POST when the active interval is at most 15 s.
Only a validated empty reply with `Preference-Applied: wait=15` triggers an
immediate authenticated recheck. A committed command or grant revocation on
the same API instance wakes the waiter; a 15 s timeout covers missed and
cross-instance notifications. An interrupted command or receipt never waits.
If unsupported, with the example above consecutive empty replies wait 1, 2, 4, then 5 seconds between checks,
without rewriting the empty journal. Larger configured intervals are not shortened.
A newly persisted result is sent immediately; missing ACKs, duplicate requests
and transient failures retry at the active interval. Directory refresh and Agent
business channels are independent of this management loop.

No listener or tunnel is needed. Follow [host registration](HOSTING-CONTROL.md)
to generate and locally confirm one private host credential. Outbound `scopes`
may be empty: live execution uses the precise authenticated Agent directory context,
not a user wildcard. Old UDS permissions remain unchanged.

The same RuntimeHost supervises per-Agent in-process workers discovered from the
API. A complete authenticated directory scan is needed before removing a worker;
partial reads preserve healthy transports. Secrets never enter Agent profiles or
journals. Management outages and revoked grants do not suspend billing or delete
self-hosted assets. Reuse existing installation/session identities on upgrade.

### 计划切换前核对本地议事计量回执

用现有运行用户执行 `node runtime/agent-runtime.mjs inspect-discussion-receipts --config <现用host.json> --subject <完整subjectKey>`。静态主体按 host 配置定位；启用托管时，另核同 host 私有日志：已接管静态主体须与原配置一致，仅动态托管的主体须与已落盘的主体标记和安装 manifest 一致。只读检查不初始化托管控制器，也不接受调用者指定收件目录。仅逐份核对该主体已发现的议事计量原件与持久回执，输出来源总数、已确认、待确认和无法核实数；不加载 provider 环境或执行引擎、不联网、不触发执行、不补写回执。空目录或任一待确认/无法核实均返回2；主体无效、目录缺失或不可安全枚举时失败，不作空目录处理。退出0只表示此次扫描的非空来源均已确认，不表示计量覆盖完整或预算有效。切换前须另证所选配置与全部受影响主体/节点对应、受理暂停且无新增写入，不得把命令当作停机许可。

同一只读命令可加 `--expected-sources <私有JSON文件>`，输入为控制面名册中一个完整的 `devices[i]` 条目（保留 `origin` 和 `manifest`，不能只传 `manifest`）。命令按本机配置和安装清单核对租户、客户端、主体、安装与 host；不据此认定实时会话或代次仍有效。清单须由独立控制面固定，覆盖该主体目录内本轮核对的全部来源，不从设备反推；缺少独立清单时不作完整性结论。命令在同一次逐修订扫描中比对已封口来源身份，不公开ID；`missing`、`unexpected`、待确认或不可核实任一非零都不能通过。重复ID、空清单、主体不符或不安全的清单文件直接失败。即使通过也不代替原派发归属、停止新增与全集证明。

### 部署回归与真实可接单状态

`certify-native-release` 是发布操作，不是服务启动或健康检查命令。用**候选包自带的 Node**、最终候选目录和实际配置，对每个将被接管的静态或已托管主体执行：

```sh
"$APP/node/bin/node" "$APP/runtime/agent-runtime.mjs" certify-native-release \
  --config "$HOST_CONFIG" --api-base-url "$API_ORIGIN" --subject "$SUBJECT_KEY"
```

- 在私有 mount namespace 中把最终 staging 目录映射成正式路径；宿主机路径不变。工具链和材料策略含路径，不能在任意临时路径测证再复制结果。在待发布目录中生成 `codex-bridge/.release-readiness`，逐主体运行全新进程核对声明、材料及计量能力与期望一致，之后封存完整目录清单。保留 staging 实体目录，通过原安装事务在同设备 rename；不在正在服务的程序目录补写新版本证明。部分失败或缺件不发布，不把退出码当作所有可选能力均可用。
- 证明与主体、安装清单、程序目录、引擎/工具链和能力配置绑定，不是登录凭据。更新配置、二进制或材料策略时需要重新认证。新托管安装走显式 admission，不让正常重启、重连或首单补跑模拟业务；登记一半的安装不算已就绪。
- 平时保留真实鉴权、WebSocket 注册 ACK、安装与会话边界、落盘状态、实际进程和网络隔离，以及执行前的包/工具完整性检查。`active` 只表示进程已启动。核实可接单需匹配当前 PID/实例的新 ACK、API 侧会话代次、实际能力；生图验收以工具页显示可加载的图片为准。
- 读 `runtime-channel-timing` 的 `authenticate`、`registered-ready` 区分认证、开连接和注册的耗时。业务首单另计，不与整包回归、离线安装备份或健康轮询周期混算。

### 可选模型热切换（1.3.120）

对应 API `docs/interface-standard.md` 1.4「可选模型同步」。默认关闭。平台运维在可信本地 profile 或新托管模板 profile 配置 `"modelSync":{"enabled":true}`。旧托管关系沿用自己的安装快照；勿从请求、技能或模型参数合并配置。需要已认证的受限执行与文本议事引擎。验证会产生真实供应商请求及费用，不作为用户任务履约或供应商实际模型凭证。

启用材料的独立 profile 还须在 modelSync 内提供 `fixturePath`（本地运维自有的绝对路径）和 `fixtureDigest`（文件原始字节的 `sha256:<hex>`）。文件是合成样本数组，每项含 `mimeType`、`carrier`、`base64`、`answer`（材料中待提取的非空验证码字符串）；按实际 supportedInputs 逐一匹配，通配 LOCAL_FILE 使用纯文本。不得使用用户数据、密钥或生产历史材料。缺样本、摘要不符、模型输出不符、能力下降均不换模。探测结果只复用在本进程本主体，不改写安装配置与原版认证。失败后同版本不会按每次心跳重复花费；排障后可在受控重连或更高版本重新验证。

在当前会话注册后和心跳重读。改绑事件只加速重读；直接 SQL 更新无即时事件。成功验证后再次核对目标，等旧工作及恢复结束再同步交换，确认注册后报告 APPLIED。进程重启以安装基线启动，再重新同步，不承诺重启窗口内已使用新模型。线程不跨模型复用；DELTA 无匹配线程沿既有未执行证明申请 BOOTSTRAP。不得把 APPLIED 当作单次供应商模型或扣费依据。

### Immutable Python library cache (1.3.123)

When preparing a **new** sandbox image, `lib/prepare-toolchain-image.mjs`
uses only the pinned interpreter to derive checked-hash bytecode from the
frozen Python library sources. Cache paths and SHA-256 hashes are part of
`manifest.json`; no request compiles into the image or shares an interpreter.
User programs are not cached. Existing images remain readable but will not
be accelerated by a code-only update. For this upgrade prepare a fresh image
in the private stage instead of retaining `.sandbox-toolchain` from a donor.
Check `pythonCaches` in the preparation receipt and validate the image
before activation. Never add files to a published or hard-linked donor image.

Offline program orders stream up to two authorized inputs at once, still in
snapshot order. Their only output is bounded stdout; it goes directly to the
execution-private blob store, not a model draft. `program-start` is reserved
exclusively before spawn. Neither that marker nor a blob is a completed result:
only the validated `result.json` allows staging/recovery. Upload, commit and
acceptance use the existing protocol. Model turns keep their artifact journals.

### Shared host admission (1.3.124)

At most five native executions share the process. At most four can be Agent
executions so a bounded program can still start; programs alone can use all
five. This is not a per-user quota or a CPU/memory guarantee. A completion
notifies one eligible inbox, never leases a waiting command. Repeated uncertain
input reads use per-execution jittered backoff (3 to 30 seconds). No business
result or fee is inferred from a local scheduling decision.

### Saturated inboxes (1.3.125)

When all slots are in use, coalesce discovery hints into one waiter per lane.
Usage and local recovery remain independent. An idle Agent lane can bypass a
busy eligible queue head once; this orders notifications, not execution grants.
`native-slot-pressure` reports local queued/wake transitions, occupied slots,
waiting lanes, skipped reads and elapsed wait to notification (not order latency).
It does not count API backlog or enforce per-user limits. No payload is queued.

### Separate native context and compute budgets (1.3.128)

Supersedes 1.3.124's shared limit: per Runtime process, up to ten native
contexts overall, at most five Agent and six program contexts. One lane can
use both classes; the same task/conversation still serializes. Discovery is
coalesced only when neither class fits. This does not limit individual model
requests or count other processes. A separate FIFO admits three offline
sandbox runs at once, after input materialization and before result storage.
Queued runs retain their lease renewal and leave no program-start journal.
Cancellation removes a waiter; an active permit is returned after child close
and cleanup. `native-compute-wake` emits only wait time and queue depth.

Optional top-level `concurrency` in `unified.host.json` (defaults shown):

```json
"concurrency": { "total": 10, "agent": 5, "program": 6, "compute": 3 }
```

Use four positive safe integers. Effective admissions satisfy both total and
class limits. Replace the file atomically with unchanged ownership and safe
permissions. Each existing heartbeat (normally 30 seconds) checks file metadata;
only a changed host file is reread, not the referenced profiles. Removing the
block restores defaults. Other host fields are not hot-reloaded: if they differ
from startup, or the file is unsafe or malformed, the previous limits stay in
force. Invalid startup configuration still fails validation. Growth wakes
waiters; shrink never revokes running jobs. `runtime-health.json` reports
`concurrency` limits, `active`, `computing`, `updatedAt` (epoch milliseconds of
last effective change), and `rejected` (failed refresh). No new timer or watcher.

### Position skill wakeups

`agent.register` and its correlated `agent.registered` negotiate `positionWorkNotifications: 1`.
Only after this ACK may `runtime.work.available` version 1 with lane `POSITION_SKILL` wake
that authenticated subject. The hint carries the existing session fence, not an install
command or grant. The server targets changed pending installations after transaction commit.
The client reconciles on connection, coalesces overlapping hints, and checks at the first
heartbeat after five idle minutes. Errors or work processed retain next-heartbeat discovery.
Without negotiation the original heartbeat check remains. No extra timer or socket.

### Steady result discovery

Eligible background takes use independent one-shot slots 500 ms apart after steady
recovery. Pending slots coalesce by lane and are discarded on session change or
pause. This spreads lock demand, not a guarantee against overlapping slow requests.
No new periodic scan. Startup, ACK recovery and explicit sends remain immediate.

### Scheduled result message discovery

`agent.register` and its ACK independently negotiate `messageWorkNotifications: 1`.
After commit the API may send `runtime.work.available` version 1, lane `RESULT_MESSAGE`,
with the existing subject and session fields only. The hint cannot authorize a send.
An empty take suppresses discovery for 90 seconds, checked on the existing heartbeat;
loss near an order deadline can still result in expiry. Unnegotiated sessions retain
heartbeat discovery. Explicit operations and receipt recovery are unchanged.

### Result actions

Negotiate `resultWorkNotifications: 1` at registration. On a confirmed session the installed adapter registers its operator configuration via authenticated `POST /internal/agent/executions/videos/bind` (`{selection,until}` in the standard data envelope). This is not a browser login probe and never takes work. Configuration edits require re-registration. The backend sends scoped `runtime.work.available` with lane `RESULT_ACTION` only for committed or due work. Lost hints recover from the existing order review. No probe on presence or idle take. Job-capable consumers claim via `POST /internal/agent/executions/videos/jobs`; PREPARING and CHECK carry no content and can only query the original job. The separate owner host needs `allowOwnerJobs:true`. Claims, seal-before-submit, public verification and message delivery retain their authorization. Deploy backend first; do not enable new subscriptions until the registering adapter is connected.

### Deferred effects for trusted direct adapters (candidate)

A pinned adapter can provide `asyncDirect(request, context)` instead of a synchronous `direct`. Preparation must perform authorization and binding checks only. Return `{bindingSha256, submit, lookup}`; bind the exact installation, principal and destination. `submit()` writes once; `lookup(providerRequestId)` is read-only. Both use the execution abort signal and return `{status:'PENDING', providerRequestId, resumeAfterSeconds}` (integer 1–86400), `{status:'SUCCEEDED', providerRequestId, bytes}` or `{status:'FAILED', providerRequestId}`. IDs must satisfy `skillId` and must not contain secrets. Do not return an ID that cannot be used for read-only verification. Unknown submission outcomes cannot be retried automatically.

The host maps PENDING to the existing ACCEPTED effect report. A confirmed pending job frees the slot and stops renewal; the server schedules a work hint and the existing local recovery timer handles a missing hint. Same-host recovery requires both a durable local checkpoint and an authorized server resume. The adapter must not retain browser sessions in the checkpoint. This is not a script API or a new permission. No existing synchronous adapter is switched by default.
