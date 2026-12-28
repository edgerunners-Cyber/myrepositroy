---
id: KB-OFF-008
title: Creative Boost 与 Max Delivery Session
source_type: official-help-and-mcp
source_url: https://ads.tiktok.com/help/article/how-to-set-up-live-gmv-max-creative-boost
source_updated_at: 2026-10
source_tools:
  - campaign_gmv_max_session_create
  - campaign_gmv_max_session_update
  - campaign_gmv_max_session_delete
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: GMV Max Creative Boost Session
status: active-with-conflict
---

# API 事实

实时官方 MCP schema 把 Creative Boost 定义在 Product GMV Max Session 工具中：

- 创建：`campaign_gmv_max_session_create`
- 调预算：`campaign_gmv_max_session_update`
- 停止：`campaign_gmv_max_session_delete`
- 竞价类型：`CREATIVE_NO_BID`
- 日预算最低要求：`USD 10`

## 预算与资格

- Creative Boost 日预算独立于 Campaign 日预算。
- 它不进入 Campaign 的 Target ROI 保护计算。
- Campaign 必须处于活跃状态。
- 视频状态不得为 `AUTHORIZATION_NEEDED`、`EXCLUDED`、`REJECTED`、`UNAVAILABLE`。
- 同一商品不能同时存在 Max Delivery Session。
- 同一视频不能与现有 Creative Boost 重叠。
- 停止 Creative Boost 只删除该 Session，不停止 Campaign。

## 风险

- 独立预算可能产生 Campaign 之外的额外成本。
- 官方不保证 Creative Boost 这部分预算达到 Campaign ROI。
- 创建、调预算前仍需检查本次计划现金上限和真实账单证据。

## 帮助页与 API 范围冲突

当前找到的 TikTok Ads Manager 帮助页标题为 LIVE GMV Max Creative Boost，说明的是 LIVE GMV Max Target ROI Campaign：

- 额外日预算独立于 Campaign。
- 网站称 GMV、订单和 ROI 不能按 Creative Boost 专属查看，主要显示 Impressions、Cost、CTR 和 Video Views。

实时 MCP schema 又明确暴露 Product GMV Max Campaign 的 Creative Boost Session。两者适用范围存在差异。

知识库保留冲突，不声称 LIVE 帮助页已经证明 Product UI 同样开放。真实执行以实时 Product schema、账户能力和只读/实际响应为准。

