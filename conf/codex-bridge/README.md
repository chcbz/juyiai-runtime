# Runtime execution library

This directory supplies the execution library used by `conf/cyf-agent-runtime-v1`.
It is not an independently runnable Agent service. Use the unified Runtime guide
in `../cyf-agent-runtime-v1/README.md` and its existing installer/host JSON entry.

As of 2026-10-09 the retired environment/INI profile loader, API-key installation
templates, old launcher/installer stubs, dual-mode candidate checker and historical
HTTP diagnostics have been removed. Explicit Runtime profiles and per-subject
manifest/session authentication are the supported configuration path.

The execution, CHAT, workspace, current capability and ACK implementations remain.
`migrate-ack-high-water.mjs` is still referenced by the separate active ACK task;
it is excluded from the installed execution payload, not automatically executed.

## Built-in modern CHAT

`chatEngine: "app-server"` selects modern CHAT. Formal deliberation, adapter startup,
and real streaming do not have separate enable switches. Historical
`typedDeliberationEnabled`, `fastChatEnabled`, `appServerEnabled`, and `trueDeltaEnabled`
inputs are ignored and removed from effective profiles. This does not bypass the
read-only policy, measured live readiness, Provider configuration, authenticated
scope, or lifecycle/skill authorization. Existing v1 capability-result field names
remain compatible; they are derived results, never operator opt-ins.

## Retained implementation notes

The following notes describe retained code, not additional UR06 delivery gates.
The offline ACK migration belongs to its existing separate workstream; new-task
acceptance does not require migrating historical state.

### Controlled-image v3: retain produced bytes when delivery is uncertain

After a validated PNG returns, the v3 lane writes `delivery/output_1.png` and then
`delivery/receipt.json` inside its private run directory, fsyncing the files and
directories before upload. The receipt binds the exact command, Agent, API origin,
byte length and SHA-256; it contains no runtime credential. Directories are 0700,
files 0600, and existing/symlink destinations are rejected rather than overwritten.

Upload errors, lost/mismatched commit acknowledgements, expired leases and local
persistence errors retain the run for investigation. A transport error after an
image was produced is not reported as an ordinary execution failure. Only a
validated commit acknowledgement permits normal run-directory cleanup.

Retention is **not** automatic recovery: no Provider call is retried, no paid claim
is deleted, and the receipt grants no API authority. The current start lease/inbox
cannot reclaim a provider-started execution. A separately authorized result-only
recovery contract is required for retransmission after restart or lease expiry.
Images deleted by older clients cannot be recreated from the claim or receipt.

## ACK high-water checkpoints (format 2)

The ACK queue remains file-backed, strictly FIFO and protected by the existing
cross-process sequence lock. Sending stops at the first unsuccessful ACK; durable
quarantine prevents every instance from allocating or sending further ACKs.

High-water evidence no longer creates a file for every allocated sequence:

- `ack-sequence-high-water/initialized.json`: private, checksummed Agent/storage identity.
- `ack-sequence-high-water/checkpoint.json`: independent, checksummed high-water witness.
- `ack-sequence.json`: counter/commit fence, which must match the witness exactly.
- `ack-sequence-high-water/intent.json`: at most one active transaction, removed durably after commit.

An enqueue holds the existing lock throughout: validate health/evidence → persist
an intent containing the exact ACK and old/new checkpoints → persist the new
witness → persist the ACK → advance the independent counter/commit fence → remove
the intent. Every file publication fsyncs its contents and containing directory.
Only exact reachable transaction prefixes are recovered. Missing or inconsistent
evidence is quarantined; there is no “take the maximum” or old-checkpoint fallback.
A leftover/restored committed intent does **not** recreate a dequeued ACK.
Checksums detect integrity faults, not adversarial rewriting or authenticated history.

Healthy high-water storage retains two small files, plus the counter outside that
directory; space no longer grows with the number of already-sent ACKs. Actual pending
ACKs, quarantine and superseded records have separate lifecycles and are not purged.
Secure temporary evidence left by interrupted writes is cleaned under the lock after
successful initialization. Startup/runtime checks read fixed-size high-water evidence;
existing pending-queue scans remain proportional to the actual pending ACK count.

### Explicit offline migration

Format 1 is not a supported runtime mode. A new binary reports
`ACK_OUTBOX_MIGRATION_REQUIRED` until its profile has been explicitly converted.
Do not run the installer/restart an active deployment before planning this conversion.

