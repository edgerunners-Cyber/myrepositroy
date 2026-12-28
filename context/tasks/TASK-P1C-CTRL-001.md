---
id: TASK-P1C-CTRL-001
title: 控制面分派幂等、队列公平与撤销拦截硬化
status: completed
started_at: 2026-12-28T07:00:00Z
completed_at: 2026-12-28T07:25:10Z
priority: P1C-control
decision_files:
  - context/decisions/DEC-0010-agent-worker-delegation.md
handoff_files:
  - context/handoffs/2026-12-28-control-plane-dispatch-hardening.md
---

# 目标

在真实外部写入继续保持零的前提下，修复业务中台到工具工厂分派的重复占用、重复
投递、映射撤销后仍可能写入及已领取任务无法记录拦截的问题。

# 范围

- `business_platform.dispatch_outbox` 领取与消费状态。
- `tool-factory/service.mjs` 的入箱、领取、发送前映射校验和结果回执。
- `business-platform/service.mjs` 对本地 `blocked` 执行结果的接收。
- 迁移 `tool-factory/005`、`business-platform/006` 及控制面检查脚本。
- 隔离 PostgreSQL 集成测试、无数据库契约测试和正式库只读验收。

# 验收

- 工具工厂领取后推进 `dispatch_outbox.status`，保留最旧队列不会被反复占用。
- 同一 dispatch 重复投递幂等返回，不产生第二次外部发送。
- 映射撤销在入箱、领取、发送前均被检查；发送前拦截不调用 sender。
- 已领取但未发送的任务可记录 `outcome='blocked'`，保留本地 execution ID。
- 回读未知、失败和阻断状态不自动重试，真实外部写入次数为 0。
- 迁移可重复执行，契约测试、隔离 PostgreSQL 集成测试和正式库检查通过。

# 当前状态

实现与验收完成。控制面契约测试 `42/42`，隔离 PostgreSQL 集成测试 `11/11`，
正式库迁移和只读检查通过；正式库无 queued-with-inbox 残留。详见对应 handoff。
