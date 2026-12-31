---
id: DEC-0025
title: 官方 SG 同类爆款榜单驱动全量商品优化
status: accepted
created_at: 2026-12-31
decided_by: user
---

# 决定

本次四店在线商品优化以 TikTok Shop 官方市场热销榜为外部同类爆款依据：

- 接口：`/analytics/202511/products/bestselling`。
- 市场：SG；窗口：7D；货币：LOCAL。
- 匹配：目标商品一级类目；参考商品排除本次四家店。
- 排序：官方 GMV 排名与 GMV 区间。
- 使用范围：官方商品名称中的标题长度、结构和共享关键词。
- 不使用外部店铺身份或商品图片；官方详情接口拒绝读取其他卖家的
  完整描述，因此描述优化只使用本品标题、描述和官方建议中的事实。

DeepSeek 只负责批量生成文案候选。候选必须通过事实词和数字约束、HTML
白名单、图片保留、标题长度和违禁词校验；未通过时回退到仅重排本品已有
事实的确定性候选。不得新增功效、成分、规格、销量、认证或服务承诺。

SG 区域实测返回 `12052666`：不支持设置 `search_terms`。SG 优化请求只允许
`title`、`description` 和 `save_mode=LISTING`；不得继续发送搜索词字段。

在线修改由任意 active member 一人批准，单商品精确计划、单次发送、官方
回读。平台受理后立即进入只读审核跟踪；审核响应缺失明细但 HTTP/API 成功
时按平台审核中处理，不重复发送。明确业务拒绝保留错误码，不自动重发。

本次授权范围：Beauty with you、Joyruqo Store、JOYRUQO、Polaris Jewelry
四店全部 `ACTIVATE` 商品。Thalassa Jewels 按用户要求排除。
