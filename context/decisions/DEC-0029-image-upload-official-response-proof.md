---
id: DEC-0029
title: 图片上传以官方同步响应作为 URI 终态证据
status: accepted
created_at: 2026-12-31
decided_by: user
---

# 决定

TikTok Shop 图片上传官方接口只提供上传写入，没有按 URI 查询上传对象的独立
只读接口。再次上传会形成新的外部写入，不能伪装成回读。

因此图片上传采用以下终态合同：

- 只上传一个已批准工作区图片制品。
- 发送前校验相对路径、10 MiB 上限、文件大小与 SHA-256。
- 使用 multipart；签名 body 为空、不携带 `shop_cipher`。
- 只有官方响应满足 `code=0`、存在非空 `data.uri`，且返回的 `use_case`
  与计划一致时，才确认上传成功。
- 原始响应包含媒体 URI，进入工具工厂加密载荷库；普通请求结果只保存 URI
  SHA-256、加密载荷引用和安全证明字段。
- 网络异常、408、429、5xx 或成功包结构不合法时记 `outcome_unknown`，禁止
  再次上传并禁止自动重建商品。

# 状态

图片上传适配器可以达到 `bound_verified`，证据类型为
`official_write_response`。商品创建和编辑仍通过商品详情核验 URI 已被商品使用。
原子注册继续保持 `proposed`，直到显式完成 ready 审批。
