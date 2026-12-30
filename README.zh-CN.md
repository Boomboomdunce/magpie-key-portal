# Magpie 团队管理 (`magpie-key-portal`)

[English](README.md) | 简体中文

面向共享 [Magpie](https://usemagpie.ai) 网关团队的一体化页面插件：集 **成员自助发 Key（SMTP 465/587 邮箱验证码 & 飞书/Lark OAuth PKCE）**、**内置模型/额度/健康总览**、**模型降级邮件告警订阅** 与 **定时自动指纹巡检** 于一体，**零外部 npm 依赖**（原生兼容 Bun 与 Node.js ≥ 22.5）。

## 核心特性

- **双端口物理隔离**
  - **管理后台（默认 `127.0.0.1:3496`，侧边栏显示为「团队管理」）**：通过 `magpie.page.service` 挂载在 Magpie Web 侧边栏内，强制校验管理页携带的 `X-Portal-Admin-Token`（每次启动重新生成，其他网站的脚本读不到）；从 Magpie Web 打开时还需先登录 Magpie。仅监听本机回环。
  - **统一员工公网端（默认 `127.0.0.1:3497`，前缀 `/_register`）**：供 Caddy / Nginx 反代到公网，代码层面完全不挂载任何管理接口。
- **内置模型/额度/健康总览 + 多账号降级邮件订阅 + 定时指纹与按账号鹈鹕巡检**
  - 员工通过飞书或邮箱登录门户后，免粘贴 Key 即可按自己权限一站查看**可用模型与客户端限制**、**订阅池实时额度**、**模型指纹检测（Fingerprint）完整历史明细**与**按账号鹈鹕动画历史存档（Pelican Lab）**。
  - **多账号池感知降级告警**：实时按每个启用账号独立追踪指纹（`suspect`/`match`）与鹈鹕巡检状态，带首次基线静默与冷却防抖；告警邮件明确区分**部分账号异常 (`1/2`)** 与 **全部账号异常 (`2/2`)**，仅部分恢复时不向成员误报「已恢复正常」；**管理员邮件**展示完整活跃账号明细表，**成员自助订阅邮件**严格按 Key 权限与 `!@accountGroup` 排除过滤，仅以脱敏编号（`Account #1 / #2`）体现影响范围。
  - **供应商/账号启停通知**：在 Magpie 关闭或重新启用某个供应商、账号后，自动邮件通知受影响的订阅成员：哪些模型暂不可用、是否已恢复，或仍可使用、还有几个账号在用。开关稳定约 1 分钟后才发送，连续操作合并为一封；不透露具体账号。成员与管理员均可单独关闭。目标供应商关闭期间，定时巡检自动等待，重新启用后立即补跑。
  - **定时自动跑指纹**：后台可勾选目标模型与巡检周期（支持按活跃账号展开），自动通过 loopback 调用本机 `@magpie-community/page-fingerprint`（`127.0.0.1:3488`）执行检测并在完成后触发降级告警。
  - **内置按账号鹈鹕动画巡检**：无需依赖外部插件，直接通过本机网关 + `X-Magpie-Account` 钉住每个启用账号分别生成 HTML/SVG 动画并按账号存档，支持在管理后台和员工门户按账号筛选历史与回放动画，单号失败即触发按账号告警。
- **双通道统一身份 + 外部邮箱审批 + 1 人多 Key**
  - **企业邮箱验证码**：原生零依赖 SMTP 客户端，支持 **SMTPS (465)** 与 **STARTTLS (587)**、`AUTH PLAIN` / `AUTH LOGIN`、内置测试发信、精确域名白名单、禁止 `+` 子地址别名、分邮箱与分 IP 限流。
  - **外部邮箱自动转审批**：可配置「内部域名 / 飞书免审直通 + 外部邮箱验证后自动进人工审批」，管理员审批时可为外部人员指定单独的模板分组（如外部访客组）与个人 Key 上限。
  - **飞书 / Lark OAuth**：OAuth + PKCE `S256`（换 Token 走 v2 接口，因为 v3 会对正确的 PKCE 返回 20049；登录失败写入审计日志）、`state` Cookie 绑定、企业邮箱 (`enterprise_email` / `email`) 与租户 ID (`tenant_key`，必填) 校验、通讯录离职/冻结巡检自动停用该成员名下**全部** Key。
  - **1 人多 Key 配额管理**：支持全局默认每人最多 Key 数 + 后台按个人调高配额；员工可在门户按用途标签自助创建多把 Key（如 `alice-work`、`alice-ci`）并逐把重置；管理员可将多把存量 Key 归集到同一成员名下。
- **与 Magpie 原生 Key Groups 深度集成**
  - 仅调用 Magpie 官方本机 Management API (`/v1/magpie/admin/gateway-keys/*`)，不直接改写 `caller-keys.json`。
  - 支持在 Web 管理页 **一键参考现有网关 Key 克隆权限**，可视化配置模型、账号组排除（如 `!@group-id`）、额度查询 (`quotas`)、预算上限、并发/会话上限，并以停用锚点 Key (`[portal-template] <分组名>`) 持久化同步全组权限。
  - **安全兜底（Fail-Closed）**：若默认分组未配置或被清空，自助领取自动拒绝，绝不会发出无限制的 Key。
  - **密钥零明文留存**：数据库仅存 `key_id` 与掩码，完整 `sk-magpie-key-...` 仅在首次领取或重置时返回一次；管理员停用后员工无法通过自助重置绕过。

## 可选配套插件说明

门户认证、SMTP 发信、SQLite 存储、多账号告警状态机、定时调度与按账号鹈鹕动画巡检均由本插件零依赖自实现；以下本机社区插件按需对接：

| 配套插件 | 作用 | 未安装时表现 |
|---|---|---|
| `@magpie-community/page-fingerprint` | 执行模型指纹采样（本机 `127.0.0.1:3488`，产出 `fingerprint/jobs/*.json`） | 无指纹数据与定时指纹触发；其余所有功能正常运行 |
| Pelican Lab (`pelican-bench`) | 可选兼容读取其旧版默认路由存档（`pelican-bench/monitor.json`） | 无需安装——内置按账号鹈鹕巡检可完全独立运行 |

## 安装与部署

### 1. 在 Magpie 网关宿主机安装插件

```bash
magpie plugin add github:Boomboomdunce/magpie-key-portal
```

### 2. 创建专用本机管理 Key（最小权限）

推荐创建一把不含任何模型权限、仅允许本机管理 API 的专用 Key：

```bash
magpie gateway-key add key-portal-admin
# 记下输出的 key ID 与 sk-magpie-key-... 密钥
magpie gateway-key models <key-id> none
magpie gateway-key admin <key-id> local
```

### 3. 在 Caddy / Nginx 暴露员工门户（仅反代 `:3497`）

```caddyfile
redir /_register /_register/ 302
handle /_register/* {
	reverse_proxy 127.0.0.1:3497
}
```

按 IP 限流时，访客地址从 `X-Forwarded-For` 的右侧取，第几个由「总览与连接」里的「门户前的反代层数」决定（默认 `1`）。前面还有 CDN 时请设为 `2`，否则同一 CDN 节点后的所有人会共用一份限额。使用 Nginx 时需带上：`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`。

### 4. 在 Magpie Web 侧边栏完成可视化配置

打开 Magpie Web → 侧边栏 **团队管理 (Team Manager)**：
1. **总览与连接**：填入上述 `admin=local` 管理 Key 并点击「测试连接」，填写门户公网地址与网关地址。
2. **模板分组与权限**：选择一把现有网关 Key 一键载入权限，创建/编辑模板分组并设为「默认注册分组」。
3. **邮箱 SMTP 与飞书**：配置允许的企业邮箱域名，按需开启 SMTP (465/587) 或飞书 OAuth，并点击内置测试按钮验证。飞书登录必须填写本企业的 `tenant_key`，否则一律拒绝；不知道的话先用企业账号登录一次，被拒记录在「审计日志」里的目标就是 `tenant_key`。
4. **健康监控与告警**（可选）：配置管理员告警邮箱、开启成员自助订阅与定时自动指纹巡检。

### 可选：独立命令行运行

```bash
PORTAL_ADMIN_PORT=3496 \
PORTAL_PUBLIC_PORT=3497 \
PORTAL_PREFIX=/_register \
MAGPIE_GATEWAY_URL=http://127.0.0.1:3425 \
node server/cli.mjs
```

## 升级到 0.5.1

0.5.1 修复了 0.5.0 及更早版本的安全问题，其中包括：在网关宿主机上打开恶意网页即可接管管理后台。请升级，并更换 Magpie 管理 Key、SMTP 密码和飞书 App Secret。

- 所有成员需要重新登录一次。
- 飞书登录必须配置 `tenant_key`。成员全部来自同一租户的老安装会在启动时自动填好，否则请到「邮箱 SMTP 与飞书」填写。
- 门户前面是 CDN 加自己的反代时，请把「门户前的反代层数」设为 `2`。

## 安全模型

- 管理端口仅监听 `127.0.0.1:3496`，并要求 `X-Portal-Admin-Token`。携带该 token 的管理页只响应页面打开，不响应跨域读取。
- 能在网关宿主机上运行程序的人都能打开管理端口并管理门户，请勿安装在与不可信用户共用的机器上。
- 公网端口（`127.0.0.1:3497`）不挂载任何管理接口；写操作要求同源且带 `X-Portal-Action: 1`。
- 把网关地址或 SMTP 服务器改到别处时，需要重新填写对应密钥。
- 已登录的会话始终按当前的邮箱与租户策略校验，成员被删除后立即失效。停用成员时若有 Key 停用失败，会明确报错并每分钟自动重试。
- 管理 Key、SMTP 密码与飞书 App Secret 保存在 `config.json`（权限 `0600`），接口返回时一律脱敏。

## 测试

支持 Node.js (≥ 22.5) 与 Bun 零依赖直接运行测试：

```bash
npm test
# 或
bun test
```

## License

MIT
