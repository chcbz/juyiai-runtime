# Runtime 原生消息（message-send 2.0.0）

这是本人好汉的宿主能力，不是 MCP，也不是给脚本使用的业务套接字。邮箱支持 Runtime 内置加密 SMTP，也支持本机适配器。微信仍需特定桌面客户端适配器，单独登录或上传技能不能投递。不要复制个人登录凭据到服务器，不使用模拟按键或猜测联系人。

## 开启条件

1. API 在原 `agent-message-send-v1.sql` 基础上先执行一次 `agent-message-runtime-v2.sql`，再切换代码。平台只管理授权、暂存、领取与回执，不配置消息渠道密码。保持 `jia.agent.native-message.enabled=false`，直到以下步骤完成。关闭前先停止新提交并排空待发记录。
2. 仅把 `conf/skills/message-send/SKILL.md` 打到技能包根目录，按 INSTRUCTION、domainApi 发布，给本人好汉安装并启用。授权由可信核验流程为该安装 ID、包 SHA、渠道、收件别名和真实账号建立，分别指定密议/定时用途、有效期与限流。升级包后重新核验。表单填写不自动授予权限。
3. 使用内置 SMTP 时按下文配置；使用桌面客户端时，在运行本人好汉 Runtime 的机器上配置同用户的本地适配器，使用已经登录的指定账号。微信要求对方已添加发送账号为好友。不能用展示名模糊匹配。若 Runtime 在远端服务器，它无法直接使用另一台电脑登录的微信或邮箱。
4. 既有 `skillExecutionConfigFile`（或 `CYF_NATIVE_SKILL_CONFIG_DIR` 下相应主体文件），同一系统用户、权限 0600。将 `nativeMessage` 合并进顶层，保留原 `installations` 和其他配置。示例中的身份、安装号和摘要均需替换；不启用的渠道删除对应键：

```json
{
  "schemaVersion": 1,
  "scope": {"tenantId":"tenant", "clientId":"client", "ownerJiacn":"owner", "agentId":"agent"},
  "installations": {},
  "nativeMessage": {
    "installationId":"skill-installation-id",
    "packageSha256":"<64位小写十六进制>",
    "socket":"/run/user/1000/cyf-message/adapter.sock",
    "channels":{"EMAIL":"sender@example.org", "WECHAT":"zi_xxx_yue"}
  }
}
```

5. 通过隔离环境联调并获授权后再启用 API。密议选中该技能时仅向模型开放对应的 `native_email_send` / `native_wechat_send`，参数为 `recipient`（已核验别名）、`title`、`content`。没有脚本后门。通用定时任务仅派单；只有事项显式声明 `resultSkill: "message-send"` 且用户确认，才由本人 Runtime 心跳领取已提交的原始文本成果。承办方不代发。无发送声明的事项按原流程验收。

## 邮箱：Runtime 内置 SMTP

仅开邮件时，保留上例中的安装号和包摘要，删除 `socket`，将 `channels` 改成 `{"EMAIL":"sender@example.org"}`，在 `nativeMessage` 下添加同级 `"smtpFile":"/absolute/private/outbound.json"`。同时开微信时保留 socket 和 WECHAT。指定 smtpFile 后，邮件绝不回退到桌面、Postfix 或其他账号。

`outbound.json` 位于宿主私有目录（0700），不得置于技能目录、工作目录或模型可见挂载。文件须由 Runtime 服务用户所有、0600、无链接。用本机密钥管理工具写入以下三项，不在聊天、命令行或 Git 提交真实密码：

```json
{"host":"smtp.qiye.aliyun.com","sender":"sender@example.org","password":"<客户端专用密码>"}
```

`sender` 必须与当前主体的 `channels.EMAIL` 完全相同，同时用作认证用户、信封发件人和 From。仅支持 465 隐式 TLS（最低 TLS 1.2，验证证书和主机名）与 AUTH PLAIN。文件缺失、权限不符或账号不符不发信；提交正文前重验原授权、配置和密钥。只允许一个收件人，正文为 UTF-8 纯文本。只有 DATA 完成后收到 250 才是 ACCEPTED；最终响应丢失为 UNKNOWN，不重发。SMTP 服务受理不等于收件箱已收到。不要将这些参数写入后端。

## 本机适配协议

桌面渠道只连绝对路径 Unix socket（目录 0700、socket 0600、均同 UID，无符号链接）。HTTP POST JSON；成功响应 HTTP 200，JSON 不超过 4096 字节。一次投递两步共最多 20 秒，且不得越过 `expiresAt`（Unix 毫秒）。

* `/v1/resolve`：请求 `{operation, channel, sender, account, expiresAt, requireFriend}`，不带正文。适配器核验当前登录账号、唯一收件人及好友关系，返回 `{operation, channel, sender, account, loggedIn:true, unique:true, friend:true, session}`。仅微信要求 `friend:true`。`session` 是短期一次性本地引用，不是登录凭据。
* `/v1/send`：在相同请求上增加 `{session, title, content}`。适配器须在投递前再次核验全部绑定、时限和当前会话，按 `operation` 持久防重，只提交一次纯文本。明确受理或拒绝才返回 `{operation, session, status:"ACCEPTED"}` 或 `REJECTED`。不确定时不要伪造成功，不要重试。不得记录账号、正文或登录信息。

API 票据只允许领取一次，领取即清空暂存标题和正文。密议最长 60 秒、定时最长 180 秒，授权或事项先到期则提前失效。未领取超时为 EXPIRED；发送中断或回执不匹配为 UNKNOWN，不重投。只有 ACCEPTED 允许消息事项继续自动验收，不表示送达或已读。上线前应在指定客户端单独验证切号、好友删除、发送后断线和回执丢失。