1. Identify the exact profile storage root and Agent identity. Drain/stop **all** its
   writers under the release's maintenance authorization; do not hot-reload a busy
   profile or stop a foreign service. A stale lock is never stolen: reconcile its
   exact owner separately before migration.
2. Run the migration from the pinned new release with a unique backup path **outside**
   the profile storage root. Replace every placeholder with an authorized target:

   ```bash
   node /absolute/path/to/new-release/migrate-ack-high-water.mjs \
     --root-dir /absolute/path/to/stopped-profile-storage \
     --agent-id '<exact-agent-id>' \
     --backup-path /home/isp/baks/ack-high-water/<profile>-<release>.jsonl.gz
   ```

3. The tool validates all legacy markers, identity, counter, pending filenames and
   duplicate/future sequences. It streams a compressed complete high-water backup,
   syncs and verifies it, then publishes a migration intent. It never overwrites an
   existing backup. The existing pending ACK bytes remain unchanged.
4. The tool writes the new checkpoint/counter/identity, then removes only validated
   legacy high-water markers covered by the backup, synchronizes the directory once
   for the completed deletion batch, and finally removes the intent.
   It does not change production configuration, activate a release, send ACKs, or restart
   a service. Its JSON result records the high-water, marker count and backup digest.
5. If interrupted, keep the stopped state and rerun the **same** command/backup path.
   Runtime refuses an unfinished migration; the offline tool verifies the archive and
   exact commit/cleanup prefix before resuming. Never manually delete the intent or
   repair a disagreement by choosing the highest value.
6. After a successful migration, verify the exact new release/profile, empty intent,
   matching counter/witness and pending FIFO before authorized activation. Do not
   restart an older binary against format 2. Restoring a backup requires a separate
   stopped-writer recovery plan covering both code and complete related runtime state;
   never restore the counter alone. Backup retention/offloading/deletion is a separate
   authorized operation.

Like the old per-sequence format, local evidence cannot detect a coordinated rollback
of the entire storage to a coherent earlier snapshot after process restart. That
stronger guarantee requires an independent trusted witness (for example on the server).
An initialized instance does reject a rollback relative to its observed high-water.

Targeted regression command (disposable fixtures only):

```bash
node --test /absolute/path/to/source/conf/codex-bridge/test/ack-checkpoint.test.mjs \
  /absolute/path/to/source/conf/codex-bridge/test/agent-client.test.mjs
```
## Native text-file executor (核对日 2026-10-12; source baseline `5b902c1b`)

`nativeConversationTextFileEnabled` is an opt-in Runtime profile flag and is
independent of image permissions. The native text lane is ready only when the
profile flag, native HTTP polling configuration, and actual text executor/poller
are all ready; it does not enable or advertise image generation. Capability is
carried by the online registration and bound to the live Runtime session; ordinary
presence status is not treated as an independent readiness revocation. Execution uses a
separate native run directory and the existing one-shot lease/START, upload and
commit path. Codex receives `exec --cd <private-run> --sandbox workspace-write`
with `--ask-for-approval never` and a fresh session; the main CHAT executor remains
read-only. Only actual non-empty UTF-8 `outputs/result.txt` bytes without NUL,
symlink or hardlink output are returned as `text/plain`; the existing MIME mapping
uses the fixed upload filename `output.txt`. This capability is off by
default and source readiness alone is not authorization or deployment evidence.

## Managed native CHAT activation

`AGENT_MANAGED_CHAT_SCOPES_FILE` points to a canonical private operator-owned JSON
file: `{ "schemaVersion": 1, "authorizations": [...] }`. Each authorization has
exact `tenantId`, `clientId`, `ownerJiacn`, `agentId`, `generation`, `profileId`.
There is no CLI version allowlist or generated-protocol digest gate. The old
`appServerSchemaContractId` field has no effect and is not required.
Only this exact managed identity receives native CHAT/typed controls; other
managed identities do not inherit global CHAT activation. CHAT cwd is allocated
from the managed profile identity, not copied from a template. A scope enables
measurement, not READY: the integrity-measured executable and initialized adapter
still determine readiness. This does not enable INSPECT or image generation.


### 原生 API 单一地址（2026-10-06）

