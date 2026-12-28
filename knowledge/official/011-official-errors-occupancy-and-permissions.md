---
id: KB-OFF-011
title: 错误、支付、权限与商品占用
source_type: official-help-and-mcp
source_url:
  - https://ads.tiktok.com/help/article/how-to-create-a-product-gmv-max-campaign-in-tiktok-ads-manager
  - https://ads.tiktok.com/help/article/best-practices-for-product-gmv-max
source_tools:
  - tool_get
  - gmv_max_store_list_get
  - campaign_gmv_max_create
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: preflight failure handling
status: active
---

# 先查知识库

遇到广告操作、配置或错误，先按以下顺序：

1. 在 `knowledge/` 用错误原文、工具名、字段名检索。
2. 核对实时官方工具 schema。
3. 调用最小只读官方工具确认账户与实体状态。
4. 只有官方信息不足时才查外部资料。

## 已确认错误与根因

| 官方错误 | 先检查 | 禁止动作 |
|---|---|---|
| `Shop must belong to a Business Center account.` | Shop、Store、Authorized BC、Advertiser 是否同一条官方关系 | 改预算、换名称或反复重试创建 |
| `Complete payment to continue.` | 支付方式、账单状态、账户权限 | 当成普通参数错误重试 |

## 商品占用

已被以下实体占用的商品不能直接创建 Product GMV Max：

- VSA
- PSA
- 其他 GMV Max

处理顺序：

1. 官方只读查清占用实体与状态。
2. 明确是移除、停投还是换品。
3. 如涉及停投或变更，另建计划并审批。
4. 官方回读确认释放后再重新预检。

## 权限和授权

- Shop Admin 或 Advertising Manager 是帮助页要求的角色。
- 店铺需连接 BC。
- 广告账户需对应店铺的 GMV Max 授权。
- 工具调用成功不代表支付和能力完整。
- `tool_catalog` 未直接列出 GMV Max 工具时，使用官方 `tool_get` 验证动态工具，不直接判定权限不足。

## 写入错误原则

- 参数、支付、权限、BC、占用错误属于确定性失败，不重复创建。
- 超时或连接中断属于结果未知，先官方回读。
- 创建幂等缓存仅 10 秒，不能依靠稍后重发获得幂等。
- 新错误必须带官方原文、工具、参数上下文和实时响应证据回写知识库。

