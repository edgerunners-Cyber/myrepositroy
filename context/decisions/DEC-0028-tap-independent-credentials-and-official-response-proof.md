---
id: DEC-0028
title: TAP 使用独立应用凭据并以官方同步响应作为生成凭据
status: accepted
created_at: 2026-12-31
decided_by: user
---

# 凭据

- TAP 使用独立应用凭据，不能复用 TikTok Shop 店铺 Token。
- 密钥、access token 和 refresh token 只保存在控制机 DPAPI 隐藏库。
- access token 距到期不足 2 天或遇到 401 时，由单一控制面 Provider 自动续期。
- 飞书、日志、计划、上下文和普通数据库列不得保存 TAP 密钥或 Token。

# 精确计划

一次计划只允许：

- 一个 `storeCode` 业务归属；
- 一个 `campaignId`；
- 一个 `productId`；
- 一个 `region`；
- 一个 `categoryAssetCipher`；
- 一个整数 `creatorCommissionRate`，范围 100–10000。

不得为一个商品遍历多个 cipher，不得并发批量写入，不得改变计划后重发。

# 发送与证据

- TAP 官方目录没有按 campaign/product 查询已生成链接的只读接口。
- 因此官方 POST 同步成功响应是当前唯一可用的生成证据，不伪装成事后回读。
- 响应必须同时满足 `code=0`、存在 `product_promotion_link`，且链接为
  `https://affiliate.tiktok.com/api/v1/share/...`。
- 原始响应由工具工厂加密载荷库保存；审计和普通结果只保留链接 SHA-256。
- transport timeout、408、429、5xx 或成功包结构不合法均记 `outcome_unknown`，
  禁止再次 generate。
- 401 发生在业务写入前，允许刷新 TAP Token 后重试一次原精确计划。

# 状态

- TAP Provider、只读 `category_assets` 连通性和固定发送器已验证。
- TAP manifest 可以标记 `bound_verified`、`official_write_response`。
- 工具注册仍保持 `proposed`，直到显式完成 promoted 审批；任何真实需求批处理仍按
  精确计划执行。
