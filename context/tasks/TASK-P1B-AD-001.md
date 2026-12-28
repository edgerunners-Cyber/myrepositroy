---
id: TASK-P1B-AD-001
title: SG 单店广告技术小周期零花费准备
status: superseded
superseded_by: TASK-P1B-AD-002
superseded_at: 2026-12-28
started_at: 2026-12-22T11:18:00Z
priority: P1B-prep
decision_files:
  - context/decisions/DEC-0001-single-store-boundary.md
  - context/decisions/DEC-0002-context-system.md
  - context/decisions/DEC-0003-sg-ad-tech-pilot.md
handoff_files:
  - context/handoffs/2026-12-22-ad-pilot-preparation.md
---

# 目标

> 本任务已由当前 Product GMV Max 控制任务 `TASK-P1B-AD-002` 取代，仅保留历史轨迹。
> 其中单 SKU/Campaign/Ad 与固定 `S$50` 口径不再作为当前执行输入。

完成 Beauty with you（SG）单店广告技术小周期的零花费准备，建立创建与启用
两个独立确认门。当前只等待用户补人工事实和确认，不执行外部广告操作。

# 范围与硬限制

- 只做店铺 `8647084055408379024`，1 SKU、1 Campaign、1 Ad Group、1 Ad、
  1 Creative、1 Shop 购买目标。
- 授权现金上限 `S$50`；技术检查点 `S$25`，不追加预算。
- 首选 7 天；预算不允许时只用 `S$50` 内最长合法完整周期。
- 赠款、优惠券、补贴不得扩大现金上限；禁止自动续投、扩预算或扩店。
- 不计算真实利润、保本 ROAS或纯付费增量，也不解除 P1B 利润门禁。

# 验收

- 参数卡、标准广告日报契约、数据库事实表与最新视图可验证。
- 候选报告有独立哈希校验，历史候选不冒充人工资格核验。
- 暂停创建和最终启用两份审批记录保持 `pending`。
- 合法配置可通过；超预算、缺授权、启用暂停实体或审批哈希不匹配必须失败。
- 合成广告样本不能进入事实表。
- 上下文包、证据索引和任务预算审计通过。

# 当前状态

自动化和零花费准备已完成。等待用户提供 `MANUAL-INPUTS.md` 所列事实；
参数卡冻结后再进行门 A 明确确认。门 A 最多允许暂停创建和上传已批准素材。
回填平台 ID、重新冻结并重跑预检后，仍需用户单独确认门 B，才可启用投放。