接应程序的 `workspaceFileApiOrigin` 是所有原生 HTTP lane 的唯一 API 地址，包含任务文件、受控执行和 INSPECT 资料读取；由操作员的来源 profile 配置，managed profile 不得覆盖。复用相同 origin 校验：远端 HTTPS，或同机显式 loopback HTTP；不含凭据、路径、query 或 fragment，不硬编码端口，不通过公开业务 proxy 暴露 `/internal`。

精确 managed CHAT scope 的 `inspection` 只包含身份授权下的输入/状态目录、测量 profile、provider 和 carrier policy，不再包含 `apiOrigin`。旧独立字段 `inspection.apiOrigin`、`typedInspectionApiOrigin` 必须移除，不能双轨兼容。既有 private roots、AgentRuntime 身份与manifest/字节完整性、provider HTTPS及隔离测量不变。

### INSPECT 模型启动前失败恢复（2026-10-06）

收到 durable ACK 的原 dispatch 不依赖服务端重新派发。客户端启动/恢复时，仅对明确 `CHAT_FAILURE`、`RECOVERY_REQUIRED` 且没有 preparation/engine/final 及其时间证据的 INSPECT 原记录，在 profile lock 内核对原 key/fingerprint 后转为 processing，沿原身份重新测量、读取及校验资料。`markPrepared` 在 thread/start 与 turn/start 前同步持久化，因此这条路径不重跑已经启动的模型。每个客户端进程对同 key 仅尝试一次，不因反复 resume 盲重试。

已有 preparation/engine、未知 acceptance 或进程中断状态禁止重新启动；已有 final 只恢复原最终消息发布/服务端持久确认。不得手工移动 inbox 文件、重置数据库 outbox 或新建业务请求替代恢复。

INSPECT 测量完成会触发携带最新声明的重新注册。读取资料和恢复引擎前必须等待当前精确 registration ACK；旧 ACK、presence 和仅本地测量成功均不能释放原生读取。慢 ACK 继续等待，不增加强制业务 deadline；拒绝/断线/发送失败则关闭此路径。资料 GET 非200只记录 HTTP 数字状态，不读取或输出错误正文、凭据。

INSPECT 的 v3 原生输出 schema 进一步固定 `deliverable=false`、`deliveryRelation=null`，不把资料读取回复关联成可验收成果。模型终态返回后，即使成果关联/其他严格校验拒绝回复，也必须保留原私有引擎状态供只读核对，不得在 finally 删除唯一终态，再用新模型 turn 补偿。历史已被删除的引擎状态不可能由本修复补回；缺少原终态时不能伪造成功。

恢复只允许打开已存在且有精确 binding marker 的原引擎目录。原目录/marker 缺失时返回 `TYPED_INSPECTION_RECOVERY_STATE_MISSING`，不重建目录、不复制新凭据、不启动新 adapter 或模型 turn；必须另行安排明确的全新验证请求，不能冒充原 turn 的终态恢复。

### 原生资料读取与执行技能边界（2026-10-22）

Runtime 1.2.6 的定向修正基于 `6c2cadc6`：CHAT 模型输入包含 Context Envelope **及本 turn 实际投递的授权 material carriers**。`availableActions[].inputMimeTypes` 只限制对应技能执行，不限制原生读图/阅读；原始来源仍保留原格式、hash，原生输入可使用已验证的解码派生图。不能因为编辑技能只接受 PNG/JPEG 就要求已投递 AVIF 的用户重新上传。无 carrier 或实际不可读仍需如实提示，不猜内容、不用阅读权限扩大技能权限。回归入口：`test/materials-chat.test.mjs`、`test/juyiting-action-outcome.test.mjs`；本节描述源码，线上是否切换以版本发布记录为准。

## Skill management SM-C1 (source candidate, 2026-10-23)

Task `SKILL-MANAGEMENT-RUNTIME-20261023` builds on source
`cbc1050825a40378313f283e9f25dc46d44c1ea4` (including its removed Codex
version/generated-protocol gates). Runtime candidate is **1.3.0**, execution
library **1.1.0**, not an installed/online release. CYF interface-standard
**1.2 (2026-10-14)** and the SHA-locked SM-C1 schema are the wire authority;
public protocolVersion remains 1 and skill management/capabilities schemaVersion
is 2. Fixture provenance and migrated security/recovery tests are documented in
`test/fixtures/skill-management/README.md`.

