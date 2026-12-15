# 视频事项宿主交接（候选，未部署）

`international-video.seed.json` 是**新**兵工坊工具的 idea 模板，不是已发布工具。发布时由本人选择承办 Agent 和检索技能，不覆盖文字工具，不复用旧授权。定时任务只创建事项；`bilibili-publish` 是事项结果动作。检索方只交简报，不接触 MID、收件人、浏览器或配置。没有可靠更新或授权不足的简报应拒绝制片，不能用旧作品填补，也不回退发文字。

## 安装边界

- 单独放置 root 管理的宿主文件，保持 `/opt/cyf/video/{conf/skills,tools/video-result}` 相对结构，不从技能下载目录执行脚本。Python 3.11 venv 需要 PyAV、Pillow，Node 需 `@resvg/resvg-js`、Playwright，另需 FFmpeg、中文字体、受控有头显示与 isp 会话。两个 unit 仅示例；socket 父目录 root 0700、socket 0600，只允许本机 root Runtime，服务以 isp 运行。不要把宿主工具、收件信息、素材、配置、会话打入技能 ZIP。
- `/etc/cyf/video-result.json` 及上级目录须 root 所有、非 root 不可写。配置文件只让服务读取。字段 `mid`（本人字符串）、`publicationSha`（工具发布摘要）、`until`（毫秒），`state/inputs/exports` 为三个不同的持久私有目录（isp 0700），`node/modules/font/ffmpeg/playwright/session` 为固定绝对路径，`prepare/review` 均指向随附 `preparation`，`publisher` 指向随附同名可执行文件。禁止从简报读取路径。仅使用已获授权的隔离服务，禁止模型或其他租户访问这些目录。不要在任务区存放生产去重记录。上线前须配置状态备份、素材清理及恢复时的只查原稿处理。
- 本人 Runtime 的主体配置 `nativeVideo` 需同样的 `mid/publicationSha/until`，另有 `socket=/run/cyf-video-result/owner.sock`，`creator/publisher` 分别固定本人当前 `video-create/bilibili-publish` 的 `{installationId,packageSha256}`。保留独立 `message-send` 渠道配置。API 需单独上线迁移 `agent-video-result-v1.sql`，完成前保持 `jia.agent.native-video.enabled=false`。仅发布技能包不会启用能力。

## 供稿、制片与审片

`preparation` 是交换接口，不是检索、TTS 或自动审片服务。需另接获准的供稿及审片方，不能由简报自证权利。一次 render 的准备、渲染和回读共享约 870 秒；未接入时不要启用领取。所有文件在 `inputs/<operation>/` 中以 0600 权限原子交付，先写素材再写响应。审批文件不得由模型自由写入。

1. `brief.json` 含 operation、sourceSha、content、deadline。出稿方核对来源，按内容选用许可视频、照片或示意图，生成同源晓晓 MP3、SRT。存放 `<文件sha256>.<扩展名>` 及 `sources.json`（来源、许可、时间、片段）、`metadata.json`（title、description、tags、category、tid、original=true、noReprint=true、aiDeclaration=含AI生成内容）。简介含 `制作编号：` 加本期 operation 前 20 个十六进制字符，用于区分同名期次，不能含订阅参数。不能确认自制、禁止转载及 AI 声明时拒绝。
2. `plan.json` 返回 operation、sourceSha、metadataSha、sourcesSha、rightsCleared、aiDeclared、title、coverTitle、voice=`zh-CN-XiaoxiaoNeural`、segments。每段 `narration/label/heading/mp3/srt`（后两者是摘要），另有 `credit` 和 `media:{kind:photo|video,sha,ext:jpg|png|mp4}`，或 `fallbackReason`。拒绝时回 operation、sourceSha、status=REJECTED。服务渲染到 `exports/<operation>/`。
3. 审片方按 `review-request.json` 的 proof 核对六文件、同期来源、公开文案、素材权利、声音字幕和封面后交 `review.json`：operation、sourceSha、reviewed 布尔值、proofSha（对 proof 用 adapter.encode 后 SHA-256）。仅通过才进行独立离线预检并请求 seal。
4. seal 后仅一次 submit。使用总锁、账号锁和独立有头显示；核对当前 MID、草稿、分区、声明、视频标识及文案后才允许一次点击。结果未知、审核中、弹窗、登录失效或进程中断时**不重投**。lookup 只读；账号后台匹配本期编号、时间、标题，独立访客播放且 Runtime 匿名复查通过才交 BV 号。没有 click 记录、仅有草稿或无法核实的结果需人工对账，不删除标记重试。消息受理不等于用户已阅。

## 验证边界

`tests/video-{motion,publisher}.test.mjs` 和 `tests/test_video_{adapter,skills}.py` 做离线校验，VIDEO_FIXTURE 启用真实合成。浏览器 DOM、上传、草稿封面裁切、平台字段及账号权限仍须在另行授权的真实联调中确认，尤其应先独立核验两种封面与声明，再开放正式提交。没有生产发布或投递回执。禁用开关不等于撤回已经点击的投稿。
