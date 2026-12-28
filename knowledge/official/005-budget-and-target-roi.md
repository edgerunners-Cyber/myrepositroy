---
id: KB-OFF-005
title: 日预算、Target ROI 与现金上限边界
source_type: official-help-and-mcp
source_url:
  - https://ads.tiktok.com/help/article/best-practices-for-product-gmv-max
  - https://ads.tiktok.com/help/article/about-roi-recommendation-for-gmv-max-campaigns
source_updated_at:
  best_practices: 2026-06
  roi_recommendation: 2026-03
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: Product GMV Max budget and target strategy
status: active
---

# 预算和目标的职责

- `daily_budget_minor` 是本次计划的日预算。
- `cash_cap_minor` 是本次计划内部累计现金门禁。
- `roas_bid` 是 Target ROI 型 Campaign 的目标值。
- SKU 保本 ROAS 来自完整经济模型；目标 ROI 是经营选择；官方推荐 ROI 只是市场参考。

这三类值不得互相替代。

## 官方建议公式

TikTok 官方最佳实践给出历史参考：

```text
历史 ROAS = 历史 non-LIVE GMV ÷ 历史广告成本
推荐预算参考 = 2 × 历史 non-LIVE GMV ÷ ROI target
```

公式是平台给出的优化建议，不是本项目默认预算，也不能自动覆盖用户本次预算。

## 目标高低

- 较低目标 ROI 通常扩大投放和 GMV，但可能降低回报效率。
- 较高目标 ROI 通常更严格限制花费；是否保量取决于账户、商品和创意。
- 官方建议每个 ROI 设置至少保持三个完整日，再调整，让系统获得稳定反馈。
- 市场推荐值基于实时市场、相似商品、国家、时间与内容，只可用于比较，不可当成保本线。

## 每个计划显式设置

每个新计划必须单独填写并审批：

```text
daily_budget_minor
planned_days
cash_cap_minor
roas_bid
approved_cap_minor
```

`approved_cap_minor` 必须大于等于 `cash_cap_minor`。创建前校验：

```text
daily_budget_minor × planned_days <= cash_cap_minor
```

历史 USD 50、USD 30 或其他金额只是当时计划的输入，不得写成全局默认。

## 平台现金边界

官方资料没有给出可视为 Campaign 累计现金硬保证的参数。项目内部现金上限用于：

- 冻结本次计划预算。
- 限制创建时日预算乘预计天数。
- 限制后续调预算。
- 触线后生成 `DISABLE` 停止草稿并等待独立审批。

内部上限不能宣传成平台保证的累计扣费硬上限。报表 `cost` 也不能替代已核验现金。

