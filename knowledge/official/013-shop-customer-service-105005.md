---
id: KB-OFF-013
title: TikTok Shop 客服接口权限与 105005
source_type: official-api-document
source_url:
  - https://api-partner-va.tiktokshop.com/api/v1/document/detail?document_id=678e3a45786253031531b942&workspace_id=3&aid=359713&locale=en-US
  - https://api-partner-va.tiktokshop.com/api/v1/document/detail?document_id=650a589f0fcef602bf29fecf&workspace_id=3&aid=359713&locale=en-US
  - https://api-partner-va.tiktokshop.com/api/v1/document/detail?document_id=650a587edefece02be664cd2&workspace_id=3&aid=359713&locale=en-US
source_documents:
  - 678e3a45786253031531b942
  - 650a589f0fcef602bf29fecf
  - 650a587edefece02be664cd2
  - 64f19916cb677b0286e76d9d
retrieved_at: 2026-12-28
verified_at: 2026-12-28
review_by: 2027-01-27
confidence: high
scope: TikTok Shop customer-service authorization errors
status: active
---

# TikTok Shop 客服接口权限与 `105005`

## 官方事实

- 官方《Common errors》将 `105005` 定义为：
  `Access denied. The app is not authorized to access the endpoint because the access scopes granted for the app or the access token do not contain the required access scope for the endpoint.`
- 根因是应用级或访问令牌级授权缺少接口所需 scope。仅凭该错误不能认定接口
  路径、分页参数或游标实现错误。
- 官方整改路径：
  1. 在 `Partner Center > App & Service > Manage API` 确认应用已启用目标接口
     所需 scope。
  2. 检查 Get Access Token 响应的 `granted_scopes` 是否包含该 scope。
  3. 若缺失，补齐应用授权并重新授权，再换取新访问令牌。
- 官方《Access scope》说明完整 scope 清单需在 Partner Center 查看；公开文档未
  列出全部 TikTok Shop scope 名称。

## 已核对的官方客服接口

| 接口 | 官方文档 ID | 方法与路径 |
|---|---|---|
| Get Conversations | `650a589f0fcef602bf29fecf` | `GET /customer_service/202309/conversations` |
| Get Conversation Messages | `650a587edefece02be664cd2` | `GET /customer_service/202309/conversations/{conversation_id}/messages` |

两份接口文档自身的错误表未单列 `105005`，官方《Common errors》总表给出了上述
权威定义与权限整改路径。

## 项目边界

- 不尝试绕过 TikTok 官方授权边界，不猜测 scope 名称，不输出或持久化令牌、
  授权码或 Cookie。
- 在 `granted_scopes` 和真实只读采集均成功前，两条客服流必须保持 `never` 或
  对应失败态，不能伪装为 `fresh`。
- 应用权限恢复后，以一次成功的官方只读采集及数据流新鲜度作为准入证据。

## 官方回读

复核 `105005` 时读取官方文档 `678e3a45786253031531b942`；复核客服接口路径与
分页合同读取 `650a589f0fcef602bf29fecf` 和 `650a587edefece02be664cd2`，
并检查实时响应中的错误码。
