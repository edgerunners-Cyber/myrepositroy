# 多用户运营工作台

更新时间：2026-12-31

## 目标

在工作流工厂和任务队列之上提供一个人人可登录、按指令执行、任意活跃成员一人
批准关键节点的业务入口。工作台属于应用层，不绑定具体部署方式；后续可以放在
公司内网、VPN 后或云端，只需要提供 PostgreSQL、凭据库和 HTTPS 入口。

## 第一阶段范围

- 复用 `workflow_platform.member`，新增独立 `workbench` schema。
- 登录名与密码、一次性成员邀请、HttpOnly 会话 Cookie、每会话 CSRF Token。
- 任意 active member 可查看工作台、日报、任务和待审批项，并一人批准关键节点。
- 工作流审批支持同意、要求修改和拒绝。退回后会阻断原请求并关联新修订。
- 广告审批支持“审批并投放”“调整后投放”和拒绝。审批时可直接下达监控周期、
  复盘天数和后续操作指令；同意后按精确计划执行一次并启动自动监控。
- 功能中心只展示完整业务场景，共 10 项；底层工具、工作流节点和原子能力
  留在后端，不再逐条铺给使用者。
- 上传中心：TAP 支持 CSV、XLSX、XLSM、JSON；输入被规范化为原 TAP 规则桥要求
  的 pids，继续走现有 `tap.plan`、标准请求、审批和 Worker。
- 上架第一版支持 ZIP 包安全校验；真正创建图片上传和草稿请求的规则链仍需第二阶段
  接入，当前会明确返回 `LISTING_PACKAGE_INTAKE_NOT_ENABLED`，不伪装成功。
- 日报页面直接下载 Word 和 PDF；原始 Markdown/JSON 不作为成员的主要入口。
- 广告只展示三个业务入口：新广告投放、在投广告调整、广告止损。每个入口内部
  组合精确计划、库存/现金门禁、审批、执行、官方回读和自动监控。
- `owner` 专属维护页读取 Git 版本、迁移、控制面健康、采集、维护、Parquet 和备份
  状态，不提供任意命令执行。

## 身份与安全

- 本机测试模式：`npm run workbench:start` 自动使用第一个 active owner，不显示登录、
  密码、退出和邀请操作；仍强制 loopback 绑定和同源 Origin，禁止配置公开 Origin。
- 安全模式：`npm run workbench:start:secure` 启用下述登录、会话和 CSRF 流程。
- 密码使用 Node 内建 `scrypt`，数据库中只存哈希、盐和参数。
- 会话 Token、CSRF Token 和邀请 Token 在数据库中只存 SHA-256。
- 会话 Cookie：`HttpOnly`、`SameSite=Strict`，HTTPS 入口下增加 `Secure`。
- CSRF Token 通过同站 Cookie 恢复页面刷新，但写请求还必须携带
  `X-CSRF-Token`。
- 所有写请求检查 Host、Origin 和当前会话 CSRF。
- 登录连续失败 5 次锁定 15 分钟；最后一名 active owner 不能停用。
- 审计事件只追加，不存密码、Token 或原始敏感载荷。
- 工作流 DTO 不返回 `payload`、`plan`、`result`；店铺 DTO 不返回 cipher、Token
  密文名称或授权 scope。

## 页面与接口

页面：

- `/`：登录、个人总览、待审批摘要、最新日报。
- `/invite?token=...`：一次性成员邀请，成员自行设置密码。
- 上传中心：选择工具、上传表格、查看批次与逐行结果。
- 审批页：关键节点和异常，任意活跃成员一人批准。
- 任务页：队列状态和错误码，不展示原始载荷。
- 日报页：Word/PDF 下载。
- 维护页：仅 `owner` 可见，只读状态。

主要 API：

```text
POST /api/session/login
GET  /api/session
POST /api/session/logout
GET  /api/overview
GET  /api/approvals
POST /api/approvals/:requestId/approve
POST /api/approvals/:requestId/request-changes
POST /api/approvals/:requestId/reject
GET  /api/tasks
GET  /api/features
GET  /api/ads/overview
GET  /api/ads/plans
POST /api/ads/plans
POST /api/ads/plans/:planId/approve
POST /api/ads/plans/:planId/revise
POST /api/ads/plans/:planId/reject
POST /api/uploads
GET  /api/uploads/:batchId
GET  /api/tools
GET  /api/reports
GET  /api/reports/files/:fileName
GET  /api/admin/maintenance
GET  /api/admin/members
POST /api/admin/invites
POST /api/invites/:token/accept
```

## 运行

本机免登录测试：

```powershell
npm run workbench:start
```

