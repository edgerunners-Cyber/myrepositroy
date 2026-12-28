---
id: DEC-0008
status: approved
decision_date: 2026-12-25
---

# GMV Max 受控官方写入边界

## 决定

按用户对停止、调整和原生 Creative Boost“加热”的要求，增量修订 `DEC-0007`；
历史原文保留。允许的官方写入工具只有：

- Campaign：`campaign_gmv_max_create`、仅 `DISABLE` 的
  `campaign_gmv_max_status_update`、仅预算或目标 ROAS 的 `campaign_gmv_max_update`。
- Creative Boost：`campaign_gmv_max_session_create`、
  `campaign_gmv_max_session_update`、`campaign_gmv_max_session_delete`。

加热是独立 Creative Boost Session。停止加热只删除 Session 并回读结束状态，不是
停止 Campaign；Campaign 停投只用 `DISABLE`。仍禁止 `ENABLE`、Campaign 删除、
任意工具透传和 `tool_execute`。加热创建只允许 `CREATIVE_NO_BID`，最低日预算
`USD 10`。

## 门禁

- 真实发送只走 `execute --plan --approval --confirm-plan-sha256`，CLI 默认绑定官方工具。
- 计划锁定账户、店铺、BC、Campaign、工具和参数；审批独立绑定计划 SHA-256。
- Campaign 调整及 Creative Boost 创建、预算调整前，累计现金加目标日预算不得超过 `USD 50`。
- 每计划最多一次发送；超时只读回读，不自动重发；写后必须官方回读。
- 运维台、预览和审批记录只读，不构成写授权。

## 当前结果

本决定只批准工具能力；每次真实写入仍需确认精确计划 SHA-256。当前真实 TikTok
写入 0 次，广告支出 0。
