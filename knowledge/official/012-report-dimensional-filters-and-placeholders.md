---
id: KB-OFF-012
title: 报表维度过滤、零值占位与账户时区
source_type: official-mcp-schema
source_tool: gmv_max_report_get
retrieved_at: 2026-12-25
verified_at: 2026-12-25
review_by: 2027-01-24
confidence: high
scope: gmv_max_report_get request and response semantics
status: active
---

# 层级过滤

实时 schema 对部分维度组合有强制要求：

| 目标维度 | 必需上下文 |
|---|---|
| `item_id` | 同时传 `campaign_ids` 和 `item_group_ids` |
| `item_group_id` | 传 `campaign_ids` |
| `stat_time_day` | 不能单独作为维度使用，需带有效实体或报告层级上下文 |

这些是已核验示例，不代表其他维度没有规则。每次新增报告组合前必须读实时 schema 并跑只读验证。

## 零值占位

- 非投放 Campaign 可能返回全零占位行。
- `cost = 0` 时，`roi` 可能返回 `0.00`。
- 这种 `0.00` 是占位，不是有效经营表现。
- 有行不等于有投放，有零值不等于结论为失败。

分析层应保留原始响应，并在明细层标记：

- 是否有真实投放。
- 成本是否大于零。
- 指标是否为占位。
- 是否可进入分母计算。

## 日期

- 官方报表日期按广告账户时区。
- 完整日判断必须使用广告账户时区。
- 不能用运行服务器本地日期截断官方日。
- 跨时区的开投、停投、调参必须记录 UTC 时间和账户业务日。

## 响应版本

- 保存响应哈希。
- 重复响应幂等。
- 变化响应新增快照，保留旧版本。
- 报表迟到修订时重新计算派生层，但不得覆盖原始证据。
- 报表 `cost` 与现金需分别建模。

