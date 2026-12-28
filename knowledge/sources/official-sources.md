# 官方资料清单

采集窗口：2026-12-25

执行事实只采用 TikTok 官方帮助中心、Business API 官方 MCP 实时 schema 或官方返回。第三方页面不得覆盖官方事实。

## Product GMV Max

| 页面 | URL | 页面最后更新 |
|---|---|---|
| About Product GMV Max | https://ads.tiktok.com/help/article/about-product-gmv-max | 2026-09 |
| How to create a Product GMV Max campaign | https://ads.tiktok.com/help/article/how-to-create-a-product-gmv-max-campaign-in-tiktok-ads-manager | 2026-06 |
| Best practices for Product GMV Max | https://ads.tiktok.com/help/article/best-practices-for-product-gmv-max | 2026-06 |
| Reporting for Product GMV Max | https://ads.tiktok.com/help/article/how-to-see-reporting-for-your-product-gmv-max-campaign | 2026-11 |
| Evaluate Product GMV Max | https://ads.tiktok.com/help/article/how-to-evaluate-the-performance-of-product-gmv-max | 2025-12 |
| ROI recommendation | https://ads.tiktok.com/help/article/about-roi-recommendation-for-gmv-max-campaigns | 2026-03 |
| Auto budget increase | https://ads.tiktok.com/help/article/about-gmv-max-auto-budget-increase | 2026-03 |
| Max Delivery | https://ads.tiktok.com/help/article/about-max-delivery-optimization-for-gmv-max | 2026-03 |
| GMV Max overview | https://ads.tiktok.com/help/article/about-gmv-max-campaigns-in-tiktok-ads-manager | 2026-03-04 |

## Creative Boost 与预算

| 页面 | URL | 页面最后更新 |
|---|---|---|
| Live GMV Max Creative Boost | https://ads.tiktok.com/help/article/how-to-set-up-live-gmv-max-creative-boost | 2026-10 |
| Daily budget in TikTok Ads Manager | https://ads.tiktok.com/help/article/how-to-set-up-a-daily-budget-in-tiktok-ads-manager | 2025-04 |

## 官方 MCP 实时 schema

通过 `scripts/tiktok-ads-mcp.mjs --call tool_get` 读取并核对：

- `campaign_gmv_max_create`
- `campaign_gmv_max_update`
- `campaign_gmv_max_status_update`
- `campaign_gmv_max_session_create`
- `campaign_gmv_max_session_update`
- `campaign_gmv_max_session_delete`
- `gmv_max_report_get`

`tool_catalog` 的外层工具目录不会直接列出全部 GMV Max 动态工具。GMV Max 工具经官方 `tool_get` 查询，不应当把目录未显示误判为权限缺失。

## 证据限制

- 帮助页与实时 API schema 对 Product Creative Boost、`identity_list` 必填性和日预算适用范围存在差异。各条目已保留冲突，执行前以实时 schema、官方只读能力和实际返回为准。
- 通用 Ads Manager 日预算规则不能未经确认直接外推到 GMV Max 专用 API。
- 官方资料没有给出可投射到本地计划的 Campaign 累计现金硬上限。项目内部上限只能叫“内部审批和停投门禁”。
- 本研究未把搜索摘要、无关搜索结果或第三方营销文章作为执行事实。

## TikTok Shop Customer Service

采集窗口：2026-12-28。来源均为 TikTok 官方 Partner 文档接口。

| 文档 | Document ID | 用途 |
|---|---|---|
| Common errors | `678e3a45786253031531b942` | `105005` 官方定义与权限整改路径 |
| Get Conversations | `650a589f0fcef602bf29fecf` | 会话列表接口合同与错误表 |
| Get Conversation Messages | `650a587edefece02be664cd2` | 消息列表接口合同与错误表 |
| Access scope | `64f19916cb677b0286e76d9d` | scope 清单与 Partner Center 可见性边界 |

官方 `105005` 的结论及处理边界见 `knowledge/official/013-shop-customer-service-105005.md`。

