# 视频事项宿主交接（候选，未部署）

`international-video.seed.json` 是**新**兵工坊工具的建稿材料，不能原样作为 idea 模板提交。先取出 `skillKey`（`content-research`），用其余字段作为 `my-tools/ideas` 的 `template`，保留 `schedulePersona` 和 `resultSkill`。确认承办 Agent 已安装技能且已获联网检索授权，再将 `agentId` 与取出的 `skillKey` 加回 `document` 保存草稿。回读核对版本与内容后再发布，不覆盖文字工具，不复用旧授权。默认使用 content-research 的 broadcast 格式。定时任务只创建事项；`bilibili-publish` 是事项结果动作。检索方只交简报，不接触 MID、收件人、浏览器或配置。没有可靠更新或授权不足的简报应拒绝制片，不能用旧作品填补，也不回退发文字。

## 安装边界

- 单独放置 root 管理的宿主文件，保持 `/opt/cyf/video/{conf/skills,tools/video-result}` 相对结构，不从技能下载目录执行脚本。Python 3.11 venv 需要 PyAV、Pillow，Node 需 `@resvg/resvg-js`、Playwright，另需 FFmpeg、中文字体、受控有头显示与 isp 会话。两个 unit 仅示例；socket 父目录 root 0700、socket 0600，只允许本机 root Runtime，服务以 isp 运行。不要把宿主工具、收件信息、素材、配置、会话打入技能 ZIP。
- `/etc/cyf/video-result.json` 及上级目录须 root 所有、非 root 不可写。配置文件只让服务读取。字段 `mid`（本人字符串）、`publicationSha`（工具发布摘要）、`until`（毫秒），`state/inputs/exports` 为三个不同的持久私有目录（isp 0700），`node/modules/font/ffmpeg/playwright/session` 为固定绝对路径，`prepare/review` 均指向随附 `preparation`，`publisher` 指向随附同名可执行文件。禁止从简报读取路径。仅使用已获授权的隔离服务，禁止模型或其他租户访问这些目录。不要在任务区存放生产去重记录。上线前须配置状态备份、素材清理及恢复时的只查原稿处理。
- 本人 Runtime 的主体配置 `nativeVideo` 需同样的 `mid/publicationSha/until`，另有 `socket=/run/cyf-video-result/owner.sock`，`creator/publisher` 分别固定本人当前 `video-create/bilibili-publish` 的 `{installationId,packageSha256}`。保留独立 `message-send` 渠道配置。API 需单独上线迁移 `agent-video-result-v1.sql`，完成前保持 `jia.agent.native-video.enabled=false`。仅发布技能包不会启用能力。

## 授权成果异步宿主

升级顺序：先后端，核对原在途 RENDER/CHECK 并停止旧消费者，再更新独立宿主及 Runtime，重新登记设备。宿主配置 `allowOwnerJobs:true`，不得同时启用 `allowDirectRender`，默认禁投 `allowPublicSubmission:false`。异步模式拒绝旧同步入口。直连制片须独立实例、状态和 socket，不能配置为投稿入口。后端订单与 host 的授权期限、版本、账号、素材摘要须匹配；旧 RENDER 不自动迁移。

受控适配器使用 `/v1/jobs/submit` 或 `/v1/jobs/lookup`，operation 为 `owner.render` 或 `owner.publish`，providerRequestId 为 SHA-256(步骤名 + 冒号 + 原订单 operation)，destinationSha256 为授权发布版本，input 携带原始绑定。仅首次制片带正文。宿主单线程串行处理，最多 16 个在途请求，超过容量不受理。受理凭据落盘后才排队。已完成可回读；宿主中断会丢失尚未完成的内存工作，制片返回失败，不自动重做。投稿结果不明只核对原稿，缺证据不得补投，可能等到订单到期。需保留状态目录、原始配置和提交凭据；此协议不保证断电后继续渲染。禁投时测试应在登记投稿意图之前被拒绝。

## 新订阅：供稿直接制片

`content-research` 的 broadcast 成果由事项交给内置制片模块。`prepare/review` 都指向 `preparation`，`editorial.edgeTts` 指向已授权 CLI；宿主在已有账号、工具版本和截止时间范围内配置一次 `editorial.program`。下面只是测试示例，发布分区和声明由账号本人确定：

```json
{"category":"测试","tid":1,"tags":["测试"],"publicNarration":true,"original":true,"noReprint":true,"licensedMedia":{}}
```

不需要任何逐期签字、`approval.json`、`ingest.py` 或 `content-review`。不与 `approvals`、`approvalWaitMs`、`preapprovedIssues` 混用。没有合法的系列配音、原创与禁止转载授权时不得配置这些声明。`licensedMedia` 可省略；按简报原文 URL 精确映射到 `[{type,sha,ext,credit,license}]`，文件取自 `editorial.assets`。没有匹配用原创 SVG，不把搜索到的图片视为已授权；已匹配但损坏的素材停止处理。不要传入订阅人的私人信息。

