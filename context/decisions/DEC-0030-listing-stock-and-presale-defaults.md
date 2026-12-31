---
id: DEC-0030
title: 流程上架默认库存 5 且默认预售 30 天
status: accepted
created_at: 2026-12-31
decided_by: user
---

# 决定

自动上架固定在精确 payload 桥中应用库存默认值：

- 输入表库存缺失或为空时，每个未填写库存的 SKU 默认数量为 `5`。
- 输入表已明确填写的库存值保持不变，包括显式 `0`。
- 只要商品由工具工厂上架流程创建，每个 SKU 默认写入：
  `pre_sale.type=PRE_ORDER` 和
  `pre_sale.fulfillment_type.handling_duration_days=30`。
- 旧包无效的顶层 `pre_sale` 必须删除；预售字段只写在各 SKU 内。
- 同一商品所有 SKU 必须使用相同预售类型。

该规则只影响新上架的草稿 payload，不修改已存在商品或历史订单。

# 预售边界

- 旧包无效的顶层 `pre_sale` 从普通商品 payload 中移除。
- 官方公开目录没有店铺级预售活动/每月续开接口。
- `Create Product` 与 `Partial Edit Product` 暴露 SKU 级 `pre_sale`，但公开错误码
  明确：在线预售商品的预售信息不可随意修改，普通商品不能转预售，预售商品不能
  转普通商品。
- 创建时默认预售 30 天不等于每月可以自动续开。月度续开在获得 SG 店铺实时
  验证和专用接口前保持人工操作，不伪造 API 或自动修改在线商品预售字段。
