# 当前状态

更新时间：2026-12-28T11:56:00Z

## 阶段与门禁

- 只推进 SG 单店验证；采集只读，广告控制只经受控 CLI 官方工具；Marketing API 留空。
- 官方字段、时区、币种和日期为准；原始响应不可变，派生层另建。
- 未获明确确认，不创建、上传、启用、修改预算、暂停或停止广告。
- 真实成本、人工、仓储、到账、现金净消耗和正式利润保持 `NULL`。
- S6/S7 未批准；绑定通过不等于开投批准。`DEC-0009` 规定每计划显式设置并审批
  日预算、天数和累计现金门禁；`USD 50` 仅历史测试。

## 调度

采集节奏：维护与失败恢复探针 15/30 分钟；订单、Tracking、售后每小时；
商品、SKU、库存、包裹每日；Ads reports 30 分钟，metadata/entities 每日，
identity 每周；Parquet 每日 `02:05 +08:00` 发布。
统一调度运行时已具备原子 claim、租约互斥、心跳续租、60/120 秒退避、三次耗尽
阻塞、`outcome_unknown` 禁自动重试、重叠/依赖门禁和人工重排审计。运行时固定
绑定 10 个只读物理任务：9 个 Shop/Ads 任务和 1 个 Boostware 整组生命周期
任务；6 个派生任务不重复调用 API，`external_writes = 0`。
2026-12-28T11:17Z 完成首次 Shop/Ads 统一接管；11:49–11:52Z 完成 Boostware
整组生命周期生产切换。`TikTokWmsMaintain15m` 保持 `Disabled`，WMS 只有统一
运行时一个所有者。WMS 调度运行
`37792d15-f685-4a34-89d2-dfa21faf7b46` 成功，维护运行
`e6988fc8-74d2-4246-854d-e0bda07dfed7` 成功；采集快照 6、明细刷新 76、
对账 5 类、失败 0、健康发现 0、外部写入 0。空闲时 20 个调度项为
10 个 `scheduled`、10 个 `blocked`、0 个运行中、0 个退避、0 个
`outcome_unknown`。活动目录版本 `2026-12-28.3`：源目录 SHA-256
`0ff0d03e6f4272a404f49e2af1495cb585cab0ef7098fab447aab94c24c65fab`，
调度目录 SHA-256
`31723848080784dc9054458f0cf329af867e1e61c802ec4f3f39b05fff4b1dcc`。

## 控制面与自动更新

- 双 Worker 每 1 分钟：`TikTokControlPlaneWorker1m --once` 只跑快速控制面，
  `TikTokSchedulingRuntime1m --once` 跑统一租约调度和长采集；审批 API 仅监听
  `127.0.0.1:3210`，自动发布每 15 分钟。
- `TikTokSystemAutoPublish15m` 仅在最终验证通过、无重叠、无
  `outcome_unknown`、外部写入为 0 且推送完成后恢复为 `Ready`；
  `TikTokWmsMaintain15m` 切换后持续保持 `Disabled`。
- 控制面固定执行 `sourceRegistry -> scheduleRegistry -> agentRegistry ->
  intelligenceReview -> collaborationSync -> observabilityCapture ->
  healthSnapshot`；非核心阶段失败只降级当轮。健康快照为
  `control-plane-health.v7`，包含租约、退避、阻塞、未知状态和到期任务。
- 运行日志只保存受限阶段耗时、状态、安全错误码与 16 位 SHA-256 指纹，不保存
  原始异常或凭据。业务审计 metadata 限 4 KiB 安全 JSON；到期审批只取消并不
  自动批准、派单或重试。协作、可观测与智能层外部写权限均为 0。
- 路由、隔离、自动发布和新鲜度细节见
  `context/handoffs/2026-12-28-control-plane-automation.md`。

## 数据发布与完整性

- Parquet 发布经过 staging、严格文件校验、不可变目录、注册和原子 `latest.json`
  切换；任一步失败不得推进权威指针，补偿失败保持可审计失败关闭。目录发现、
  生命周期和保留均重读实际文件并核对大小/SHA-256，不信任元数据自证。
- 导出与清理共用 owner 目录锁；死亡 owner 或超 15 分钟异常标记可安全回收。
  失败 CLI 只输出受限错误码与 16 位 SHA-256 指纹。
- 当前权威发布 `current-20261228T094534320Z`：12 表、150,642 行、
  60,499,021 字节，`fresh`，无告警；财务域不在 A1 发布范围。保留 30 天且
  至少 7 个验证版本，只删已注册、过期、非当前目录；最新 dry-run 删除 0。
- A1 维护按固定顺序获取两个 PostgreSQL advisory lock，锁竞争记录后跳过，
  解锁失败销毁连接。完整快照对账只为权威完整目录生成消失/重现证据；
  partial、身份不完整或空快照整体 fail-closed，不证明删除。

## 当前 SG 单店 Ads 目标

- SG 授权 Ads：`7528350747533623314`（第 7 个），`Beauty with you-新加坡-自营`，
  `STATUS_ENABLE`，`Asia/Singapore`，`USD`，BC `7296330014092607489`。
- SG Shop：`8647084055408379024`，`Beauty with you`，`CNSGCBCPLLCV`，地区 `SG`；
  GMV Max `ACTIVE`、`is_gmv_max_available=true`，授权 Advertiser 精确匹配。
- `reports/SG-ads-shop-binding-v1.json`：`binding_status=passed`、
  `s7_blocked=false`、`block_reasons=[]`；活跃采集、绑定器与运维台均锁定上述
  Ads 账户，旧账户仅保留历史证据。metadata run
  `31fb2d71-e059-411b-82d7-0df4d6be1c9a`：3 作用域成功、3 调用、0 失败。
