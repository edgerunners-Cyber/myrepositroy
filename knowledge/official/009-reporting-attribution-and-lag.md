---
id: KB-OFF-009
title: GMV Max 报表、归因与数据边界
source_type: official-help-and-mcp
source_url: https://ads.tiktok.com/help/article/how-to-see-reporting-for-your-product-gmv-max-campaign
source_tool: gmv_max_report_get
source_updated_at: 2026-11
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: GMV Max reporting
status: active
---

# 必须使用专用报表

Product GMV Max 数据必须通过 `gmv_max_report_get` 获取。不能改用普通 `/report/integrated/get` 冒充专用 GMV Max 报表。

## 已核验经营指标

实时 schema 至少包括：

- `cost`
- `orders`
- `cost_per_order`
- `gross_revenue`
- `roi`
- `net_cost`

官方帮助页列出的主要经营指标为 Cost、Orders (SKU)、Cost per order、Gross revenue 和 ROI。

## ROI 公式与归因

```text
ROI = Gross revenue ÷ Cost
```

- Gross revenue 和 ROI 包含广告与非广告归因订单。
- 它是 GMV Max 的官方报表口径。
- 它不是净利润、现金回报、增量利润或 SKU 保本 ROAS。
- 不能未经对齐直接与 VSA/PSA ROAS 比较。

## 商品与视频

官方报表可提供商品展示、点击、转化以及视频 2 秒、6 秒、25%、50%、75%、100% 播放率等指标。具体字段和可用维度以实时 `gmv_max_report_get` schema 为准。

## 成本不是现金

- `cost`、`net_cost` 是官方报表值。
- 银行或账单扣款需要另外的证据。
- 现金对账必须绑定原文件、账户、日期、币种、哈希、核验人和时间。
- 报表与账单存在差异时保留差异，不能静默用其中一个覆盖另一个。

## 新鲜度

官方资料没有为本项目提供可承诺的固定结算完成时限。维护策略必须是：

1. 保存每次官方响应哈希。
2. 相同响应幂等，不产生重复事实。
3. 响应变化才新增快照。
4. 用官方日期与账户时区划日。
5. 对已抓日期继续观察后续修订，并保留历史版本。
6. 现金、订单、退款和归因变化必须另做对账，不能只覆盖最新值。