The existing authenticated Runtime execution host routes taskless management
commands directly to `SkillInstallManager`, outside the task inbox, invitation
TTL and HTTP task-ACK path. PREPARE validates exact archive length/hash,
SKILL.md/manifest, safe extraction and actual runner dependencies without
publishing discovery. ACTIVATE requires its exact PREPARED authorization.
POLICY enables/disables only the precise active installation for new discovery;
READ observes the original journal/marker, never redownloads, switches or calls
a provider. An instruction package explicitly has `manifestSha256:null` and
`NOT_EXECUTABLE`; it does not become EXECUTE_SKILL capability.

Private facts live under the existing per-subject manager state root's
`management-v2/`: integrity-checked `journal.json`, `packages/`, `staging/` and
`stale-locks/`. Packages are immutable, keyed by exact installation identity and
retained without automatic GC. CODEX_HOME/skills contains only published enabled
views; publication copies/disabled views are held outside discovery at
`CODEX_HOME/.cyf-skill-view-staging`. Both parent inode identities are fenced
on atomic cross-parent switching. Do not manually move these views or restore an
old journal over newer facts.

A command is durably received before ACK. Receives, execution and receipts are
serialized under the existing cross-process owner-fenced lock. Exact ACK/result
bytes persist across boots and authorized delivery epochs; the original
`executionRuntimeInstanceId` is not the current transport boot. Only an exactly
correlated committed receipt retires the result. Missing/uncertain switch
proof yields UNKNOWN and observation-only recovery, not failure/reinstallation.
Only a proven RECEIVED, never-started command may resume execution. Legacy
schema1 journals are retained, not decoded or automatically replayed.

The registry publishes its schema2 subobject via authenticated registration and
`refreshCapabilities`, not presence. Native execution uses protocol6 only, with
an explicit PRIVATE or TASK conversation scope. Each selected skill carries an
`executionBinding`: execution ID, canonical scope hash, grant revision, Agent and
exact immutable installation/product/package/manifest/permission references.
The separate SM-C1 management binding definition is unchanged. Result recovery
resolves the retained installation, never a newer package selected by name.
Protocols1–5 are historical read-only, not executable or automatically replayed.

The sole native queue is `/internal/agent/executions/commands`; lease, input,
output, effect, recovery and usage paths are below
`/internal/agent/executions/{executionId}/runs/{runId}`. Both scopes use the same
executor and checkpoint store. API retains business authorization; the Runtime
does not create a task for PRIVATE or grant tools from model prose. The generic
D06 adapter is restricted to its declared task command types and does not accept
native protocol payloads as a fallback. This does not retire SM-C1 or E05.

Implementation status (2026-11-17): Runtime source and focused diagnostics only;
matching API admission/DTO/routes and database migration are not yet complete.
Do not install this Runtime alone against API5. Coordinated deployment must
first drain accepted5 executions, projections and outstanding usage; changing
the declaration or schema files is not a cutover or production acceptance.

This source change does not install, migrate live state, change credentials or
systemd. CYF's fixed program directory is `app/`, not releases/current; any future
release must preserve package/commit/tree/file digests, identity, locks and
recovery under the separately authorized controlled installation process.


### CYF default execution model display (2026-11-05 candidate)
Registration now includes optional `executionModel`: explicit `codexModel`, otherwise the
existing app-server config readback's `config.model`; unknown is null. `chatModel` overrides
and tool-specific models are not projected as the default execution model. This publishes no
credentials/endpoint configuration and adds no config read or provider request. The API stores
this as display metadata, not per-call billing authority. Roll out the nullable API schema and
consumer changes together; do not backfill a target model as a reported fact. Versions here
are source candidates, not installation evidence. CYF AGENTS/RB-1 and the 600-second Flow rule
apply; Flow must not call/wait for production hosts.

## 独立原生执行环境（1.1.57）

原生技能由 `NativeExecutionProfileRuntime` 独立探测、声明和执行，不以资料读取的 `inputCarriers`、materializer 或证据就绪为前置。资料与原生执行共享 `IsolatedEngineProfileRuntime` 的文件/进程/网络隔离，不共享能力结果。注册与提交/失败清理使用同一原生对象；关闭期间停止能力刷新。

