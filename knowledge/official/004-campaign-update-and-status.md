---
id: KB-OFF-004
title: Campaign 更新、恢复、停投与永久删除
source_type: official-mcp-schema
source_tool:
  - campaign_gmv_max_update
  - campaign_gmv_max_status_update
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: Product GMV Max Campaign lifecycle
status: active
---

# 官方状态动作

`campaign_gmv_max_status_update` 的实时 schema 暴露：

- `DISABLE`：停止或暂停投放，保留实体。
- `ENABLE`：启用投放。
- `DELETE`：永久删除。

`DELETE` 不可恢复，不能作为普通停投。普通停投只用 `DISABLE`。

## 更新能力

`campaign_gmv_max_update` 是官方调参入口。当前本项目只白名单并验证了：

- 调整 Campaign 日预算。
- 调整 Target ROI。

真实 schema 可能还暴露其他更新字段，不能据本地支持推断为全部未支持或全部已支持。使用任何新字段前必须逐项读取实时 schema、补本地验证与审批规则。

## 写入器必须满足

- 写入对象绑定已官方回读的精确 Campaign ID。
- 发送内容绑定已冻结计划及计划 SHA-256。
- 审批明确列出本次允许的工具和边界。
- 发送前校验本次计划现金上限；调整预算后，已核验累计现金加目标日预算不得越线。
- 单次发送台账和幂等键持久化。
- 超时只回读，不盲目重发。
- 写入后用官方查询回读并核对实体字段。

## 本地白名单

- 已开放：Campaign 日预算/Target ROI 更新、`DISABLE`。
- 未开放：普通 Campaign `ENABLE`、`DELETE`、商品和视频等额外字段更新。
- 未开放项不得通过通用透传或原始工具执行绕过。

