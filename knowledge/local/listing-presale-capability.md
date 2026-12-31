---
id: KB-LOCAL-003
title: TikTok Shop 预售字段与月度续开能力边界
status: verified
verified_at: 2026-12-31
review_after: 2027-01-31
---

# 结论

当前官方公开 API 目录没有店铺级“预售活动”或“每月续开预售”接口。

# 官方合同

- `Create Product`：文档 `6502fc8da57708028b42b18a`，
  `POST /product/202309/products`。
- `Partial Edit Product`：文档 `68f597ee1e45470499ff10f0`，
  `POST /product/202509/products/{product_id}/partial_edit`。
- 两处 `pre_sale` 都位于 SKU 对象内。SG 属于 SEA，使用：
  - `type=PRE_ORDER`
  - `handling_duration_days`，范围 3–30 个自然日
- `pre_sale` 只在类目返回的 `allowed_special_product_types` 允许时适用。

# 在线修改限制

官方公开错误码明确：

- `12052273`：在线预售商品不能修改预售信息。
- `12052315`：普通商品不能转成预售商品。
- `12052329`：预售商品不能转成普通商品。
- `12052702`：卖家不支持预售时拒绝。
- `12052712`：SKU 的预售配置无效。

因此不得把每月续开实现为对在线商品反复 `partial_edit`，也不得在未取得 SG
店铺实时验证前伪造店铺级续开 API。

# 系统处理

- 只要商品由工具工厂上架流程创建，每个 SKU 默认写入
  `PRE_ORDER` + `handling_duration_days=30`（DEC-0030）。
- 月度续开保持人工 Seller Center 操作或等待官方确认专用入口。
- 如未来获得 SG 专用预售活动接口，再新增独立精确计划、审批、单次发送和回读。
