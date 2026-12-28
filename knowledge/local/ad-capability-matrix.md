---
id: KB-LOCAL-001
title: 当前广告工具能力矩阵与缺口
source_type: verified-local-implementation
verified_at: 2026-12-28
review_by: 2027-01-27
confidence: high-for-current-code
scope: tiktok-shop-data-platform GMV Max controlled workflow
status: verified
---

# 能力矩阵

| 能力 | 官方工具 | 本地状态 | 边界 |
|---|---|---|---|
| 查实时 schema | `tool_get` | 已接入 | GMV Max 动态工具不直接显示在 48 项外层 catalog 中 |
| Product GMV Max Campaign 创建 | `campaign_gmv_max_create` | 已接入 | 精确计划、独立审批、单次发送、超时回读 |
| Campaign 日预算/Target ROI 更新 | `campaign_gmv_max_update` | 已接入 | 需核验累计现金与目标日预算 |
| Campaign 停投 | `campaign_gmv_max_status_update` + `DISABLE` | 已接入 | 普通停投只允许 `DISABLE` |
| Campaign 恢复 | `campaign_gmv_max_status_update` + `ENABLE` | 未开放 | 不得绕过白名单 |
| Campaign 永久删除 | `campaign_gmv_max_status_update` + `DELETE` | 未开放 | 不可恢复，不作为普通停投 |
| GMV Max 报表 | `gmv_max_report_get` | 已接入 | 只读监控，报表成本不视为现金 |
| Creative Boost 创建 | `campaign_gmv_max_session_create` | 已接入 | `CREATIVE_NO_BID`，有独立预算和资格限制 |
| Creative Boost 调预算 | `campaign_gmv_max_session_update` | 已接入 | 独立 Session，不进入 Campaign ROI 保护计算 |
| 停止 Creative Boost | `campaign_gmv_max_session_delete` | 已接入 | 只删 Session，不停止 Campaign |
| Max Delivery | 官方 Session `NO_BID` 路径 | 未开放 | 未来必须先回读 Campaign `bid_type=CUSTOM` |
| Campaign 名称、排期、商品、视频等更多字段 | 官方 schema 暴露范围需逐项核验 | 未开放 | 不通过通用工具透传 |
| 原始工具直接执行 | `tool_execute` 等 | 禁止 | 只能走白名单受控链 |

## 预算规则

- 每个计划显式填写 `daily_budget_minor`、`planned_days`、`cash_cap_minor`。
- 每个审批显式填写 `approved_cap_minor`，且不得小于计划现金上限。
- 没有全局固定 USD 50、USD 30 或其他默认预算。
- 没有应用层“最高 5000 minor”的通用限制；金额必须是正安全整数最小单位。
- 创建检查 `daily_budget_minor × planned_days <= cash_cap_minor`。
- 更新和 Creative Boost 调预算前继续检查已核验累计现金。
- 迁移 `023_configurable_ads_cap.sql` 已应用，数据库约束只要求本次金额为正数。

## 安全链

1. 精确计划与输入校验。
2. 计划 SHA-256。
3. 独立审批与审批上限。
4. 单次发送台账。
5. 超时只官方回读。
6. 写入后官方回读实体字段。
7. 日报、周报和现金证据分离口径。
8. 达内部阈值只准备 `DISABLE` 草稿，发送仍需独立审批。
9. 创建/更新时关闭自动扩预算和促销日加价。

## 现金读取边界

当前 SG Advertiser 为 Direct BC。已核验 `advertiser_transaction_get` 和
`advertiser_balance_get` 返回：

```text
code: 40002
Invalid Business Center type.
```

因此当前不能把这两个工具当作该账户的可用现金账单源。现金需来自账单导出或财务对账，绑定原文件 SHA-256、账户、币种、日期、核验人和时间。

## 完整生命周期判断

当前足够跑：

```text
受控创建 Campaign → 只读监控 → 调预算/目标 → DISABLE 停投
并独立管理 Creative Boost Session
```

当前不足以宣称覆盖完整官方生命周期，因为未开放：

- Campaign 恢复和永久删除。
- Max Delivery。
- 更多 Campaign 配置字段更新。
- 平台余额/交易不可用时由 API 自动取得真实现金账单。
- 内部阈值触发后的无审批自动停投。

## 验证状态

- PostgreSQL 迁移 `023` 已应用。
- PostgreSQL 工作流烟测单事务回滚通过。
- 烟测覆盖计划与审批、幂等执行、只读监控、现金对账、日报/周报、控制审批、
  `DISABLE` 草稿、Creative Boost 创建/调预算/删除。
- 本轮不执行真实 TikTok 广告写入。

