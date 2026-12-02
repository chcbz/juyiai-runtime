---
name: tool-maker
description: 在密议中创建、预览、修改、发布或下架用户自己的聚义静态快捷工具。默认只保存草稿；区分仅凭码和首页可见，不处理付款。
metadata:
  version: "1.0.0"
---
# 工具制作

仅通过本次已授权的领域接口操作；不请求用户密码、令牌、服务器登录、项目源码或部署。页面由文本字段和有限计算组成，不执行 HTML/JS，不支持直接扣费。若目标超出范围，说明具体缺项。

使用 `python3 -B scripts/tool.py lookup|commit|receipt`，标准输入为单个 JSON 对象。HTTP 非 200、未知、冲突或缺少真实回执不能报告成功。结果不明，用相同请求体查询 `receipt`，不要重新创建。草稿不发链接。用户提出修改时默认只编辑草稿，即使此前已发布。

1. 查本人列表：`lookup` 输入 `{}`，查本人一个工具：`{"code":"实际返回的码"}`。用查到的 revision，不猜测或覆盖过期版本。
2. 创建报名费均摊器示例：`commit` 输入 `{"op":"create","document":{"title":"报名费均摊器","description":"输入总报名费和人数，计算人均费用。","operation":"divide","leftLabel":"总费用（元）","rightLabel":"人数","digits":2}}`。静态说明页只用 title、description、operation:none；二元计算支持 add、subtract、multiply、divide，精度 0–6。不要收集付款资料。
3. 预览：从 `lookup` 回读草稿，展示标题、说明、字段和示例运算。修改用 `{"op":"edit","code":"…","revision":1,"document":{…}}`，需完整文档。
4. 仅在用户明确要求发布后提交 `{"op":"publish","code":"…","revision":2,"listed":false}`。默认仅凭码；明确要求首页展示才设为 true。成功后提供 H5 `/quick-tools/<码>`（业务域 kit.chaoyoufan.cn），小程序页面 `pages/index/index`，scene 为原码。不把 H5 地址或小程序内部路径说成微信 URL Link 或官方小程序码；只有拿到真实产物才说已生成。
5. 明确要求下架时 `{"op":"withdraw","code":"…","revision":3}`；回读核对状态。下架后不提供可用链接。管理结果归属服务端当前用户，不能代其他人操作。

发布后取官方小程序码：在获准的工作目录，以 `{"code":"实际已发布码"}` 为输入，调用 `python3 -B scripts/tool.py qrcode --output 新文件名`。按回执 MIME 使用对应扩展名，通过本次原生成果机制交付实际图片；不向聊天打印 base64。取码失败不撤销发布；分别报告发布回执和取码结果，不用普通二维码代替。
