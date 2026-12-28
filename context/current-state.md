# 当前状态

更新时间：2026-12-28T10:22:12Z

## 阶段与门禁

- 只推进 SG 单店验证；采集只读，广告控制只经受控 CLI 官方工具；Marketing API 留空。
- 官方字段、时区、币种和日期为准；原始响应不可变，派生层另建。
- 未获明确确认，不创建、上传、启用、修改预算、暂停或停止广告。
- 真实成本、人工、仓储、到账、现金净消耗和正式利润保持 `NULL`。
- S6/S7 未批准；绑定通过不等于开投批准。`DEC-0009` 规定每计划显式设置并审批
  日预算、天数和累计现金门禁；`USD 50` 仅历史测试。

## 调度

维护每 15 分钟；订单、Tracking、售后每小时；商品、SKU、库存、包裹每日。
Ads 只读增量：reports 30 分钟，metadata/entities 每日，identity 每周。
失败工具恢复探针每 30 分钟，不替代新数据采集。
`TikTokParquetExportDaily` 每日 `02:05 +08:00` 生成并验证权威 Parquet 发布。

## 控制面与自动更新

- Worker 每 1 分钟；审批 API 仅监听 `127.0.0.1:3210`；自动发布每 15 分钟。
  未提交或未通过验证的工作区必须先保持 `TikTokSystemAutoPublish15m` 为
  `Disabled`，验证并推送后才可恢复。
- 路由、隔离、自动发布和新鲜度细节见
  `context/handoffs/2026-12-28-control-plane-automation.md`。
- Worker 将每次运行写入持久化运行日志，只保存受限阶段耗时、状态和安全错误码；
  持久化错误使用安全码与 16 位 SHA-256 指纹，不保存原始异常或凭据。
- 业务 worker 在每轮信号路由后自动处理到期审批：只取消审批并阻断业务卡，
  不批准、不派单、不重试。业务审计 metadata 只允许 4 KiB 内安全 JSON，
  拒绝凭据字段、URL、`@` 和常见签名/Token/Bearer 文本。
- 智能编排层已接入控制面：发布不可变版本化策略，扫描知识有效期与证据并
  生成复核提案，不修改知识文件；健康快照升级为 `control-plane-health.v3`。

## 数据发布与完整性

- Parquet 发布必须经过 staging、严格验证、不可变目录、注册和原子
  `latest.json` 切换。验证失败、注册失败或指针发布失败不得把权威指针推进到
  未完成版本。注册后指针写入失败时先补偿登记状态再删除本次目录；补偿失败则
  保留可审计的失败关闭状态。
- 生命周期状态、目录发现和保留流程会重新读取实际 `.parquet` 文件并核对大小与
  SHA-256，不能只信任 `manifest.json` 和 `verification.json` 元数据。当前
  60,499,021 字节权威版本的完整检查约 0.4 秒。
- Parquet 导出与清理共用 owner 目录锁；恢复标记同样有 owner 校验，只在进程已
  退出或异常内容超过 15 分钟时回收，写入中途崩溃不会永久阻塞后续维护。状态、
  验证、清理与导出 CLI 的失败结果只输出受限错误码和 16 位 SHA-256 指纹。
- 当前权威发布 `current-20261228T094534320Z`：12 张表、150,642 行、
  60,499,021 字节，生命周期 `fresh`，无告警。财务域表不在 A1 发布范围。
- 保留策略默认 30 天且至少保留 7 个验证版本，只删除已注册、过期、非当前且
  满足最小版本数的目录；未注册旧目录保留并计入告警。最新 dry-run 计划删除 0。
  若目录已删除但登记退役更新失败，后续对账会只把目录确已不存在的非权威登记
  补记为退役；当前权威目录缺失会保持失败关闭。
- A1 维护使用两个按固定顺序获取的 PostgreSQL advisory lock；锁竞争记录跳过
  原因，不扫描。解锁失败会销毁连接，避免把未解锁连接放回连接池。
- 完整快照对账只为权威完整目录产生消失/重现证据；partial、身份不完整或空快照
  整体 fail-closed，不证明删除。客服消息只允许元数据白名单，禁止正文和未知字段。

## 当前 SG 单店 Ads 目标

- SG 授权 Ads：`7528350747533623314`（第 7 个），`Beauty with you-新加坡-自营`，
  `STATUS_ENABLE`，`Asia/Singapore`，`USD`，BC `7296330014092607489`。
- SG Shop：`8647084055408379024`，`Beauty with you`，`CNSGCBCPLLCV`，地区 `SG`；
  GMV Max `ACTIVE`、`is_gmv_max_available=true`，授权 Advertiser 精确匹配。
- metadata run `31fb2d71-e059-411b-82d7-0df4d6be1c9a`：3 作用域成功，3 调用，0 失败。
- `reports/SG-ads-shop-binding-v1.json`：`binding_status=passed`、
  `s7_blocked=false`、`block_reasons=[]`。
- 活跃采集、绑定器、运维台投影锁定 `7528350747533623314`；旧账户仅历史证据。
- Identity item-time 游标仅恢复已处理至少一个 item 页的 checkpoint；`pages_processed=0`
  的历史空页时间戳被忽略，空页且 `has_more=true` 直接标记官方契约异常。
- TikTok 官方身份素材源限制与采集器故障已分离。仅 `identity_unavailable` 和
  `empty_page_without_item_time_cursor` 归为源限制；其他失败仍使 run 变为
  `partial` 并返回非零退出码。源限制保留错误、游标与范围清单，后续继续复测。

## 仓库域（多服务商 WMS）

