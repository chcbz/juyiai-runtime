---
name: tool-maker
description: 在密议中创建、预览、修改、发布或下架用户自己的聚义工具。默认只保存草稿；区分仅凭码和首页可见，不处理付款。
metadata:
  version: "1.6.2"
---
# 工具制作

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

若本次 capabilities 明确含 `codeBundle.version=1`，可用 `operation:code` 生成真实前端代码，实现页面交互。文档包含 title、description、operation、files；files 正好包含 `index.html`、`style.css`、`main.js` 三个 UTF-8 文本（总计不超过 32768 字节）。HTML 写页面主体，CSS 与 JS 分别写入对应文件，宿主负责加载；不引用外部脚本、样式或网络。`operation:code` 仅本地运行。若 `taskCapabilities` 包含所需能力，事项工具使用 `operation:task`、原有固定价格及执行字段，并加同格式 files。由工具 HTML 自行绘制办理按钮、价格提示、进度及结果。按钮的真实 click 处理函数内，在任何 await 之前调用 `juyi.tasks.submit({text})`，即按固定价格提交一次；宿主不会再画按钮或要求二次确认。禁用重复点击；不要在加载、输入、恢复、watch 或计时器中提交。匿名用户授权返回后需重新点击；`juyi.tasks.watch(callback)` 监听当前事项也能恢复已接单页面，回调收到 `{status,outputs}`，其中 ready 后可取 `outputId`、`mime`。`juyi.outputs.readPreview(outputId)` 返回可预览图片 Blob，自行展示并释放 object URL；`juyi.outputs.download(outputId)` 从作者下载按钮的真实 click 中调用，走宿主原生下载能力。不可把 submit 成功当成交付完成、不收集账号令牌、不假装选择资料。保存草稿不等于上线。

需要选材时仅在契约允许且运行时提供 `juyi.materials.pick` 时，由作者页面的选材按钮在真实 click 中调用 `juyi.materials.pick({text})` 打开受控选择器，text 为当前输入。工具不读取文件字节、身份或令牌。宿主将所选固定版本绑定到事项；没有该能力则如实提示。

### 事项提交失败与原地重试（不用于 schedules）
- `submit` 和 `retryOriginal` 复用同一成功与异常处理，均须在用户真实点击中同步调用并防连点。成功等待 watch，不能当成已经交付。按钮不写费用。异常停止动画，保留输入、已选资料及预览。
- 只有 `e.outcome==='NOT_CREATED' && e.retryMode==='NEW_REQUEST'` 时恢复编辑和提交按钮。`TOOL_QUEUE_BUSY` 宿主底栏已提示；其他明确拒绝展示 `e.message`。版本变更不自动改用新价格，提示核对。
- `e.retryMode==='SAME_REQUEST'` 或 watch 恢复 `{status:'idle',retryMode:'SAME_REQUEST'}`：锁定选材和输入，提示重试可能完成下单，将原按钮改为“重试原请求”。此为 tasks.submit 的可选恢复能力，先检测 `typeof juyi.tasks.retryOriginal==='function'`。在点击内直接 `const request = retrying ? juyi.tasks.retryOriginal() : juyi.tasks.submit({text})`；无需重新构造参数、上传或传递幂等键。不可自动调用，不允许用新请求替代；新一轮清理重试状态。
- 未识别的异常、版本不符或缺少恢复能力：保持锁定，提示核对原事项；不按错误文字猜测，不能展示虚假成功。检查正常、繁忙、断线、刷新、连续点击、重试后验收和下载。
