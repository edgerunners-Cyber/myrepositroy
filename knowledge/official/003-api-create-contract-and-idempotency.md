---
id: KB-OFF-003
title: Campaign 创建 API 合同与幂等
source_type: official-mcp-schema
source_tool: campaign_gmv_max_create
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: campaign_gmv_max_create
status: active
---

# 关键必填字段

实时 schema 要求：

- `advertiser_id`
- `request_id`
- `store_id`
- `store_authorized_bc_id`
- `shopping_ads_type`
- `optimization_goal`
- `deep_bid_type`
- `budget`
- `schedule_type`
- `schedule_start_time`
- `campaign_name`
- `roas_bid`

## 固定语义

- `optimization_goal = VALUE`
- `deep_bid_type = VO_MIN_ROAS`
- `roas_bid` 必填，最多一位小数。
- `budget` 是日预算。
- 店铺、广告账户和 Authorized BC 必须精确匹配。
- 创建接口没有“先暂停再创建”的通用开关；Campaign 按排期开始投放。因此实际创建前必须完成预算和开投审批。

## 幂等与超时

- `request_id` 必须是有符号 64 位十进制整数字符串。
- 官方创建工具的幂等缓存只有 10 秒。
- 10 秒后，即使参数相同，也会被视为新请求。
- 写入超时、连接中断或响应未知时，不得自动重发创建。先按名称、时间、店铺和授权 BC 官方回读，确认是否已创建。

## 创建前官方建议

- 先调用 `gmv_max_store_list_get` 找到精确店铺记录。
- 调用 `gmv_max_bid_recommend_get` 获取账户、商品、市场和 ROI 的官方建议。
- 推荐只是建议。最终目标 ROI、日预算、开始时间和累计现金门禁由本次计划与审批确定。

## 身份与视频字段冲突

实时 schema 对 Product GMV Max 的 `product_video_specific_type` 存在内部描述差异：

- `AUTO_SELECTION` 的一条字段说明要求同时传 `identity_list`。
- `identity_list` 和 `shopping_ads_type` 的另一段说明称 Product 加 `AUTO_SELECTION` 时 `identity_list` 可选；省略时使用商品图片。

这是官方描述冲突，不得由本地代码擅自选边。真实创建前必须重读实时 schema，并结合只读推荐、资格与官方实际响应确认。

## 失败处理

- `Shop must belong to a Business Center account.`：先修 BC 与店铺关系，不反复改预算重试。
- `Complete payment to continue.`：先修支付方式，不把它当参数错误重试。
- 任何非确定性写入错误：只回读，不靠重复创建“试探”结果。

