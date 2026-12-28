# 当前状态

更新时间：2026-12-28T07:26:00Z

## 阶段与门禁

- 只推进 SG 单店验证；采集只读，广告控制只经受控 CLI 官方工具；Marketing API 留空。
- 官方字段、时区、币种和日期为准；原始响应不可变，派生层另建。
- 未获明确确认，不创建、上传、启用、修改预算、暂停或停止广告。
- 真实成本、人工、仓储、到账、现金净消耗和正式利润保持 `NULL`。
- S6/S7 未批准；绑定通过不等于开投批准。`DEC-0009` 规定每个计划显式设置并审批本次
  日预算、天数和累计现金门禁；`USD 50` 只是历史测试案例。

## 调度

维护每 15 分钟；订单、Tracking、售后每小时；商品、SKU、库存、包裹每日。
Ads 只读增量：reports 30 分钟，metadata/entities 每日，identity 每周。
失败工具恢复探针每 30 分钟，不替代新数据采集。

## 当前 SG 单店 Ads 目标

- SG 授权 Ads：`7528350747533623314`（第 7 个），`Beauty with you-新加坡-自营`，
  `STATUS_ENABLE`，`Asia/Singapore`，`USD`，BC `7296330014092607489`。
- SG Shop：`8647084055408379024`，`Beauty with you`，`CNSGCBCPLLCV`，地区 `SG`；
  GMV Max `ACTIVE`、`is_gmv_max_available=true`，授权 Advertiser 精确匹配。
- metadata run `31fb2d71-e059-411b-82d7-0df4d6be1c9a`：3 作用域成功，3 调用，0 失败。
- `reports/SG-ads-shop-binding-v1.json`：`binding_status=passed`、
  `s7_blocked=false`、`block_reasons=[]`。
- 活跃采集、绑定器、运维台投影锁定 `7528350747533623314`；旧账户仅历史证据。

## 仓库域（多服务商 WMS）

- `025/026/027/028/034` 已应用；真实视图、append-only、运行支持与对账类型经
  烟测和正式库验证。Boostware 已注册启用，凭据仅在隐藏 DPAPI vault。
- 真实只读适配器、列表/详情同步、Webhook 处理、映射、对账、运维投影已实现；
  新鲜度不依赖 Webhook。原始响应进 `wms_raw.object`，业务层保留版本与
  `_current_v1`；详情补全只刷新未成功项。
- TikTok 与 WMS 库存分开；缺失写 `NULL`；PII、地址、面单、签名 URL 不进普通表、
  日志或审批台；仓库写入、面单下载、批量批准均禁用。
- 当前 approved 映射与库存权威均为 0；跨来源只接受
  `wms.external_record_link.status='approved'`。库存对账已成功，未匹配 6,353
  全保持 `unmapped_*`；出库历史版本差不表示缺单，包裹根集合差异为 0。
- 真实只读基线已完成：详情待办 0，根集合一致，5 类对账成功；待办只剩单条证据审批。
  未确认关系不得冒充库存匹配。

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

- 未开放 Campaign `ENABLE`、`DELETE`。
- 未开放 Max Delivery。
- 未开放 Campaign 名称、排期、商品、视频等更多字段更新。
- 禁止任意工具透传或 `tool_execute` 直接调用。
- 当前未实现内部阈值触达后的无审批自动停投。

## 知识库与上下文

- `knowledge/` 已建立：12 条官方原子知识、1 条本地能力矩阵、1 份 SG 单店
  Product GMV Max 受控 Playbook。
- 问题处理固定顺序：`knowledge/index.md` → `rg` 原子条目 → 官方 MCP
  schema/官方文档 → 外部资料 → 验证后回写。
- 官方资料冲突已保留：Product Creative Boost 的 API 与 LIVE 帮助页范围不同、
  Product `AUTO_SELECTION` 下 `identity_list` 必填性描述不同、一般 Ads Manager
  日预算规则不能自动外推到 GMV Max。
- `DEC-0009` 记录按计划配置金额与知识库优先；`DEC-0007` 的 USD 50 只保留历史。

## 最近验证

- 最终验收通过；证据 `EV-PLATFORM-FINAL-VERIFICATION-001`。
- 仓库迁移可重复执行；manifest 校验、5/5 契约测试和烟测通过，无真实业务副作用。
- 迁移 `023_configurable_ads_cap.sql` 已应用；四个旧上限约束改为只要求正金额。
- PostgreSQL 烟测通过并单事务回滚，正式库零残留，覆盖计划/审批、幂等执行、只读
  监控、现金对账、日报/周报、控制审批、`DISABLE` 草稿和 Creative Boost 全链。
- `test:ads-workflow` 47/47、`test:ops` 12/12、`test:ad-pilot` 10/10。
- 绑定报告于 `2026-12-28T01:49:21.235Z` 从当前官方记录重建，仍为
  `binding_status=passed`、`s7_blocked=false`；证据哈希已重新登记。
- `context:audit` 通过（0 错）。
- 冻结的 `SG-AD-PILOT-001` 保留历史 SGD/S$50 合同，不是新计划默认金额来源。
- 未执行真实广告写入、预算调整或投放，未产生广告支出。

