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
```

- 数据中台保存权威数据、质量、新鲜度和异常信号。
- 业务中台创建业务卡、审批材料和内部维护任务。
- 智能编排层发布版本化策略和知识复核提案，不直接执行外部动作。
- 工具工厂只执行已批准精确计划，最多发送一次并回读官方结果。
- 运维平台处理只读恢复和人工升级。
- 业务 worker 自动到期审批只取消审批并阻断业务卡，不批准、不派发、不重试。
- 业务审计 metadata 只接受 4 KiB 内安全 JSON，不保存凭据、URL、`@` 或
  Signature/Token/Bearer 文本。

## 硬边界

- 模型或 Agent 不能绕过人工审批、计划 SHA-256、金额门禁和单次发送。
- 知识复核只提案，不自动改知识文件。
- `outcome_unknown`、回读冲突和部分失败不自动重发。
- 财务、仓库写入和多店能力尚未开放。