仅原生执行的本地主体配置示例（值为占位符，不含凭据）：
```json
{
  "workspaceFileApiOrigin": "https://api.example.invalid",
  "workspaceFileRootDir": "/private/subject/workspace-files",
  "nativeExecutionProviderId": "operator-provider",
  "nativeExecutionProviderBaseUrl": "https://provider.example.invalid/v1",
  "nativeExecutionProviderWireApi": "responses",
  "nativeExecutionNetworkConnectTimeoutMs": 3000
}
```
还须保留该主体已有 `codexBin`、`codexHome`、身份与可信 Provider 授权。不得复制其他主体 HOME/凭据。显式原生 Provider 配置必须完整，不与旧配置拼接；未配置上述 Provider 字段时，兼容使用同主体已有 `typedInspectionProvider*`（restricted-proxy）配置，而不要求资料读取开启。缺配置/探测失败不声明就绪，不影响资料读取或普通聊天。

默认私有输入/状态根位于 `workspaceFileRootDir/.native-runtime/<主体目录>/{probes,state}`。可由本地静态配置指定 `nativeExecutionRootDir`/`nativeExecutionStateRoot`；旧资料根已配置时保留原生请求原有路径，防止破坏绑定恢复。跨主体可写根仍由现有 manifest 统一检查；托管模板只允许 Provider 标量，不继承私有根。传输连接超时不是业务请求/流的强制 deadline。

代码修复不替代生产配置或发布：缺少该主体可信 Provider 时，须在获授权后单独配置并部署验证。聊天能回复不证明安装技能已执行。

### Model file authentication (1.1.76)

CYF model execution reads only the subject's `CODEX_HOME/auth.json`, with the
exact API-key shape `auth_mode=apikey` and `OPENAI_API_KEY`. Config explicitly
uses `cli_auth_credentials_store="file"` and a Provider with
`requires_openai_auth=true`, without `env_key` or alternate credentials.
Ordinary execution retains the source file; isolated execution seals only its
private bootstrap copy. Effective app-server config is checked before provider
catalog requests. Skill service environments and Runtime identity are separate.
Operator provisioning, stopped cleanup and the offline one-time migration are
specified in `../cyf-agent-runtime-v1/HOSTING-CONTROL.md`. No runtime legacy-env
fallback or automatic credential rotation is implemented.


### Material capability boundaries (2026-11-16 source change, not an installation claim)

CHAT delivery validates the measured carrier contracts actually selected in the
frozen manifest, not every unrelated format advertised at admission. Losing an
unused audio/image format must not block a turn that only uses an unchanged file
carrier. A missing/changed selected carrier still fails locally before delivery;
identity, sandbox isolation, hashes and exact input receipts are unchanged.
The carrier receipt proves delivery, not model comprehension. Unmatched files
remain in the API-authorized source catalogue for model-selected native file
execution; do not fabricate a preview carrier or infer that a model understands
all files from a generic LOCAL_FILE transport declaration.

### 已安装技能的宿主能力

技能包可在 `SKILL.md` 的 `metadata.native-capability` 声明需要的操作（如 `images.generate` 或 `images.edit`）。声明不是授权：只有已验证安装包的 SHA-256 与该主体配置的对应操作一致，才提供宿主工具。旧包没有声明时沿用已有的精确摘要绑定；技能名不参与选择。声明不受支持或与授权冲突时不执行，不按普通本地技能计量。图片协议、独立用量和已启动调用的恢复约束由图片适配器处理。

## team-node-1 — isolated, unpaid integration only

Off by default. The measured native session lane negotiates `Team-Protocol: team-node-1` only if `CYF_TEAM_NODE_SYNTHETIC_ORIGIN` **exactly** matches its numeric loopback API origin. Only `notice:1` is enabled there; the two campaign fixtures additionally require `CYF_TEAM_NODE_SYNTHETIC_PROMOTION=1`. The API must independently register the capability, validate the actual installation, owner/agent binding and authorize every operation. Never enable on a production host. No model, skill, shell, chat or v6 resume path is used for these commands.

A live authenticated Agent lane starts at most one new team attempt at a time, before creating a sandbox or requesting a lease. Waiting work is rediscovered, not replayed from a queued payload. Other Agents, ordinary v6 scopes and receipt-only recovery remain independently eligible within the host limits. This local bound does not replace server-side claim accounting.

