---
id: KB-OFF-007
title: Max Delivery
source_type: official-help-and-mcp
source_url: https://ads.tiktok.com/help/article/about-max-delivery-optimization-for-gmv-max
source_updated_at: 2026-03
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: Product GMV Max Max Delivery Session
status: active
---

# 用途

Max Delivery 用于短期放量，目标是在预算内尽量提高交付或 GMV，可能优先花完预算。

与 Target ROI 模式相比：

- ROI 指标可能更不稳定。
- 官方建议实验后转回 Target ROI，用于长期增长。
- 适合新品、新店、强库存去化或大促短期阶段，不是所有计划的默认模式。

官方提到新广告主可考虑 5 至 7 天，但这不是平台 SLA 或项目默认时长。

## API 边界

- Max Delivery 使用 `NO_BID`。
- 创建前必须用官方报表确认原 Campaign 的 `bid_type = CUSTOM`，即 Campaign 为 Target ROI 模式。
- 不能把 `NO_BID` 用于 Creative Boost；Creative Boost 使用 `CREATIVE_NO_BID`。
- Max Delivery 与 Creative Boost 是不同工具语义，不得互相冒充。

## 本地状态

当前本地没有开放 Max Delivery 创建、更新或删除。未来接入前必须先补：

- 实时工具 schema 验证。
- 报表确认 `bid_type = CUSTOM`。
- 单独预算、时长、停止和现金门禁。
- 独立计划和用户审批。
- 官方回读与烟测。

