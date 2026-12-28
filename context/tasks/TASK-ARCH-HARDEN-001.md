---
id: TASK-ARCH-HARDEN-001
title: SG 单店 A1 数据中台架构加固与发布门禁
status: completed
started_at: 2026-12-28T08:30:00Z
completed_at: 2026-12-28T10:00:00Z
priority: P1-architecture
decision_files:
  - context/decisions/DEC-0010-agent-worker-delegation.md
  - context/decisions/DEC-0011-authoritative-full-snapshot-fail-closed.md
  - context/decisions/DEC-0012-customer-service-a1-metadata-boundary.md
  - context/decisions/DEC-0013-parquet-immutable-publication-and-retention.md
handoff_files:
  - context/handoffs/2026-12-28-architecture-hardening.md
---

# 目标

在只读边界和真实外部写入为零的前提下，加固 SG 单店 A1 数据维护、完整快照对账、
客服敏感数据隔离、Parquet 发布生命周期以及控制面运行审计，并完成测试、实库迁移、
证据更新和发布。

# 范围

- A1 双 advisory lock、锁竞争跳过和解锁失败安全处理。
- products / skus / inventory 权威完整快照与消失、重现版本证据。
- 客服会话和消息的字段白名单、脱敏哈希和 append-only 版本。
- Parquet staging、验证、不可变发布、数据库登记、权威指针、状态和保守清理。
- 控制面 worker 持久化运行日志、阶段耗时和安全错误摘要。
- 官方知识库、上下文、测试、迁移、定时任务与发布门禁。

# 验收

- partial、空集、身份不完整和采集失败快照不得证明删除。
- 客服数据不得持久化正文、附件、买家 PII、凭据或未知字段。
- Parquet 失败关闭、实际字节校验、未注册目录告警、财务域隔离和 dry-run 保留策略
  均有自动化测试。
- 迁移 `041/045/046/048/049/050` 可在正式库重复应用。
- 单元、契约、回归、生命周期、上下文和实库只读检查通过；缺失隔离测试库时只能
  明确记为环境 SKIP，不得记作通过。
- 真实 TikTok 写入、广告预算调整、启停和广告花费保持 `0`。

# 当前状态

代码、迁移、测试、上下文与验证已完成。客服两条流仍因官方 `TIKTOK_API_105005`
缺少 access scope 保持 `never`，这是外部权限阻塞，不属于本地实现失败。
