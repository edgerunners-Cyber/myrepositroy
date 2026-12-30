---
id: DEC-0023
title: 商品链接优化与外部爆款风格复刻
status: accepted
created_at: 2026-12-30
decided_by: user
---

# 决定

商品上架后增加独立的链接优化工具，不改写原上架规则和草稿创建执行器。

## 官方闭环

- 只读诊断：`GET /product/202405/products/suggestions` 获取官方 AI 标题/描述建议。
- 只读关键词：`GET /product/202405/products/seo_words` 获取在线商品标题 SEO 词。
- 只读诊断：`GET /product/202405/products/diagnoses` 获取批量问题和建议。
- 候选预诊断：`POST /product/202411/products/diagnose_optimize` 只生成诊断和建议，
  不修改商品。
- 最终写入：`POST /product/202509/products/{product_id}/partial_edit`，只允许
  `title`、`description`、`search_terms` 与 `save_mode=LISTING`。
- 严禁链接优化计划携带 SKU、价格、库存、类目、图片或仓库字段。

诊断、建议和候选生成不审批；在线文案提交是外部关键节点，由任意 active member
一人批准，审批绑定商品、旧文案、新文案、搜索词、官方证据和外部风格证据哈希。

标题/描述等在线修改进入平台审核。`Partial Edit` 返回 `AUDITING` 时记为提交成功但
`platform_review_pending=true`，不得伪称已在线发布；审核通过后再以官方回读确认
新值。

## 外部相似爆款复刻

外部相似商品数据必须来自操作者明确提供的公开资料或合规导入，不自动无授权抓取。

- 输入按市场、类目、来源去重；外部销量/排名只是操作者提供的弱信号，标为未验证。
- 原始竞品文本不进入普通审批记录。系统只保存来源哈希、标题/描述长度、结构特征、
  高频词和段落/列表/FAQ/用法等风格蓝图。
- 复刻的是结构和表达方向，不逐字复制原句、品牌名、图片、创作者身份或受保护内容。
- 所有生成内容只能用已确认的本品事实；不能继承竞品的功效、销量、价格、认证或承诺。
- 高频词只有在本品事实中出现时才可进入标题、描述和搜索词；搜索词必须出现在描述中。
- 原始编码、HTML 脚本、联系方式、签名 URL、Emoji 标题、违禁/绝对化宣称均阻断。

## 状态

`诊断/生成` 为 routine 无审批；`listing.optimization.publish` 为 key node，需一人
批准。发送最多一次，401 只刷新授权一次；5xx、超时或无法确认的写入进入
`outcome_unknown`，不自动重发。

## 审核对账

`workflow_platform.optimization_review` 独立保存平台审核状态，不修改已终结请求。
后台只做官方只读回读：预期标题/描述/搜索词完全一致才标记 `published`；未显示保持
`pending`；超时标记 `expired`；已验证的平台拒绝事件可标记 `rejected`。状态流转
采用 lease 和 append-only 事件，绝不因审核未通过或回读不一致而重发商品写入。

审核 Worker 已进入控制面分钟任务。Webhook 37 使用原始请求字节验签并按通知 ID
幂等：`FAILED` 标记拒绝，`APPROVED/PRE_APPROVED` 只加速只读回读，仍需页面值匹配。

## 已做只读实测

2026-12-30 使用当前 SG 授权对在线商品验证四个只读接口，均返回 HTTP 200：
标题/描述建议、SEO 词、批量诊断和单品 `diagnose_optimize`。该商品当时没有返回
标题/描述建议或 SEO 词，批量诊断为空；候选诊断返回 1 项描述诊断。批量诊断空
列表不证明没有质量问题。测试没有调用 `partial_edit`，外部写入为 0。
