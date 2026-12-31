---
id: KB-LOCAL-004
title: AI 广告分析决策层
source_type: verified-local-implementation
verified_at: 2026-12-31
review_by: 2027-01-28
confidence: high-for-current-code
scope: workbench Ads AI analysis and automation
status: verified
---

# 边界

- 模型复用现有隐藏 DPAPI 中的 DeepSeek credential；密钥不进入代码、返回对象、数据库或日志。
- 输入只含白名单广告计划、官方监控指标、日报、执行状态和审批指令。
- 输出必须通过严格 JSON schema；未知字段、凭据字段、无审批动作或越现金上限建议会阻断。
- AI 不能直接外写。`increase_budget`、`decrease_budget`、`set_target_roas`、
  `stop_campaign` 只能生成新的 draft 精确计划，再进入人工审批。
- `refresh_creative`、`check_tracking`、`observe`、`hold` 只记录建议。
- 报表 cost/ROI 不是现金或利润；现金未核验时不得声称正现金回报或保本 ROAS。

# 决策枚举

```text
observe
hold
increase_budget
decrease_budget
set_target_roas
stop_campaign
refresh_creative
check_tracking
```

# 持久化

- `ad_workflow.ai_analysis` 保存模型、输入/提示词/输出 SHA-256、决策、置信度、
  摘要、完整结构化分析和错误码。
- `ad_workflow.plan_automation` 保存 AI 开关、最近 AI 业务日、失败次数、
  下次分析时间和最近决策摘要。
- 同一计划同一业务日 AI 分析幂等；失败按指数退避重试。

# 验证

- 定向测试覆盖严格 JSON、无审批动作阻断、预算越现金上限阻断、AI 失败审计、
  同日幂等、AI 建议只生成 draft 计划。
- 2026-12-31 真实 DeepSeek 只读冒烟：合成计划首日 ROI 2.81、目标 2.2，
  现金证据缺失且审批要求观察三天，模型返回 `observe`、置信度 0.86，
  `externalWrites=0`。
