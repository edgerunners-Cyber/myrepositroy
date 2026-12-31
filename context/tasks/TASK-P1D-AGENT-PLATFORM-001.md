---
id: TASK-P1D-AGENT-PLATFORM-001
title: Agent 总控、模块主管、维护与长稳
status: engineering-verified
started_at: 2026-12-31T01:00:00Z
priority: P1D-engineering
---

# 目标

把 Agent 从登记角色补成可执行、可监督、可修复且能长期运行的受控运行层。

# 已完成

- 确定性 Capability Agent 使用目录绑定、固定 handler、单次运行和零外部写入。
- `sg-chief-orchestrator` 汇总每轮控制面状态并分派模块主管。
- 11 个平台模块各有固定主管，仅在异常时触发。
- `sg-maintenance-agent` 只执行登记的内部普通修复一次并验证后置条件。
- Capability run 使用租约令牌、心跳、最大运行时限和过期回收。
- Agent Worker 每轮先回收过期租约；控制面 Worker 取得独占锁后回收孤儿运行。
- 控制面健康 v8 和可观测目录 `2026-12-31.1` 暴露 Agent capability 运行风险。
- 多店授权脚本按 Shop ID 保存 Token，不再覆盖已有区域主 Token。

# 长稳验证

- 600 秒隔离 PostgreSQL 压测：5,492 轮、21,968 次正常运行。
- 正常运行失败 0、残留 running 0、外部写入 0。
- 租约过期回收 1 次，迟到完成被拒绝，`attempt_count` 保持 1。
- p95 9.321 ms，峰值 RSS 116.2 MB，临时数据库清理后剩余 0。
- `verify:release` 通过 740 项测试，739 通过、1 项 PostgreSQL 集成跳过。

# 边界

外部写、审批、凭据读取和未知结果仍不交给自由 Agent。普通修复失败会升级人工，
不会自动重放外部动作。
