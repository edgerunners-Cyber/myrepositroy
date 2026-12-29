---
id: DEC-0017
status: approved
decision_date: 2026-12-29
decided_by: user
scope_supersedes:
  - DEC-0009-unopened-campaign-enable-delete-max-delivery
---

# 除客服与财务外全部模块收口

## 决定

用户明确要求客服与财务继续冻结，其余模块全部完善。因此增量开放以下受控
广告能力；每次真实发送仍须独立计划、审批、计划 SHA-256、现金门禁、单次发送
和官方回读，不授权自动执行：

- Campaign `ENABLE`。
- Campaign `DELETE`，必须显式输入 `--confirm-irreversible=DELETE`，且只允许
  对已处于 `STATUS_DISABLE` 的精确 Campaign 创建计划。
- Product GMV Max Max Delivery Session 创建、预算/排期更新和停止。
- 已批准的控制请求可幂等物化独立的 `gmv_max_update` 草稿；物化不是发送授权。

## 安全门禁

- `ENABLE` 计划锁定当前日预算。发送前必须核验 Campaign 已停投、预算匹配、
  自动扩预算和促销日加价关闭，并验证已核验累计现金加目标日预算不超过本次
  计划上限。
- `DELETE` 与普通 `DISABLE` 分离。发送前确认 Campaign 已停投；官方回读必须
  返回精确目标和 `STATUS_DELETE`。
- Max Delivery 使用 `NO_BID`，只允许 Product GMV Max 的 Target ROI Campaign。
  创建计划必须显式给出预算、`planned_days`、开始/结束时间和累计现金上限。
  创建前回读 Campaign 和 Session，阻断同商品活动 Session；官方回读核对
  `NO_BID`、商品、预算、排期和 Session ID。
- Max Delivery 更新/停止只能绑定本次计划中的精确 Session ID。超时只回读，
  不重发。
- 数据库迁移 `052`/`053` 锁定计划与审批形状；真实写入计数仍不因能力上线而
  增加。

## 仍不开放

- 未经实时 schema 核验的额外 Campaign 字段更新。
- 任意工具透传、原始 `tool_execute`、无审批自动停投。
- 客服、财务、真实成本和利润。

## 当前结果

本地生命周期、迁移、CLI、预检、回读和回滚烟测通过；真实 TikTok 写入仍为 0。
官方 MCP URL 已由项目内客户端提供并可通过本地 CONNECT 桥到达；OAuth 已完成，
真实只读探针和报表调度成功。真实发送前仍须按实时 schema 复核。
