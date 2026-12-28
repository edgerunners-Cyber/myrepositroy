---
id: KB-OFF-002
title: 创建资格、角色、地区与占用前置
source_type: official-help
source_url: https://ads.tiktok.com/help/article/how-to-create-a-product-gmv-max-campaign-in-tiktok-ads-manager
source_updated_at: 2026-06
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: Product GMV Max creation preflight
status: active
---

# 结论

能查到 Advertiser 不代表能创建 Product GMV Max。购买前必须核验地区、BC、店铺授权、人员角色、支付和商品占用。

## 唯一绑定

创建计划中的以下值来自同一条官方店铺记录：

- `advertiser_id`
- `store_id`
- `store_authorized_bc_id`

`store_id` 与 `store_authorized_bc_id` 不得从不同记录拼接。广告账户、Shop、Store、Authorized BC 必须精确匹配。

## 官方前置

- 新加坡 `SG` 是官方帮助页列出的开放地区。
- 店铺需要连接 Business Center。
- 广告账户需要对应店铺的 GMV Max 授权。
- 操作人需要 Shop Admin 或 Advertising Manager 权限。
- 店铺需要具备可用支付方式；支付未完成时，创建可能因支付错误失败。
- 商品若已被 VSA、PSA 或其他 GMV Max 占用，需要先移除或关闭旧占用。
- 新建 Campaign 必须设置日预算与开始时间，发布后按排期启动。

## 只读预检顺序

1. 读取官方实时工具 schema。
2. 查当前绑定店铺与授权 BC。
3. 查广告账户元数据、币种、时区和启停状态。
4. 查 GMV Max 可用性、商品资格和旧 Campaign 占用。
5. 查官方 ROI 与预算建议。
6. 查授权视频、商品身份和可交付状态。
7. 冻结计划，再由用户审批具体金额和开始时间。

## 风险

- 帮助页说明不等于本次账户已通过实时资格检查。
- `account status = enabled` 不等于具备支付能力或 GMV Max 创建权限。
- 旧 VSA/PSA/GMV Max 商品占用可能只在实时查询或创建响应中暴露。

## 本地状态

当前实现对 SG 单店执行只读绑定和准入预检。任何真实创建仍要求精确计划、独立审批和用户确认。

