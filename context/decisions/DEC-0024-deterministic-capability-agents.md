---
id: DEC-0024
title: 提案 Agent 与确定性 Capability Agent 分层
status: accepted
created_at: 2026-12-31
decided_by: user
---

# 决定

Agent 平台同时支持两类角色，二者权限和审计完全隔离。

## 提案 Agent

保留原有 4 个提案 Agent：

- `sg-data-steward`
- `sg-business-analyst`
- `sg-operations-steward`
- `sg-knowledge-steward`

它们只能输出证据绑定提案，不能审批、派单、执行工具、外部写入或读取凭据。

## 确定性 Capability Agent

确定性任务分配给 Capability Agent。Capability Agent 不是自由 LLM Agent：

- 每个 Agent 只能执行目录登记的一组 capability。
- 每个 capability 绑定固定 handler，不允许模型临时选工具或拼命令。
- 每次执行最多一次，失败不自动重试。
- 只保存输入哈希、输出哈希、状态、错误码和 handler 引用，不把原始结果写入运行表。
- 无审批权、派单权、外部写权、凭据访问权和冻结计划修改权。
- handler 输出若声明非零外部写入，执行直接判失败。
- 涉及外部提交、审批、单次发送、回读的任务仍由工具工厂和业务审批层执行。

首期 3 个功能 Agent、9 个确定性 capability：

1. `sg-capability-data-agent`
   - 控制面健康快照。
   - 来源目录快照。
   - 调度目录快照。
2. `sg-capability-workflow-agent`
   - 上架规划 `listing.plan`。
   - TAP 规划 `tap.plan`。
   - 上架精确 payload 规划 `listing.payload`。
3. `sg-capability-optimization-agent`
   - 官方优化证据批量读取。
   - 商品优化提案批量构建。
   - 优化审核只读对账。

固定命令：

```text
npm run agent-capabilities
npm run agent-capability:run -- --agent=<id> --capability=<name> --input=<json>
```

首轮真实执行验证：`sg-capability-data-agent` 成功执行控制面健康快照，
`attempt_count=1`、`external_writes=0`。

## 总控 Agent 增补

新增第 4 个确定性 Capability Agent：`sg-chief-orchestrator`。它使用固定
capability `orchestration.cycle.supervise`，在控制面每轮健康快照后读取阶段
结果、执行结果、凭据守卫、优化审核和健康计数。

总控只做三件事：分类异常、生成确定性决策、分派已登记的只读 capability。
它不自动重试外部动作，不审批，不改冻结计划，不直接调用控制面 Worker，也不
持有外部派单、任意工具选择或凭据访问权。外部副作用失败和 `outcome_unknown`
必须升级人工安全审查。总控自身失败只把本轮标记为 critical，不覆盖或改写已
完成阶段的结果。

## 模块主管与维护 Agent 增补

为 11 个真实平台模块各登记一个确定性主管 Agent。模块正常时不运行；总控只
在出现异常信号时分派。模块主管只负责本模块归因、风险和升级，不跨模块操作。

新增单个维护型 Agent：`sg-maintenance-agent`，固定 capability 为
`maintenance.exception.repair`。它只修复登记范围内的普通内部异常，包括安全
目录 Worker 的一次重跑和内部结果回执重投。每次修复必须验证后置条件；无法
确认就升级。外部写重试、`outcome_unknown`、`failed_readback`、凭据失败、
映射阻塞和冻结范围永不交给维护 Agent。

## 运行稳定性增补

每个 capability run 使用独立租约令牌、心跳和到期时间。默认租约为 120 秒，
长 handler 每 30 秒续租。Agent Worker 每轮先回收过期运行并标记
`CAPABILITY_LEASE_EXPIRED`；尝试次数仍保持 1，不自动重放。过期后的迟到完成
必须被拒绝。

稳定性验收同时包含 Service 租约回收、Executor 长任务心跳、运行快照指标和
临时 PostgreSQL 隔离压测。压测必须检查残留 running、失败率、内存增长、延迟
分位数、外部写入、过期回收和临时库清理，不能用“Agent 已登记”代替运行稳定性。
