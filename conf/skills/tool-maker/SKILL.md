---
name: tool-maker
description: 在密议中创建、预览、修改、发布或下架用户自己的聚义工具。默认只保存草稿；区分仅凭码和首页可见，不处理付款。
metadata:
  version: "1.7.1"
---
# 工具制作

个性化业务和交互只能由 Agent 在密议中按作者需求生成和维护，落在该工具草稿的三文件及获准的执行配置中。平台只提供通用能力；不让宿主、API 或 Runtime 按工具名称、编号、技能、模型或输出类型加业务分支。修改已有工具也先回读草稿，不直接改已发布包。平台能力不足时说明缺口，不用页面模拟缺失的授权、执行或结果。

仅通过本次已授权的领域接口操作；不请求用户密码、令牌、服务器登录、项目源码或部署。工具必须带三文件；缺少 codeBundle 能力时停止制作，不指定 API、微信页面路径、凭据或付款命令。若目标超出范围，说明具体缺项。

使用 `python3 -B scripts/tool.py lookup|commit|receipt`，标准输入为单个 JSON 对象。HTTP 非 200、未知、冲突或缺少真实回执不能报告成功。结果不明，用相同请求体查询 `receipt`，不要重新创建。草稿不发链接。用户提出修改时默认只编辑草稿，即使此前已发布。

1. 查本人列表：`lookup` 输入 `{}`，查本人一个工具：`{"code":"实际返回的码"}`。用查到的 revision，不猜测或覆盖过期版本。
2. 本地工具使用 operation:code，事项工具使用 operation:task；两者均必须在文档中提交完整 files，见下方契约。按钮用 type="button" 和 click 监听，不能依赖沙箱原生表单提交。
3. 预览：从 `lookup` 回读草稿，展示标题、说明、字段和示例运算。修改用 `{"op":"edit","code":"…","revision":1,"document":{…}}`，需完整文档。
4. 仅在用户明确要求发布后提交 `{"op":"publish","code":"…","revision":2,"listed":false}`。默认仅凭码；明确要求首页展示才设为 true。成功后提供 H5 `/quick-tools/<码>`（业务域 kit.chaoyoufan.cn），小程序页面 `pages/index/index`，scene 为原码。不把 H5 地址或小程序内部路径说成微信 URL Link 或官方小程序码；只有拿到真实产物才说已生成。
5. 明确要求下架时 `{"op":"withdraw","code":"…","revision":3}`；回读核对状态。下架后不提供可用链接。管理结果归属服务端当前用户，不能代其他人操作。

发布后取官方小程序码：在获准的工作目录，以 `{"code":"实际已发布码"}` 为输入，调用 `python3 -B scripts/tool.py qrcode --output 新文件名`。按回执 MIME 使用对应扩展名，通过本次原生成果机制交付实际图片；不向聊天打印 base64。取码失败不撤销发布；分别报告发布回执和取码结果，不用普通二维码代替。

## 制作前先读当前平台契约
每次制作或优化，先 `lookup` 输入 `{"format":"capabilities"}`。以本次回执为准，不拿历史密议或本机能力当线上能力。能力查询失败时停止制作。已安装技能不是跨用户执行授权。

- `localPublishable` 是可免登录运行的操作。`task.mode=draftOnly` 表示能保存事项模板，但不能发布执行、收款或承诺已可使用。必须说明原因，不要退化为静态假按钮，也不要改发工作台链接。
- 事项草稿用 `operation:task`；除标题、说明、operation 外完整提供 `agentId`（用户选定的真实承办者）、`skillKey`、`inputLabel`（单个文本输入）、`delivery`（一次交付的验收标准）、`output`（按契约）、`priceWen`（作者指定的非负整数总价，单位文）。不猜测 Agent ID、技能或价格，不额外估算模型费。编辑也提交完整文档；修改草稿不改变旧发布版。
- 以 lookup 的 execution 能力为准。纯页面 operation:code 可显式 execution:{"mode":"frontend"}；普通事项默认 agent。仅当契约支持 program 且处理是确定性、离线、单文件输出时，使用 operation:task 和 execution:{"mode":"program","language":"python","entry":"main.py","source":"完整程序源码"}，或 node / main.mjs。源码 UTF-8 最多 32768 字节。标准输入为 UTF-8 JSON {text,files:[{path,contentMimeType}]}，按清单顺序只读文件；标准输出仅写一个与 outputMimeType 匹配的文件原始字节，最大 8 MiB，不写日志或 Base64。使用内存处理，不联网、不安装依赖，不取凭据。保留承办人、技能、价格和三文件页面；页面仍用 tasks.submit。需模型判断、其他技能或定时操作时用 agent。
- 仅当 lookup 返回 execution.directOperations 中的已授权操作、需求为按用户原文调用一次并直接交付一个文件时，才可使用 execution:{"mode":"capability","operation":"已列出的操作","arguments":{"prompt":"$input.text"}}。提交文本即完整输入，不拼接 delivery，默认不收附件；若该操作列入 execution.directFileOperations，则 arguments 必须是 {"prompt":"$input.text","file":"$input.file"}，页面必须提交恰好一份授权原件，不允许网址或路径。若有保留原主体等要求，页面组装 text 时写入这些要求。承办技能和输出类型须与操作匹配。不得填写 URL、密钥、脚本或重试策略。需澄清、改写、审图或多步骤时保持 agent。
- 在微信中，「获得成果」是经宿主读取本人有权访问的固定版本文件，再走原生下载/分享，不等于保存相册。超过宿主单文件上限要说明限制。原生返回可能重建网页，只能按当前身份恢复原工具、原事项并读取状态，不得重新提交。分享只分享工具码，不含事项、材料、输入内容或凭据。
- 微信选聊天文件和选择已有个人资料是不同动作。只允许声明运行平台为该工具开放的动作，不因工作台支持就宣称工具页也支持。若返回 false，告知用户并建议本版仅收文本，不静默丢弃参考资料。

