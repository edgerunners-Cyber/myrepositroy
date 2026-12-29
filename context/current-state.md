# 当前状态

更新时间：2026-12-29T04:05:00Z

## 阶段与门禁

- 只推进 SG 单店验证；采集只读，广告控制只经受控 CLI 官方工具。
- 官方字段、时区、币种和日期为准；原始响应不可变，派生层另建。
- 未获明确确认，不创建、上传、启用、修改预算、暂停或停止广告。
- 真实采购成本、人工、仓储、到账、现金净消耗和利润保持 `NULL`。
- S6/S7 未批准；绑定通过不等于开投批准。日预算、天数和累计现金门禁
  按计划显式审批，`USD 50` 仅历史测试。

## 运行态

- 双 Worker 每分钟运行：`TikTokControlPlaneWorker1m` 跑快速控制面，
  `TikTokSchedulingRuntime1m` 跑租约调度；最近控制面运行成功。
- `TikTokSystemAutoPublish15m` 仅在全量验证、无重叠、无 `outcome_unknown`、
  外部写入 0 且推送完成后恢复 `Ready`。旧 `TikTokWmsMaintain15m` 保持
  `Disabled`，WMS 只有统一运行时一个所有者。
- 本地审批 API 由 `TikTokControlPlaneOperatorApi` 启动，仅监听
  `127.0.0.1:3210`；2026-12-29 已恢复为 `Running`，根页返回 200、`no-store`
  且带 CSP。审批页不是外部写授权。
- 统一调度目录 `2026-12-29.1`：20 项中目录为 10 个 enabled、2 个 blocked、
  8 个 planned。运行态为 9 个 `scheduled`、3 个 `blocked`、8 个 `planned`、
  0 个运行/退避/`outcome_unknown`，外部写入 0。3 个真实阻塞为客服 2 项和
  Ads 报表重试耗尽；派生项不再误计为 blocked。
- 当前 `tiktok-ads-sg.ads.report.read` 为 `RETRY_EXHAUSTED`。2026-12-29
  01:47–01:57Z 三次失败根因是旧 Codex WindowsApps 路径 `ENOENT`；客户端已改
  为运行时解析，但 Codex 迁移后的 `config.toml` 缺少 `tiktok_ads` transport，
  独立探测返回 `invalid transport in mcp_servers.tiktok_ads`。
- 上述连接器声明丢失属于用户禁止修改的 Codex 配置边界。不得改 config、hook
  或迁移服务；恢复连接器后先真实只读采集，再审计重排报表任务。
- 运维当前 15 条流 `fresh`、3 条 `late`、2 条 `never`、0 `failed`；5 个开放
  工单为 1 个报表运行失败 P1、3 个 Ads 报表过期 P2、1 个客服 scope 决定。

## 数据与发布

- Parquet 经 staging、严格校验、不可变目录、注册和原子 `latest.json` 切换；
  失败不得推进权威指针。保留仅删除已注册、过期、非当前且满足最小版本数的
  目录。
- 最近权威发布 `current-20261228T094534320Z`：12 表、150,642 行、
  60,499,021 字节，`fresh`。A1 Parquet 明确排除财务域。
- 维护按固定顺序取得两个 PostgreSQL advisory lock；锁竞争记录后跳过，解锁
  异常销毁连接。完整快照才对账删除；partial、身份不完整或空快照 fail-closed。
- 数据库连接正常，开放质量异常 0；本次复核订单 24,555、商品 1,726、SKU
  4,632，均有版本历史。

## SG 单店 Ads

- 授权账户：`7528350747533623314`，`Beauty with you-新加坡-自营`，
  `STATUS_ENABLE`、`Asia/Singapore`、`USD`；绑定商店
  `8647084055408379024`，`is_gmv_max_available=true`。旧 Ads 账户只留历史。
- Identity item-time 游标只恢复已处理至少一个 item 页的 checkpoint；空页且
  `has_more=true` 的契约异常与 `identity_unavailable` 分别保留证据。
- 受控工作流已实现 Campaign 创建、停投、恢复、永久删除、预算/ROAS 调整，
  以及 Creative Boost
  和 Max Delivery Session 生命周期，并支持 Campaign 恢复与已停投 Campaign
  永久删除。真实写入必须满足精确计划、独立审批、计划 SHA-256、本次现金门禁、
  单次发送台账和官方回读；当前真实写入 0。
