# Magpie 团队管理 (`magpie-key-portal`)

[English](README.md) | 简体中文

面向共享 [Magpie](https://usemagpie.ai) 网关团队的一体化页面插件：集 **成员自助发 Key（SMTP 465/587 邮箱验证码 & 飞书/Lark OAuth PKCE）**、**内置模型/额度/健康总览**、**模型降级邮件告警订阅** 与 **定时自动指纹巡检** 于一体，**零外部 npm 依赖**（原生兼容 Bun 与 Node.js ≥ 22.5）。

## 核心特性

- **双端口物理隔离**
  - **管理后台（默认 `127.0.0.1:3496`，侧边栏显示为「团队管理」）**：通过 `magpie.page.service` 挂载在 Magpie Web 侧边栏内，复用 Magpie 自身管理员鉴权并强制校验注入沙箱的 `X-Portal-Admin-Token`，仅监听本机回环。
  - **统一员工公网端（默认 `127.0.0.1:3497`，前缀 `/_register`）**：供 Caddy / Nginx 反代到公网，代码层面完全不挂载任何管理接口。
- **内置模型/额度/健康总览 + 模型降级邮件订阅 + 定时指纹巡检**
  - 员工通过飞书或邮箱登录门户后，免粘贴 Key 即可按自己权限一站查看**可用模型与客户端限制**、**订阅池实时额度**、**模型指纹检测（Fingerprint）完整历史明细**与**鹈鹕动画历史存档（Pelican Lab）**。
  - **模型降级自动告警**：实时监控活跃账号的指纹判定（`suspect` 降级与 `match` 恢复）及鹈鹕巡检失败，带首次基线静默与冷却防抖；支持**管理员全量告警（含活跃账号明细）**与**成员门户自助订阅（严格按 Key 权限与 `!@accountGroup` 账号组排除过滤，不暴露上游账号）**。
  - **定时自动跑指纹**：后台可勾选目标模型与巡检周期（支持按活跃账号展开），自动通过 loopback 调用本机 `@magpie-community/page-fingerprint`（`127.0.0.1:3488`）执行检测并在完成后触发降级告警。
- **双通道统一身份 + 外部邮箱审批 + 1 人多 Key**
  - **企业邮箱验证码**：原生零依赖 SMTP 客户端，支持 **SMTPS (465)** 与 **STARTTLS (587)**、`AUTH PLAIN` / `AUTH LOGIN`、内置测试发信、精确域名白名单、禁止 `+` 子地址别名、分邮箱与分 IP 限流。
  - **外部邮箱自动转审批**：可配置「内部域名 / 飞书免审直通 + 外部邮箱验证后自动进人工审批」，管理员审批时可为外部人员指定单独的模板分组（如外部访客组）与个人 Key 上限。
  - **飞书 / Lark OAuth**：OAuth + PKCE `S256`（换 Token 走 v2 接口，因为 v3 会对正确的 PKCE 返回 20049；登录失败写入审计日志）、`state` Cookie 绑定、企业邮箱 (`enterprise_email` / `email`) 与租户 ID (`tenant_key`) 校验、通讯录离职/冻结巡检自动停用该成员名下**全部** Key。
  - **1 人多 Key 配额管理**：支持全局默认每人最多 Key 数 + 后台按个人调高配额；员工可在门户按用途标签自助创建多把 Key（如 `alice-work`、`alice-ci`）并逐把重置；管理员可将多把存量 Key 归集到同一成员名下。
- **与 Magpie 原生 Key Groups 深度集成**
  - 仅调用 Magpie 官方本机 Management API (`/v1/magpie/admin/gateway-keys/*`)，不直接改写 `caller-keys.json`。
  - 支持在 Web 管理页 **一键参考现有网关 Key 克隆权限**，可视化配置模型、账号组排除（如 `!@group-id`）、额度查询 (`quotas`)、预算上限、并发/会话上限，并以停用锚点 Key (`[portal-template] <分组名>`) 持久化同步全组权限。
  - **安全兜底（Fail-Closed）**：若默认分组未配置或被清空，自助领取自动拒绝，绝不会发出无限制的 Key。
  - **密钥零明文留存**：数据库仅存 `key_id` 与掩码，完整 `sk-magpie-key-...` 仅在首次领取或重置时返回一次；管理员停用后员工无法通过自助重置绕过。

## 可选配套插件说明

门户认证、SMTP 发信、SQLite 存储、告警状态机与定时调度均由本插件零依赖自实现；模型健康检测数据按需对接以下本机社区插件：

| 配套插件 | 作用 | 未安装时表现 |
|---|---|---|
| `@magpie-community/page-fingerprint` | 执行模型指纹采样（本机 `127.0.0.1:3488`，产出 `fingerprint/jobs/*.json`） | 无指纹数据与定时指纹触发；其余所有功能正常运行 |
| Pelican Lab (`pelican-bench`) | 定时动画基准测试（产出 `pelican-bench/monitor.json`） | 不显示鹈鹕记录与告警；其余所有功能正常运行 |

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

### 4. 在 Magpie Web 侧边栏完成可视化配置

打开 Magpie Web → 侧边栏 **团队管理 (Team Manager)**：
1. **总览与连接**：填入上述 `admin=local` 管理 Key 并点击「测试连接」，填写门户公网地址与网关地址。
2. **模板分组与权限**：选择一把现有网关 Key 一键载入权限，创建/编辑模板分组并设为「默认注册分组」。
3. **邮箱 SMTP 与飞书**：配置允许的企业邮箱域名，按需开启 SMTP (465/587) 或飞书 OAuth，并点击内置测试按钮验证。
4. **健康监控与告警**（可选）：配置管理员告警邮箱、开启成员自助订阅与定时自动指纹巡检。

### 可选：独立命令行运行

```bash
PORTAL_ADMIN_PORT=3496 \
PORTAL_PUBLIC_PORT=3497 \
PORTAL_PREFIX=/_register \
MAGPIE_GATEWAY_URL=http://127.0.0.1:3425 \
node server/cli.mjs
```

## 测试

支持 Node.js (≥ 22.5) 与 Bun 零依赖直接运行测试：

```bash
npm test
# 或
bun test
```

## License

MIT