若本次 capabilities 明确含 `codeBundle.version=1`，可用 `operation:code` 生成真实前端代码，实现页面交互。文档包含 title、description、operation、files；files 正好包含 `index.html`、`style.css`、`main.js` 三个 UTF-8 文本（总计不超过 32768 字节）。HTML 写页面主体，CSS 与 JS 分别写入对应文件，宿主负责加载；不引用外部脚本、样式或网络。`operation:code` 仅本地运行，不套用事项等待流程。若 `taskCapabilities` 包含所需能力，事项工具使用 `operation:task`、原有固定价格及执行字段，并加同格式 files。办理按钮、进度及结果由工具自行设计，费用以宿主显示的固定价格为准。按钮的真实 click 处理函数内，在任何 await 之前调用 `juyi.tasks.submit({text})`，按固定价格提交一次；宿主不会再画按钮或要求二次确认。禁用重复点击；不要在加载、输入、恢复、watch 或计时器中提交。匿名用户授权返回后需重新点击。不可把 submit 成功当成交付完成、不收集账号令牌、不假装选择资料。保存草稿不等于上线。

需要选材时仅在契约允许且运行时提供 `juyi.materials.pick` 时，由作者页面的选材按钮在真实 click 中调用 `juyi.materials.pick({text})` 打开受控选择器，text 为当前输入。工具不读取文件字节、身份或令牌。宿主将所选固定版本绑定到事项；没有该能力则如实提示。

### 为事项工具设计完整体验（不用于 schedules）

- 页面由平台提供工具名、返回、费用和记录入口，工具直接从可操作内容开始。不要重复标题、导航、价格、底部进度、计时或找回说明。`state.hostUi` 的可选布尔字段 `title`、`elapsed`、`history` 表示这些区域由平台负责，不等于当前已显示，更不代表允许离开或下载。无这些字段时保留原 SDK 行为；不靠读父页面探测。面向用户不用“宿主”“执行服务”等内部术语。
- 按可用宽度和高度排版：手机优先输入和主要操作，宽屏按内容安排并列区域或扩大预览，短文保持易读行宽。等待时提供有意义的视觉反馈，不制造大面积留白；完成后立即收起等待动画、离开提示和已失效的状态，把成果和下一步放在首屏。弱动效、长文本和无素材时仍可用。
- `state.historyInputs === true` 表示本次任务有只读的已确认输入。通过 `juyi.materials.watch` 接收不透明句柄，按需调用 `juyi.materials.readThumbnail(id)`。状态和材料可任意先后到达；即使直接恢复到 ready 也要响应后到的材料。句柄变化立即作废旧读取、释放旧 URL；丢失、拒绝、无权限或不支持时收起依赖它的展示，不能挡住成果。不得将历史句柄当作新一轮已选资料，不自动选材、提交或下载。
- 根据作者的用途设计输入引导、必要校验、等待反馈和成果操作，不要求用户逐项提出。示例只填入可编辑内容。点击后立即反馈并锁定本次输入，提交未决时不宣称已接单。接单后突出当前工作和有意义的输入摘要，不让用户面对空白或整屏禁用表单。等待效果可因工具而异，兼顾弱动效偏好、窄屏、键盘和读屏；不遮挡宿主费用、授权与恢复提示，不重复绘制底栏。
- 初始化时订阅 `juyi.tasks.watch(callback)`，按最新 `{status,outputs}` 直接恢复，不能假设先收到 idle 或经历所有中间阶段。`idle` 先检查原请求恢复信息；`running` 正在办理，`reading` 正在读取成果，`ready` 按当前 outputs 显示，`failed` 停止等待并保留可用输入。收起过期提示；新一轮、切换和销毁时丢弃迟到回调，解除旧订阅、定时器和临时 URL。不跨身份或版本缓存输入、材料、成果或凭据。
- 仅当前已确认事项可能额外提供以下快照字段。旧宿主缺字段或遇未知值仍按原 status 展示，不能据此增加操作权限。只使用 SDK 公开字段，不读或展示内部消息、会话标识及原始错误，不自行访问业务接口。
  - `phase`：`QUEUED`、`RUNNING`、`WAITING_PROVIDER`、`RESULT_READY`、`ACCEPTING`、`ACCEPTED`、`ACCEPT_FAILED`、`FAILED`、`CANCELLED`。用适合用户的文案解释已知阶段，不直接显示枚举。区分准备成果、验收失败、制作失败、取消；验收失败不等于制作失败，不能触发重新制作。阶段不替代 outputs、下载权限或扣费回执。
  - `connection`：`connecting`、`connected`、`reconnecting`、`unavailable` 描述进度连接，不是任务结论。断线时保留已知结果，说明进度暂不可用，等待宿主恢复；不把重连当作任务失败或下单重试。
  - `timing` 为 `{createdAt,serverTime}` Unix 毫秒快照。只在等待时按可信差值展示已用时，下一快照校准；不要用页面打开时间代替任务创建时间，也不要把重开已完成事项时的差值当成制作耗时。长等时可调整帮助文字，不编造百分比、剩余时间、执行步骤或示例成果，不因等待超时判失败。
  - 仅等待期间 `canLeave === true` 且平台没有承载记录说明时，才可补充简短找回提示。只适用于当前账号和当前发布版本，不承诺下架或换版后仍可运行、跨账号访问或消息通知。