- Creative Boost 创建按 `budget * planned_days` 计算现金敞口。迁移 `051`
  已修正 PostgreSQL `planned_days` 约束；真实事务冒烟验证创建、更新、删除，
  回滚后残留 0 行。
- 迁移 `052`/`053` 登记完整受控生命周期和控制更新物化。批准预算/ROAS 控制
  请求只生成本地 update 草稿，不自动发送；Campaign 恢复、删除、Max Delivery
  与控制草稿均纳入同一事务回滚烟测。
- `monitor-cycle` 只调用 `gmv_max_report_get`，要求精确 Campaign 绑定，保存
  响应哈希并刷新日报，外部写为 `false`。官方成本、净成本和收入不等于已核验
  现金消耗。
- Campaign info/entity 监控适配状态、预算、Target ROI 和自动预算标志；Direct
  BC 账户现金工具保持作用域不可用缺口，不伪造 Campaign 现金。
- Direct BC 的余额/交易接口返回 `40002 Invalid Business Center type.`；现金
  仍需账单导出或财务对账。

## 仓库域（多服务商 WMS）

- Boostware 已注册启用，凭据仅在隐藏 DPAPI vault；只读适配器、列表/详情同步、
  Webhook、映射、对账、运维投影和新鲜度均已接入，新鲜度不依赖 Webhook。
- 原始响应进 `wms_raw.object`，业务层版本化并保留 `_current_v1`。TikTok 与 WMS
  库存分开；缺失写 `NULL`；PII、地址、面单、签名 URL 不进入普通表或日志。
- 仓库写入、面单下载、批量批准禁用。跨来源只认
  `wms.external_record_link.status='approved'`；库存权威已覆盖 1/1 仓库。
- WMS 工单纳入开放 error/fatal 来源问题，并按 `last_seen_run_id` 自动解决
  恢复项。`missing_order_id` 已恢复，WMS 验收通过；人工批准映射按
  append-only review 核验。

## 平台边界

- 数据中台只读采集、质量、新鲜度和异常信号；业务中台只路由信号、卡片和审批。
- 工具工厂负责精确计划、单次发送、执行台账、官方回读和结果投递；外部写仍
  只走人工审批、单次发送和回读。
- 智能编排、Agent、协作和可观测层外部写入均为 0；到期审批只取消，不自动
  批准、派单或重试。
- 统一运行时采用原子 claim、租约、心跳、有限退避、依赖/重叠门禁和人工重排
  审计。`outcome_unknown` 禁自动重试。

## 当前缺口

- Codex 迁移后 `tiktok_ads` MCP transport 声明缺失，阻塞 Ads 报表真实采集；
  修复需要恢复官方连接器，仓库内不得改 Codex 配置。
- 客服会话与消息仍缺 `TIKTOK_API_105005` scope，必须补权限并重新授权，不能
  绕过或伪造新鲜度。
- 未开放任意工具透传、`tool_execute`、无审批自动停投，以及尚未按实时 schema
  核验的额外 Campaign 配置字段。真实广告发送前仍须恢复官方 MCP 连接器并
  重读 schema；本地实现不构成发送授权。
- 真实成本、人工、仓储、到账和完整客服系统仍不属于当前闭环。

## 上下文恢复

- 聊天压缩检查点必须绑定实际 `SessionCwd`，使用
  `D:\codex\agents\context-bridge\update-checkpoint.js --cwd ... --file ...`；
  不得绑定项目根目录。
- 新会话或压缩后先读取 hook 注入的恢复检查点，再手动完整读取项目
  `AGENTS.md`、`TIMEOFF.md`、`README.md`，并用 Git、任务和运行证据核对。
- `context/recovery/current.json` 与 `npm run context:recover` 是仓库状态
  辅助工具，不替代 SessionCwd 聊天恢复。检查点限制 12 KiB，校验 schema、
  隐私、严格时间、稳定 JSON 哈希、Git 历史关系和原子写入。

## 最近验证

- 上下文检查点 20 项通过：隐私、严格日期、篡改、超限、重命名、Git、审计和打包。
- Ads 58 项通过；迁移 `051`–`053` 和 PostgreSQL 冒烟通过：11 计划、9 审批、
  9 模拟执行、2 控制请求/复核，外部副作用无、回滚残留 0。
- 2026-12-29 最终回归：445 项中 444 通过、1 个需 PostgreSQL 集成环境跳过、
  0 失败；控制面、调度、WMS 与来源平台定向测试通过。