供稿完成后自动执行结构检查、同稿独占、合成和成片技术检查，不为事实或版权签发审核结论。按完整配置字节摘要绑定，配置变化会阻止旧成片继续投稿；同稿换事项不重投，故障不清空持久记录。`allowPublicSubmission`、本人订阅授权、平台审核以及公开可播放验证不变。新订阅建议先以禁投模式验证。下列方式仅兼容旧配置，缺少旧审签文件不会自动改为直通。

## 旧版外部文件交换

`preparation` 是交换接口，不是检索、TTS 或自动审片服务。需另接获准的供稿及审片方，不能由简报自证权利。一次 render 的准备、渲染和回读共享约 870 秒；未接入时不要启用领取。所有文件在 `inputs/<operation>/` 中以 0600 权限原子交付，先写素材再写响应。审批文件不得由模型自由写入。

1. `brief.json` 含 operation、sourceSha、content、deadline。出稿方核对来源，按内容选用许可视频、照片或示意图，生成同源晓晓 MP3、SRT。存放 `<文件sha256>.<扩展名>` 及 `sources.json`（来源、许可、时间、片段）、`metadata.json`（title、description、tags、category、tid、original=true、noReprint=true、aiDeclaration=含AI生成内容）。简介含 `制作编号：` 加本期 operation 前 20 个十六进制字符，用于区分同名期次，不能含订阅参数。不能确认自制、禁止转载及 AI 声明时拒绝。
2. `plan.json` 返回 operation、sourceSha、metadataSha、sourcesSha、rightsCleared、aiDeclared、title、coverTitle、voice=`zh-CN-XiaoxiaoNeural`、segments。每段 `narration/label/heading/mp3/srt`（后两者是摘要），另有 `credit` 和 `media:{kind:photo|video,sha,ext:jpg|png|mp4}`，或 `fallbackReason`。拒绝时回 operation、sourceSha、status=REJECTED。服务渲染到 `exports/<operation>/`。
3. 审片方按 `review-request.json` 的 proof 核对六文件、同期来源、公开文案、素材权利、声音字幕和封面后交 `review.json`：operation、sourceSha、reviewed 布尔值、proofSha（对 proof 用 adapter.encode 后 SHA-256）。仅通过才进行独立离线预检并请求 seal。
4. seal 后仅一次 submit。使用总锁、账号锁和独立有头显示；核对当前 MID、草稿、分区、声明、视频标识及文案后才允许一次点击。结果未知、审核中、弹窗、登录失效或进程中断时**不重投**。lookup 只读；账号后台匹配本期编号、时间、标题，独立访客播放且 Runtime 匿名复查通过才交 BV 号。没有 click 记录、仅有草稿或无法核实的结果需人工对账，不删除标记重试。消息受理不等于用户已阅。

## 验证边界

`tests/video-{motion,publisher}.test.mjs` 和 `tests/test_video_{adapter,skills}.py` 做离线校验，VIDEO_FIXTURE 启用真实合成。浏览器 DOM、上传、草稿封面裁切、平台字段及账号权限仍须在另行授权的真实联调中确认，尤其应先独立核验两种封面与声明，再开放正式提交。没有生产发布或投递回执。禁用开关不等于撤回已经点击的投稿。

## 旧版逐期审签（兼容）

默认保留上面的文件交换接口。只在宿主配置中增加 `editorial` 才启用内置制片与技术审片；仍使用 `prepare/review` 指向同一份 `preparation`。由适配器用自己的隔离 Python 环境启动，需 PyAV。`editorial` 字段：

- `edgeTts`：获准的本机 edge-tts CLI 绝对路径，root 管理且上级目录均不可由其他人写入。只通过 stdin 传已经准许公开的中文口播，固定晓晓、音高 +4Hz、初始速率 +35%，再用实际音长校准到 330 字/分钟。无授权不合成，合成失败不改用其他服务。
- `approvals`：独立审签方管理的目录。`brief.json` 产生后可用 `approvalWaitMs` 等待原子交付（默认 0，计入总时限）。`<operation>.json` 与全部上级目录须 root 管理、其他人不可写。记录包含 `operation,sourceSha,mid,publicationSha,until`（毫秒，不晚于宿主授权），`factChecked,rightsCleared,publicNarration,original,noReprint` 必须明确为 true，另有 `category,tid,tags,items`。技术审片不能代替事实核对或权利审签；不能让中标方、供稿文字或模型生成自己的授权记录。审签材料摘要在制片、审片、投稿及点击前重核。
- `assets`：已获授权的本地文件库，按 `<sha>.<ext>` 读取，不访问供稿中的链接。审签记录 `items` 依次给出 `{url,assets:[{type,sha,ext,credit,license}]}`，与简报逐条同序同网址；依次优先 `onsite-video,onsite-photo,archive-video,archive-photo`。视频为预选好起点的 mp4，图片为 jpg/png。只有 `assets:[]` 且给出 `fallbackReason` 才允许 SVG。授权不足、文件损坏、资料摘要不符均不降级。