浏览器打开 `http://127.0.0.1:3211`，直接以当前 active owner 身份进入。此模式只允许
本机回环地址，不显示登录、密码和邀请操作，适合界面与上传功能测试。

正式启用登录密码前，首次在本机激活管理员：

```powershell
npm run workbench:bootstrap-owner
```

脚本使用隐藏输入读取密码，不再把密码放进命令行参数。

安全模式启动：

```powershell
npm run workbench:start:secure
```

默认只绑定 `127.0.0.1:3211`。这是应用层默认安全边界，不等于最终部署方案。

## 后续新增功能

工具入口由 [`workbench/tool-catalog.mjs`](../workbench/tool-catalog.mjs) 驱动，
`GET /api/tools` 返回工具名称、类别、状态、可接受文件和后端适配器。当前页面会按
目录动态生成工具选择、文件限制、参数字段和说明，不需要为每个工具重复写导航或
表单代码。

新增一个工具时：

1. 在 `tool-catalog.mjs` 登记工具编码、文件类型、字段和状态。
2. 在 `workbench/upload-service.mjs` 注册该工具对应的适配器，负责验证、预演和
   创建现有标准请求。
3. 如果工具有独立结果页，再增加白名单 DTO；不要把原始 payload、plan 或 result
   直接返回浏览器。

审批页不需要为每个工具单独开发。新工具只要创建
`workflow_platform.request`，关键节点和异常就会出现同一个待审批队列中。

广告计划走 `ad_workflow.plan`，工作台把 draft 计划统一投影到同一审批页。“审批并
投放”会绑定当前计划哈希、生成精确审批记录、单次执行并官方回读；回读 `verified`
后立即启动当日监控。审批人调整预算、ROAS、现金上限或计划天数时，系统先生成
新精确计划，再审批并投放新计划，原计划和原审批意见保留。

`TikTokAdsPlanAutomation15m` 每 15 分钟检查一次已批准并启用监控的计划，按新加坡
时间执行只读 `monitor-cycle`，保存官方快照与日报，再调用 AI 广告分析 Agent。
AI 输出 `observe / hold / increase_budget / decrease_budget / set_target_roas /
stop_campaign / refresh_creative / check_tracking`，受控动作只生成新的 draft 计划
供人审批。执行结果未知不重试，监控失败不使用广告写操作补偿。

部署方案确定后可通过环境变量接入：

```text
WORKBENCH_HOST
WORKBENCH_PORT
WORKBENCH_PUBLIC_ORIGIN
WORKBENCH_ALLOWED_HOSTS
WORKBENCH_TRUST_PROXY
WORKBENCH_COOKIE_SECURE
```

如果绑定非回环地址，但未配置公开 Origin 或允许 Host，服务会拒绝启动。不要直接
把 HTTP 端口暴露到公网；正式入口应使用 HTTPS 反向代理或受控内网/VPN。

## 上传规则

TAP 表格：

- 必需列：`Shop Code` / `shop_code`、`Product ID` / `product_id`。
- 可选列：`Record ID` / `record_id`、`Campaign ID` / `campaign_id`。
- 佣金率使用基点整数，`100 = 1%`，范围 `100-10000`。
- 默认直接解析并创建标准请求；最终需要审批的异常继续进入全局审批页。
- 原文件分块加密保存，数据库保存文件哈希、上传者、批次和行级结果。
- 相同文件可重复上传，但每次都会重新经过规则校验和幂等键判断。

上架规则包：

- 第一阶段只接受 ZIP 并做路径穿越、条目数、解压大小和唯一工作表校验。
- 第二阶段接入现有 `listing.plan`、图片上传、resume 和草稿请求链后，才把状态
  改成已排队；在此之前不产生假成功。

## 升级与维护边界

当前维护页只读展示：

- Git HEAD、分支和最近提交。
- 数据库迁移数量和最近迁移。
- `ControlPlaneHealth` 快照。
- 最近采集、维护、Parquet 发布和备份健康。

当前没有把浏览器按钮接成任意 shell。正式升级必须由唯一控制机执行固定流水线：

```text
读取已批准版本
→ git fetch 并校验允许的提交
→ 安装/构建
→ 备份
→ 数据库迁移
→ 重启 Worker/门户
→ 健康检查
→ 失败自动回滚
```

上述升级执行器应在部署形态确定后绑定到唯一控制机或云端发布任务；其他电脑只
能提交维护指令、查看状态和参与一人审批。

## 验证

```powershell
npm run workbench:start
npm run verify:release
node --test tests/workbench-auth.test.mjs tests/workbench-read.test.mjs tests/workbench-upload.test.mjs tests/workbench-http.test.mjs
```
