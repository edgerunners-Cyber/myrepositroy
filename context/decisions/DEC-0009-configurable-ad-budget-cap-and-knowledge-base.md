---
id: DEC-0009
title: 广告预算按计划配置与知识库优先
status: accepted
created_at: 2026-12-28
decided_by: user
supersedes_scope_only:
  - DEC-0007-fixed-USD-50-default
---

# 决定

`USD 50` 是用户此前随意给出的测试金额，不是全局默认。`USD 30` 或其他金额也一样：
每个广告计划必须显式填写、审批并锁定本次金额。

## 预算与审批

- `daily_budget_minor`、`planned_days`、`cash_cap_minor` 由每个计划单独提供。
- `approved_cap_minor` 必须大于等于本次 `cash_cap_minor`。
- 创建前必须满足 `daily_budget_minor × planned_days <= cash_cap_minor`。
- 不设置应用层全局金额默认值或统一最高金额。
- 金额必须为正安全整数最小单位。
- 自动扩预算和促销日加价默认关闭。
- 后续调预算、Creative Boost 调预算继续受本次计划和审批边界约束。
- 内部 `cash_cap_minor` 是审批与停投门禁，不是 TikTok 保证的 Campaign 累计现金硬上限。

`DEC-0007` 的 USD 50 只保留为历史测试场景。`DEC-0008` 的官方工具边界继续有效。
历史迁移 `018` 至 `022` 不改写；新增迁移 `023` 移除四个旧应用上限约束，只要求金额为正。

## 当前能力结论

当前足以跑受控最小闭环：创建 Product GMV Max Campaign、只读监控、调整日预算和目标
ROI、`DISABLE` 停投，以及独立 Creative Boost Session 创建、调预算、删除。

当前未开放 Campaign `ENABLE`、`DELETE`、Max Delivery、更多 Campaign 配置字段更新或
任意工具透传。因此不能宣称已经覆盖完整官方广告生命周期。

## 知识库优先

广告操作、配置、错误、指标口径和能力问题按固定顺序处理：

1. 先查 `knowledge/index.md` 与相关原子条目。
2. 缺失、冲突、过期或实时不一致时查官方 MCP schema 与官方文档。
3. 官方仍无答案才查外部资料。
4. 验证后的结论回写知识库，写明证据、来源和验证时间。

官方来源高于项目结论、本地实现和外部资料。实时响应与书面资料冲突时保留冲突并复核，
不得静默选边。

## 本地实施

- `lib/tiktok-ads-workflow.mjs` 与 CLI 使用动态计划上限。
- 迁移 `023_configurable_ads_cap.sql` 已应用。
- `knowledge/` 保存 12 条官方原子知识、1 条本地能力矩阵和 1 份单店投放 Playbook。
- 冻结的 `SG-AD-PILOT-001` 仍保留历史 SGD/S$50 合同；它不是新计划默认，也不是当前
  `ads:workflow` 的金额来源。