内置模式接收 `international-video.seed.json` 规定的结构化简报。无新闻输入 `{"items":[]}` 不配音、不投稿、不发旧链接。技术审片检查文件摘要、每段旁白与音频标识、全片解码、各段非黑画面与非静音、时长及原有预检；不声称识别了语义、口误、构图或版权。`VIDEO_LIVE_TTS` 测试仅在显式传入获准 CLI 时对公开测试句出声，不调用发布驱动。

## 旧版素材入库与只制片验证

独立审签方交付的只读目录含 `brief.txt`（本期原始简报字节）、`approval.json`（上述审签记录）、各项 `<sha>.<ext>`。目录及所有上级须 root 管理，不允许从模型可写的素材目录直接导入。由原有审签方交接时调用 `python -I ingest.py <固定宿主配置> <交付目录绝对路径> <独立确认的approval.json摘要>`。工具不生成审批结论；命令参数不得取自简报。两项目标目录需预先创建为 root 所有、服务组可读可进入、无组写权限。逐一校验简报、绑定、权利与素材，先入库素材再原子发布审签记录；同版本可重复导入，冲突不覆盖。移走对应记录撤回后续授权，不撤回已提交作品。

宿主 `allowPublicSubmission` 默认关闭。只制片联调不配置浏览器或真实账号，不接生产领取；提交请求在落标记前即被拒绝。只有正式生产联调授权后才可显式设为布尔 `true`，且不能替代本人订阅的公开投稿授权。`tests/test_video_socket.py` 在显式配置的隔离目录使用真实 fd3、子进程、审签导入及配音验证，不读取生产账号。

### 单期预审（可选，非通用自动授权）

`editorial.preapprovedIssues=true` 时只接受独立签发的 `scope: "single-issue"` 记录，删除 `operation` 字段，其他检查不变。用同一 ingest 入口先导入，再由供稿方原样交付 `brief.txt`（包括换行，不能让模型重新转写）。以 `approvals/issue-<sourceSha>.json` 匹配，制片前独占写入持久 `state/issue-<sourceSha>.json`，审片和点击前复核。首次领取即消耗，失败不重置，禁止清空或回滚防重记录。无匹配、过期、撤回或其他事项重用一律停止。不与按 operation 审签混用。需另接独立签发方，不能自行签发检索结果。

访客播放另配 `guestChrome` 和 `guestChromeSha256`，指定支持实际播放的 Chrome 可执行文件和内容摘要，不传入登录态。前台公开播放只代表游客实测可开始播放，并非保证全片免登录。

上传使用可见按钮触发的文件选择器，等待标题栏确认接收。仅在页面仍为空闲选择页且未出现上传或验证状态时有限重试。草稿保存和最终点击不重试。提交子进程失败且没有点击凭据时，写入绑定本次意图的 preclick-failed.json，后续只读查询返回 REJECTED；已有点击或历史无证据仍只对账。journal 只记操作摘要前缀、动作、错误类型及代码行，不记录浏览器异常原文。

## 隔离的直连制片作业（候选，不授予投稿）

仅用于协议 6 固定直连事项。独立的宿主实例和私有目录，显式 `allowDirectRender: true`，`allowPublicSubmission: false`。原有供稿授权、素材检查、成片预检和截止时间仍适用。不要在现有发布实例上开启。API 需先支持异步 Effect，且运营授权 `media.render:<已安装包的 SHA256>:application/octet-stream`；Runtime 的主体配置 `directJobs` 按安装 ID 索引，每项固定 `installationId`、`packageSha256`、`operation`（`media.render`）、`mime`（`application/octet-stream`）、`destinationSha256`（宿主 `publicationSha`）、`socket`、`maxBytes`、`until`（毫秒）。首轮只接收文本，无模型、地址或命令选择权。该授权与旧定时任务发布授权不互通。

同一私有 socket 的 `/v1/jobs/submit` 先落受理记录；同键同内容只返回状态，换内容拒绝。单个制片进程忙时明确拒绝新作业；不无限排队。`/v1/jobs/lookup` 仅读当前作业，完成后 `/v1/jobs/output` 提供已检查的 MP4 字节，Runtime 使用通用文件契约，按长度和摘要流式落盘。当前文件显示为 `result.bin`，不是对 MP4 内联预览的承诺。宿主重启后已完成的结果可以读取；中断且无最终回执的本地制片返回失败，不重新执行。不得将这种中断策略用于有外部写入的发布操作。作业记录应和对应素材共同保留到授权截止和在途回收完成后，不能只清去重标记。