- Identity item-time 游标只恢复已处理至少一个 item 页的 checkpoint；
  `pages_processed=0` 的历史空页被忽略，空页且 `has_more=true` 标记契约异常。
  仅 `identity_unavailable`、`empty_page_without_item_time_cursor` 属于官方源
  限制；其他失败使 run 为 `partial` 并非零退出，持续复测。

## 仓库域（多服务商 WMS）

- Boostware 已注册启用，凭据仅在隐藏 DPAPI vault；只读适配器、列表/详情同步、
  Webhook、映射、对账、运维投影已实现，新鲜度不依赖 Webhook。原始响应进
  `wms_raw.object`，业务层保留版本与 `_current_v1`。
- TikTok 与 WMS 库存分开；缺失写 `NULL`；PII、地址、面单、签名 URL 不进入
  普通表、日志或审批台；仓库写入、面单下载、批量批准禁用。
- 业务记录映射 approved 为 0；库存权威已批准 1 个仓库作用域，覆盖 1/1 个仓库。
  跨来源只认 `wms.external_record_link.status='approved'`。未匹配记录保持
  `unmapped_*`，出库历史版本差不表示缺单。真实只读基线：详情待办 0、根集合
  差异 0、5 类对账成功。

## 已验证能力

- 受控工具覆盖 GMV Max Campaign 创建、`DISABLE` 停投、预算/ROAS 调整，以及
  Creative Boost 创建、调预算、删除。真实写入必须经过精确计划、独立审批、计划
  SHA-256、本次现金门禁、单次发送台账和官方回读；当前真实写入 0。
- 每计划显式输入 `daily_budget_minor`、`planned_days`、`cash_cap_minor`，审批输入
  `approved_cap_minor`；不存在全局固定 USD 50。内部现金门禁只建待审批
  `DISABLE` 草稿，不自动停投。
- `monitor-cycle` 只调用 `gmv_max_report_get`；要求已验证执行和精确 Campaign 绑定，
  保存响应哈希并刷新日报；重复响应幂等，响应变化才新增快照，外部写为 `false`。
- 报表 `cost/net_cost/gross_revenue`、订单和 ROI 保持官方口径，不冒充现金消耗。
  现金证据需原文件 SHA-256、账户、币种、日期、核验人和时间；缺失或冲突保持对账。
- 当前 SG Advertiser 为 Direct BC；`advertiser_transaction_get`、
  `advertiser_balance_get` 返回 `40002 Invalid Business Center type.`，现金仍需
  账单导出或财务对账。运维台只读投影，审批页不构成写授权。

## 当前缺口

- 客服会话与消息两条 A1 流为 `never`：官方 `TIKTOK_API_105005`，Token/应用缺少
  endpoint scope；必须补齐 scope 并重新授权，本地不能绕过。该问题已从历史 P1
  运行失败收敛为 1 张 P2 `decision` / `waiting_decision` 工单，重复维护不再累加；
  两条流成功采集后阻塞工单自动解决。其余 18 条流 `fresh`，完整性和变更扫描正常。
- 未开放 Campaign `ENABLE`、`DELETE`、Max Delivery，及名称、排期、商品、视频
  更新；禁止任意工具透传或 `tool_execute`。尚无内部阈值触达后的无审批自动停投。
- 统一运行时已接管 9 个 Shop/Ads 和 1 个 Boostware 整组维护只读任务。
  `TikTokWmsMaintain15m` 保持 `Disabled`；WMS 物理所有权唯一，禁止恢复新旧
  双所有者。

## 知识库与上下文

- `knowledge/`：13 条官方原子知识、1 条本地能力矩阵、1 份 SG Product GMV Max
  受控 Playbook。固定顺序：`knowledge/index.md` → `rg` 原子条目 → 官方 MCP
  schema/官方文档 → 外部资料 → 验证后回写；冲突例外保留，禁止跨产品外推。

## 最近验证

- `2026-12-28` 客服 `105005` 工单收敛验收：正式维护后 18 条流 `fresh`、2 条
  `never`、0 条 `failed`，未关闭工单 P1=0、P2=1；运维、客服和控制面测试
  46/14/69 项全部通过。权限阻塞未绕过，也未伪造客服数据新鲜度。
- `2026-12-28` 调度运行时验收：临时 PostgreSQL 迁移 69、临时库已清理、外部写
  0；正式库 69 迁移与控制面验收通过，`invalid_running_schedules = 0`。全量
  测试 423 项：422 通过、0 失败、1 跳过；`context:audit` 0 错误 0 告警。
- `2026-12-28` Boostware 生命周期切换验收：WMS 调度运行与维护运行均
  `succeeded`，无重复 `maintain-wms` 进程、无重叠、无 `outcome_unknown`、
  外部写入 0；源/调度目录版本与 SHA-256 均匹配 `2026-12-28.3`。
- `2026-12-28` 最终收尾：提交 `ba4a8cb` 已推送 `origin/main`；全量测试 423 项，
  422 通过、1 跳过、0 失败；调度、控制面、可观测和上下文验收通过。控制面
  Worker 与调度运行时为 `Ready`，旧 WMS 为 `Disabled`，自动发布在最终验证
  和推送后恢复为 `Ready`。
- 历史分层与身份分页验收保持通过；A1 为 18 `fresh`、2 `never`、0 `stale`、
  0 `failed`。Parquet 权威版本 12 表、150,642 行、60,499,021 字节，`fresh`。
  真实广告写入、预算调整、投放与花费均为 0。

