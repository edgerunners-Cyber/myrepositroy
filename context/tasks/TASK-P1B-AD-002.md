---
id: TASK-P1B-AD-002
title: SG 单店 GMV Max 广告投放全流程控制工具
status: active
started_at: 2026-12-25T09:20:31Z
priority: P1B-control
decision_files:
  - context/decisions/DEC-0007-usd-ads-workflow-control.md
  - context/decisions/DEC-0008-gmv-max-controlled-live-tools.md
  - context/decisions/DEC-0009-configurable-ad-budget-cap-and-knowledge-base.md
handoff_files:
  - context/handoffs/2026-12-28-ads-cap-and-knowledge.md
---

# 目标

建立 SG 单店 Product GMV Max 计划、知识库检索、预检、审批、幂等发送、超时回读、
监控、调参、`DISABLE` 停投和 Creative Boost 独立控制。本次计划金额必须显式输入；
真实写入只在用户确认精确计划后受控发送。

# 范围

- 工作流、白名单、台账和 CLI：`lib/tiktok-ads-workflow.mjs`、
  `lib/tiktok-ads-admin-client.mjs`、`lib/tiktok-ads-workflow-store.mjs`、
  迁移 `018` 至 `023`、`scripts/tiktok-ads-workflow.mjs`。
- 验收：`tests/tiktok-ads-workflow.test.mjs`；PostgreSQL 烟测：
  `scripts/smoke-tiktok-ads-workflow-postgres.mjs`。
- 只读投影：`lib/ops-console.mjs`、`reports/ops-console/index.html`、
  `tests/ops-console.test.mjs`。
- 知识库：`knowledge/`；规则入口：`AGENTS.md`。

# 验收

- 每个计划单独设置正安全整数 `daily_budget_minor`、`planned_days` 和
  `cash_cap_minor`；审批显式设置覆盖本次计划的 `approved_cap_minor`。
- 拒绝 `SGD/S$50`、错账户、超本次预算和自动预算/促销日；无全局固定 USD 50。
- `execute` 绑定精确计划与审批，无 `--prepare` 的 `stop` 拒绝；超时只回读。
- 创建、日预算/Target ROI 调整、`DISABLE`、报表和 Creative Boost 创建/调预算/删除
  均走官方白名单工具并回读。
- 每计划对应写请求最多发送一次；回读失败待核验，不一致为未知。
- 报表 `cost/net_cost` 不充当现金消耗；仅调用 `gmv_max_report_get`，缺精确绑定拒绝。
- 内部现金门禁触达只建待审批 `DISABLE` 草稿，不自动停投。
- 知识库覆盖 Product GMV Max、资格、创建、调整/停投、预算、自动扩预算、Max Delivery、
  Creative Boost、报表、评估、错误和维度规则；官方冲突不静默覆盖。
- PostgreSQL 烟测单事务回滚，正式库零残留，不写真实广告。

# 当前状态

工具至运维台投影已串接；迁移 `018` 至 `023` 已应用；动态计划金额已生效。
PostgreSQL 烟测覆盖 Creative Boost 创建、调预算、删除且零残留。
工作流 47/47、运维台 12/12、旧试点 10/10 通过；上下文审计 0 错误，任务包均在
32 KiB 内。绑定报告已按当前官方记录重建并重登证据；真实 TikTok 写入为 0。

下一步只接用户确认的精确方案，不自动扩大真实操作范围。

