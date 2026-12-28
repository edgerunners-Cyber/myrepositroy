---
id: DEC-0007
status: superseded
superseded_by: DEC-0009
current_effective: false
decision_date: 2026-12-25
---

# SG 单店 USD 50 广告工作流控制门

> 历史决定。固定 `USD 50` 上限已由 `DEC-0009` 取代，不得进入新任务热点上下文。
> 本文仅保留审计轨迹；账户绑定和安全边界由仍有效的决定继续约束。

## 决定

当前 GMV Max 投放测试以用户确认的 `USD 50` 为现金硬上限。旧
`DEC-0003`、`DEC-0004` 及旧参数卡中的 `S$50/SGD` 只作为历史记录保留，
不得静默改写，也不得作为新工作流输入。

新工作流只绑定以下 SG 单店账户：

- Shop：`8647084055408379024`
- Store：`8647084055408379024`
- Advertiser：`7528350747533623314`
- Authorized BC：`7296330014092607489`
- Currency：`USD`
- Cash cap：`5000` minor units

## 写入白名单

- 创建只允许 `campaign_gmv_max_create`。
- 状态变更只允许 `campaign_gmv_max_status_update` 且
  `operation_status=DISABLE`。
- 禁止 `campaign_gmv_max_update`、`ENABLE`、`DELETE`、任意工具透传和
  `tool_execute` 绕过。
- 自动预算和促销日必须显式关闭，禁止自动扩预算或自动下一轮。

## 审批与执行

- 计划必须锁定账户、店铺、BC、预算、ROAS、日期和工具。
- 审批记录必须绑定精确计划 SHA-256、审批人、有效期和 USD 上限。
- 执行前先写入唯一 `dispatching` 台账。`dispatch_attempts` 数据库上限为 1。
- 发送超时或响应不确定时只做官方只读回读，不自动重发。
- 回读不一致进入 `unknown`；只能人工回读，不能重发。
- CLI 真实执行保持关闭。真实创建、启用、投钱仍需用户确认精确计划后单独放行。

## 监控与止损

- 监控只允许官方只读 MCP 工具，并保存原始响应 SHA-256。
- 缺少可验证现金消耗、账户或 Campaign 不匹配、指标冲突或存在数据缺口时，
  输出 `reconcile_required`。
- 可验证现金消耗达到 `USD 50` 时输出 `stop_required`。
- 工具只建议生成 `DISABLE` 待审批计划，不自动暂停或停止广告。
- 官方报表 `cost`、`net_cost` 或 ROI 不得直接解释为真实现金消耗、利润或正式
  保本 ROAS。

## 数据库门禁

`database/migrations/018_ads_workflow_control.sql` 创建 `ad_workflow` schema
及计划、审批、执行、监控快照和审计事件账本。数据库再次强制 SG 账户绑定、
USD 币种、USD 50 上限、单次发送和禁用自动扩量。

本轮只完成工具和零花费门禁，不构成广告创建、启用或付款授权。
