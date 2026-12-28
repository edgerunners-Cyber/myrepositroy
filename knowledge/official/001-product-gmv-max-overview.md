---
id: KB-OFF-001
title: Product GMV Max 目标与归因边界
source_type: official-help
source_url: https://ads.tiktok.com/help/article/about-product-gmv-max
source_updated_at: 2026-09
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: Product GMV Max
status: active
---

# 结论

Product GMV Max 优化店铺总渠道 ROI，同时争取付费和自然流量带来的增量 GMV。它不是一个只看广告点击转化、再与 VSA 或 PSA 直接比较的普通 ROAS 工具。

## 官方事实

- 目标是优化店铺总渠道 ROI。
- 系统同时优化来自广告和自然流量的增量 GMV。
- 店铺后台 GMV Max 看板会把广告商品产生的付费、自然和达人订单归因到 GMV Max。
- ROI 使用广告与非广告归因订单口径，因此不能与 VSA/PSA 的 ROAS 直接比较。
- 官方列出的流量位置包括 TikTok Feed、Search、Shop Tab 和 TikTok Ad Network。
- 官方帮助页称 Product GMV Max 适用于 TikTok Shop 广告主；实际资格、店铺占用和账户权限仍以实时只读 API 为准。

## 对参数决策的影响

- 不能用普通广告归因 ROAS 预测 Product GMV Max 的报表 ROI。
- 官方 ROI 不等于 SKU 净利润，也不等于增量利润。
- 目标 ROI 不能低于根据完整成本模型得到的经营底线；成本缺失时不得伪造保本线。
- 评估时需保存活动前基线，观察开启前后 non-LIVE GMV，而不能只看报表内的归因收入。

## 风险和限制

- 自然订单归因会放大报表收入观感，不能据此声称广告单独创造了全部订单。
- 大促、平台活动和自然流量波动可能污染短期测试。
- 归因窗口、取消、退款、结算和账户时区都会影响对账，需按项目口径另算。

## 官方工具与回读

- 只读报表：`gmv_max_report_get`。
- 结构核验：`tool_get` 返回的实时工具 schema。
- 实体核验：官方 Campaign 查询与状态回读。

## 本地状态

只读报表链路已接入；报表字段不能自动视为已核验现金。