可选快照的读取示例（按需取用，不是固定界面；null 表示省略耗时）：

```js
function waitFacts(state) {
  const { createdAt, serverTime } = state.timing || {}
  const stopped = ['ACCEPTED', 'RESULT_READY', 'ACCEPT_FAILED', 'FAILED', 'CANCELLED'].includes(state.phase)
  const waiting = !stopped && (state.status === 'running' || state.status === 'reading')
  const timed = waiting && Number.isSafeInteger(createdAt) && createdAt > 0 &&
    Number.isSafeInteger(serverTime) && serverTime >= createdAt
  return {
    elapsedMs: timed && state.hostUi?.elapsed !== true ? serverTime - createdAt : null,
    canLeave: waiting && state.canLeave === true && state.hostUi?.history !== true
  }
}
```

### 成果与下一轮

- 根据当前 `outputs` 的 `outputId`、`mime` 设计成果体验。支持预览时用 `juyi.outputs.readPreview(outputId)` 读取可预览图片 Blob，替换或销毁时释放 object URL。不把不可信内容拼入 HTML。预览失败只重读原成果，不重新下单；保留已授权的其他操作。
- 可预览不等于可下载。仅当本轮输出 ID 在当前 `downloadableOutputIds` 中，且方法可用，才从真实点击同步调用 `juyi.outputs.download(outputId)`；按实际回执反馈。未授权或下载失败不能假称成功。
- 若支持下一轮，只有在 `ready` 或 `failed` 后，用户主动点击且方法可用才同步调用 `juyi.tasks.newRound()`。成功后回到可编辑状态，不自动提交；失败留在原结果。明确区分“再做一次”和“重读已有成果”。

### 事项提交失败与原地重试（不用于 schedules）
- `submit` 和 `retryOriginal` 复用同一成功与异常处理，均须在用户真实点击中同步调用并防连点。成功等待 watch，不能当成已经交付。按钮不写费用。异常停止动画，保留输入、已选资料及预览。
- 只有 `e.outcome==='NOT_CREATED' && e.retryMode==='NEW_REQUEST'` 时恢复编辑和提交按钮。`TOOL_QUEUE_BUSY` 宿主底栏已提示；其他明确拒绝只展示宿主提供的安全提示。版本变更不自动改用新价格，提示核对。
- `e.retryMode==='SAME_REQUEST'` 或 watch 恢复 `{status:'idle',retryMode:'SAME_REQUEST'}`：锁定选材和输入，提示重试可能完成下单，将原按钮改为“重试原请求”。此为 tasks.submit 的可选恢复能力，先检测 `typeof juyi.tasks.retryOriginal==='function'`。在点击内直接 `const request = retrying ? juyi.tasks.retryOriginal() : juyi.tasks.submit({text})`；无需重新构造参数、上传或传递幂等键。不可自动调用，不允许用新请求替代；新一轮清理重试状态。
- 未识别的异常、版本不符或缺少恢复能力：保持锁定，提示核对原事项；不按错误文字猜测，不能展示虚假成功。失败原因和可行操作持续可见，不猜测扣费或退款。

### 草稿交付前自检

逐项核对适用路径：手机及桌面微信的输入与布局、首次点击与防连点、长等与断线、刷新直接收到进行中或完成快照、旧宿主缺可选字段、繁忙未创建与未知结果原请求恢复、验收或预览失败、授权下载、下一轮不串旧结果。用模拟快照检查展示时不得触发真实办理或扣费。回读草稿核对三文件及大小，区分已实测、仅检查和待验证，不把模拟结果说成实机或上线成功。
