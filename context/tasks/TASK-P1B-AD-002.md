---
id: TASK-P1B-AD-002
title: SG 单店 GMV Max 广告投放全流程控制工具
status: active
started_at: 2026-12-25T09:20:31Z
priority: P1B-control
decision_files:
  - context/decisions/DEC-0008-gmv-max-controlled-live-tools.md
  - context/decisions/DEC-0009-configurable-ad-budget-cap-and-knowledge-base.md
handoff_files:
  - context/handoffs/2026-12-28-ads-cap-and-knowledge.md
---

# 目标

建立 SG 单店 Product GMV Max 计划、知识库检索、预检、审批、幂等发送、超时回读、
监控、调参、`DISABLE` 停投和 Creative Boost 控制。金额按计划显式输入；
真实写入仅在用户确认精确计划后发生。

# 范围

- 控制链：`lib/tiktok-ads-workflow.mjs`、`lib/tiktok-ads-admin-client.mjs`、
  `lib/tiktok-ads-workflow-store.mjs`、迁移 `018`–`023`、`scripts/tiktok-ads-workflow.mjs`。
- 验收：`tests/tiktok-ads-workflow.test.mjs`、`scripts/smoke-tiktok-ads-workflow-postgres.mjs`。
- 只读投影：`lib/ops-console.mjs`、`reports/ops-console/index.html`、`tests/ops-console.test.mjs`。
- 知识库：`knowledge/`；规则入口：`AGENTS.md`。

# 验收

- 每计划显式设置 `daily_budget_minor`、`planned_days`、`cash_cap_minor`；审批覆盖
  `approved_cap_minor`。拒绝 `SGD/S$50`、错账户、超预算和自动扩预算；无全局 USD 50。
- `execute` 绑定精确计划与审批；无 `--prepare` 的 `stop` 拒绝；超时只回读。创建、
  调预算/Target ROI、`DISABLE`、报表与 Creative Boost 创建/调预算/删除走官方白名单并回读；
  写请求至多一次，回读失败待核验。
- `cost/net_cost` 不冒充现金消耗；报表仅调 `gmv_max_report_get`，缺精确绑定拒绝；
  内部现金门禁只建待审批 `DISABLE` 草稿。
- 知识库覆盖 GMV Max 资格、创建、调整/停投、预算、自动扩预算、Max Delivery、
  Creative Boost、报表、评估、错误和维度规则；官方冲突保留。
- PostgreSQL 烟测单事务回滚，正式库零残留，不写真实广告。

# 当前状态

工具至运维台投影已串接；迁移 `018`–`023` 已应用；动态计划金额生效；Creative Boost
烟测零残留。真实 TikTok 写入为 0。

2026-12-30 恢复复核：OAuth/MCP 连通性已恢复，Ads 报表调度最近运行成功且尝试数
归零；官方 MCP 只读目录实测 48 个工具；系统工程就绪门禁当前 SG 范围 8/8 通过。
真实写入仍需精确计划与独立审批。