The offline fixture adapter needs Linux (Debian layout, arm64/x64), `/usr/bin/bwrap`, unprivileged user namespaces, system Python 3 and libseccomp. Before advertising templates, the lane runs the same sandbox with an empty input directory up to the ready handshake only. Ordinary hints reuse the result for at most 120 seconds within the same session. They do not postpone the next probe, whether the previous check passed or failed. An expired or withdrawn result cannot start a new claim from a delayed inbox page; pending receipt queries are independent. A failed probe sends the authenticated team discovery GET without `Team-Templates` to withdraw supply; ordinary v6 discovery and receipt-only recovery remain independent. If local space or quota runs out during execution, the lane requests immediate rediscovery without templates and waits one renewal window before probing again. This never removes a claim or retries work. Readiness never substitutes for admission. Each attempt starts its own private process, network namespace, read-only material mount and empty context. It verifies mounted bytes before admission. Only a fresh HTTP 200 `STARTED` winner may release computation. The private `team-nodes` journal persists no content, session header or lease token. A completed POST is only `STAGED`; a lost admission, consume or result write permits receipt queries only, including after restart. Earlier claim/context losses without a binding are left for server recovery. Never delete the no-replay markers to retry work.

Immediately before advertising, the lane reads current readiness again. A withdrawn or expired result produces a discovery request without templates. `SKILL_TEAM_READINESS_EXPIRED` means there is no longer a current result; it is not evidence of a sandbox failure.

Both the probe and the new worker must complete the same empty startup handshake within five seconds. This timer ends before lease acquisition and never limits work. If readiness expires or is withdrawn during startup, no lease is requested. A failed worker startup withdraws supply for a renewal window; rediscovery does not replay the marked command. The existing local poll diagnostic distinguishes `SKILL_TEAM_STORAGE_FULL`, `SKILL_TEAM_DEPENDENCY_MISSING`, `SKILL_TEAM_LAUNCH_DENIED`, `SKILL_TEAM_HANDSHAKE_TIMEOUT` and `SKILL_TEAM_HANDSHAKE_FAILED`. The last means only that no valid ready message was received, not that a particular kernel policy caused it. Check the prerequisites above as the execution user. No worker text is logged or sent to the API.

**NATIVE handoff:** [golden transcripts](test/fixtures/team-node-1.json) contain the actual synthetic requests/responses (normalized correlation IDs, test fences only); `multipart.file.utf8` and binary response `utf8` denote exact UTF-8 bytes. [Canary](test/fixtures/team-node-canary.mjs) is a source-only JOIN host: pass `teamCanary({apiOrigin,rootDir,registrationAck,session,send,promotion:false})` a private directory, the test server's actual registration ACK and session, and its authorized Fetch-compatible transport. Call `poll()` for discovery, `reconcile()` for pending receipts only, `stop()` on disconnect. By default it rejects ordinary inboxes. The isolated mixed probe permits an empty ordinary inbox only; `probeStatus()` gives the local readiness category, never server eligibility. Never pass a live account or reuse state across installations. `node --test test/team-node.test.mjs` uses in-memory HTTP only.

* Goldens pin underspecified adapter choices: refs sorted by `refId`, `inputDigest = SHA256(teamCanonical(inputManifest))`, `snapshotSha256 = inputDigest`, `nativeEpoch = lease.version`. `/inputs` preserves schema 6; `inputRef = refId`, `sourceKind = kind`, `sourceIdentity = {version}`. `SOURCE`, `UPSTREAM`, `DECISION`, `RETAINED`, `REQUIREMENT`, `INSTRUCTION` are the closed input kinds. Evidence uses the full manifest as `usedRefs`; `team-evidence-v1.json` is a separate staged file, never a user deliverable.
* Admission `limits` are decimal strings: `maxInputBytes`, `maxOutputBytes` (total including evidence), `maxDurationMs`, `maxCostUnits` (synthetic use is zero). The existing result payload and schema-2 digest stay unchanged; the negotiated commit response is `{receiptId,disposition:"STAGED"}`. The server owns the one-use CAS, dual lease transaction, authorization, validation, adoption and accounting.
* The adjacent Runtime host must admit exactly the four negotiated `/team/{context,admission,consume,receipt}` POSTs in `lib/runtime-client.mjs` and include `team-node.mjs`, `team-node-wire.mjs`, `team-node-synthetic.py` in `lib/execution-adapter.mjs`'s payload before host testing. The bridge does not override that allowlist. The source-only canary is not a release or production transport.
