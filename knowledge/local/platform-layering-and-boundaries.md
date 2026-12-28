---
id: KB-LOCAL-002
title: 平台分层与智能编排边界
source_type: verified-local-implementation
verified_at: 2026-12-28
review_by: 2027-01-27
confidence: high-for-current-code
scope: tiktok-shop-data-platform platform architecture
status: verified
---

# 平台分层

```text
数据中台 -> 业务中台 -> 智能编排 -> 工具工厂 -> 官方回读
来源平台 / 调度平台 / Agent 平台 / 人工协作平台 / 可观测平台
```

- 数据中台保存权威数据、质量、新鲜度和异常信号。
- 业务中台创建业务卡、审批材料和内部维护任务。
- 智能编排层发布版本化策略和知识复核提案，不直接执行外部动作。
- 工具工厂只执行已批准精确计划，最多发送一次并回读官方结果。
- 运维平台处理只读恢复和人工升级。
- 来源、调度和 Agent 平台只登记目录、边界与运行记录；当前不拥有外部写权。
- 人工协作平台只投影内部待办和内部拉取路由，不拥有审批、派单或外部通知权。
- 可观测平台只读现有平台表并追加内部健康快照，外部写恒为 0。
- 业务 worker 自动到期审批只取消审批并阻断业务卡，不批准、不派发、不重试。
- 业务审计 metadata 只接受 4 KiB 内安全 JSON，不保存凭据、URL、`@` 或
  Signature/Token/Bearer 文本。

## 硬边界

- 模型或 Agent 不能绕过人工审批、计划 SHA-256、金额门禁和单次发送。
- 知识复核只提案，不自动改知识文件。
- `outcome_unknown`、回读冲突和部分失败不自动重发。
- 财务、仓库写入和多店能力尚未开放。
- 调度平台尚未实现 lease、到期触发、退避重试、依赖执行或统一执行器。
- 所有平台当前只覆盖 SG 单店 `8647084055408379024`。