- `025/026/027/028/034` 已应用；Boostware 已注册启用，凭据仅在隐藏 DPAPI vault。
  只读适配器、列表/详情同步、Webhook、映射、对账、运维投影已实现；新鲜度不依赖
  Webhook。原始响应进 `wms_raw.object`，业务层保留版本与 `_current_v1`。
- TikTok 与 WMS 库存分开；缺失写 `NULL`；PII、地址、面单、签名 URL 不进普通表、
  日志或审批台；仓库写入、面单下载、批量批准禁用。
- approved 映射与库存权威均为 0；跨来源只认 `wms.external_record_link.status='approved'`。
  未匹配 6,353 保持 `unmapped_*`，出库历史版本差不表示缺单。真实只读基线：详情待办 0，
  根集合差异 0，5 类对账成功；未确认关系不得冒充库存匹配。

## 已验证能力

- GMV Max 控制工具覆盖 Campaign 创建、`DISABLE` 停投、预算/ROAS 调整，以及
  Creative Boost 创建、调预算、删除。真实写入必须经过精确计划、独立审批、计划
  SHA-256、本次现金门禁、单次发送台账和官方回读；当前真实写入 0。
- 每个计划单独输入 `daily_budget_minor`、`planned_days`、`cash_cap_minor`，审批输入
  `approved_cap_minor`。没有全局固定 USD 50 或其他默认金额。
- `monitor-cycle` 只调用 `gmv_max_report_get`；要求已验证执行和精确 Campaign 绑定，
  保存响应哈希并刷新日报。重复响应幂等，响应变化才新增快照，外部写入均为 `false`。
- 报表 `cost/net_cost/gross_revenue`、订单和 ROI 保持官方口径，不冒充现金消耗。
  现金证据需原文件 SHA-256、账户、币种、日期、核验人和时间；缺失或冲突时保持对账。
- 内部现金门禁触达时只建待审批 `DISABLE` 草稿，不自动停投。
- 当前 SG Advertiser 为 Direct BC；`advertiser_transaction_get`、
  `advertiser_balance_get` 返回 `code: 40002`、`Invalid Business Center type.`。
  真实现金仍需账单导出或财务对账。
- 运维台只读投影计划、执行、未知状态、日报、周报、对账、审批和停投草稿。审批页
  不构成写授权；写入仍只走受控 CLI 链。

## 当前缺口

- 客服会话与消息两条 A1 流仍为 `never`。最近一次只读采集因官方
  `TIKTOK_API_105005` 失败：应用或 Token 缺少 endpoint 所需 scope。
  必须在 Partner Center 启用对应 scope、核对 `granted_scopes` 后重新授权换 Token；
  本地代码不能绕过。其余 18 条流为 `fresh`，完整性和变更扫描无异常。
- 未开放 Campaign `ENABLE`、`DELETE`、Max Delivery，以及名称、排期、商品、视频等字段更新。
- 禁止任意工具透传或 `tool_execute` 直接调用。
- 当前未实现内部阈值触达后的无审批自动停投。

## 知识库与上下文

- `knowledge/` 已建立：13 条官方原子知识、1 条本地能力矩阵、1 份 SG 单店
  Product GMV Max 受控 Playbook。
- 问题处理固定顺序：`knowledge/index.md` → `rg` 原子条目 → 官方 MCP
  schema/官方文档 → 外部资料 → 验证后回写。
- 官方资料冲突已保留：Product Creative Boost 的 API 与 LIVE 帮助页范围不同、
  Product `AUTO_SELECTION` 下 `identity_list` 必填性描述不同、Ads Manager
  日预算规则不能外推到 GMV Max。
- `DEC-0009` 记录按计划配置金额与知识库优先；`DEC-0007` 的 USD 50 只保留历史。

## 最近验证

- `2026-12-28` 平台分层验收：全量测试 345 项，344 通过、0 失败、1 项环境
  跳过；真实 PostgreSQL 临时库集成 11/11 通过（63 个迁移），控制面冒烟通过，
  `control-plane:verify` 检查 4 个域、活动策略 1、开放知识提案 9。
  `context:audit` 0 错误 0 告警；Parquet 12 表、150,642 行、60,499,021 字节，
  生命周期 `fresh`。真实外部写入仍为 0。
- `2026-12-28` 身份素材分页验收：权威 run
  `4ff71f7b-851b-4d64-816f-f1ef3e2324aa` 为 `succeeded`，144 个
  `VIDEO`/`CAROUSEL` 范围 138 成功；6 个为官方 `40002` 身份不可用 2 个、
  空页 `has_more=true` 契约异常 4 个；`collector_failures=0`、`calls=7`。
  `test:ads` 25/25、`test:ops` 18/18、
  `test:ads-workflow` 47/47、`test:control-plane` 54/54、`test:context` 9/9 通过；
  `context:audit` 0 错，作用域一致性 `mismatches=[]`。证据
  `EV-SG-AD-IDENTITY-SOURCE-LIMITATIONS-001`。
- `2026-12-28` 收尾验收：A1 为 18 `fresh`、2 `never`、0 `stale`、
  0 `failed`；3 张 P1 工单分别为一次客服采集失败和两条客服流 `never`，均指向
  `105005` 权限阻塞。控制面 worker 最近运行成功，Worker `failed24h=0`、`stuck=0`。
- 回归结果：完整 `npm test` 326 通过、1 环境集成项跳过；控制面 56/56、
  客服 14/14、运维与全快照 43/43、Parquet 生命周期 21/21；Parquet 权威校验
  通过。迁移 `041/045/046/048/049/050` 均已在实库确认。
- 最终验收继续遵守真实广告写入、预算调整和投放均为 0；没有创建、启用、暂停、
  上传或花费广告。

