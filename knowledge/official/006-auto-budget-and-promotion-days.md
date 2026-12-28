---
id: KB-OFF-006
title: 自动扩预算、促销日加价与一般日预算规则
source_type: official-help-and-mcp
source_url:
  - https://ads.tiktok.com/help/article/about-gmv-max-auto-budget-increase
  - https://ads.tiktok.com/help/article/how-to-set-up-a-daily-budget-in-tiktok-ads-manager
source_updated_at:
  auto_budget: 2026-03
  daily_budget: 2025-04
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: budget expansion controls
status: active
---

# 自动扩预算

官方帮助页说明：达到目标后可自动增加日预算。

- 每次增加原日预算的 50%。
- 同一天最多 10 次。
- 次日恢复原日预算。
- 自动增加会使实际花费突破本地按原日预算计算的计划上限。

因此受控计划必须在创建和更新时显式关闭 `auto_budget`。关闭限制若被官方实时响应阻止，不得绕过；应先回到计划和审批调整可关闭自动扩预算的预算值。

官方帮助页提示：若当前成本达到日预算的一定比例而无法关闭，界面可能要求把预算设为高于当前成本乘以 1.05。该提示是操作约束，不是批准自动扩预算。执行前需复核实时响应。

## 促销日加价字段

当前创建合同还需显式关闭 `promotion_days`，防止促销日提高预算。任何启用都等于扩大本次现金边界，必须新建计划和审批。

## 一般 Ads Manager 日预算不是 GMV Max 现金保证

一般 TikTok Ads Manager 日预算说明采用周平均等动态机制。官方页面举例说某日可能花到日预算的 125%。

该页面不是 Product GMV Max API 专用保证，不得直接宣称 GMV Max 适用 125%，也不得宣称 GMV Max 绝不会超日预算。

## 决策

- 受控最小闭环：关闭自动扩预算和促销日加价。
- 预算调整：只由用户批准的新值触发。
- 预测现金：区分设定日预算、报表成本、已核验现金和实际账单。

