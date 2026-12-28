---
id: TASK-ARCH-INTELLIGENCE-001
title: 智能编排层与跨平台治理加固
status: completed
started_at: 2026-12-28T10:10:00Z
priority: P1-architecture
decision_files:
  - context/decisions/DEC-0014-versioned-intelligence-orchestration.md
handoff_files:
  - context/handoffs/2026-12-28-intelligence-platform.md
---

# 目标

在现有数据中台、业务中台、工具工厂和运维平台之上增加版本化智能编排层，
完成知识复核、策略发布、控制面接入、数据库不变量、测试和运维入口。

# 范围

- 版本化策略目录及安全边界校验。
- 知识库有效期、证据、重复 ID 和格式扫描。
- 提案队列、人工决定、终态保护和 append-only 审计。
- 控制面 worker 接入、健康快照 v3 和运行阶段观测。
- 迁移注册、实库冒烟、控制面验证和架构文档。

# 验收

- 策略同版本不同内容失败；外部写策略不安全配置失败。
- Worker 重复运行幂等，外部写为 0，知识文件修改为 0。
- 知识提案终态不可变，审批原因不落原文。
- 前序阶段失败时智能治理和健康快照仍可运行，失败会降低控制面运行状态。
- 迁移重复应用通过，活动策略唯一且发布记录不可篡改。
- 未执行真实 TikTok 写操作、广告预算调整或花费。

# 当前状态

已完成并验证：

- 全量测试：345 项，344 通过、0 失败、1 项按环境跳过；跳过项已由临时
  PostgreSQL 集成入口单独执行并通过 11/11。
- `control-plane:smoke` 通过：临时库创建、重复迁移、worker 幂等和清理全部成功。
- `control-plane:integration:postgres` 通过：63 个迁移、11 项真实 PostgreSQL
  控制面验收、临时库清理全部成功。
- `control-plane:verify`、`context:audit`、`parquet:verify` 全部通过。
- 真实 TikTok/WMS 写入、预算调整和广告花费均为 0。
