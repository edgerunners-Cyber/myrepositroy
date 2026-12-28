---
id: TASK-P1A-002
title: SG 单店完成售后退款风险基线
status: completed
started_at: 2026-12-22T10:54:09Z
completed_at: 2026-12-22T10:59:01Z
priority: P1A
decision_files:
  - context/decisions/DEC-0001-single-store-boundary.md
  - context/decisions/DEC-0002-context-system.md
handoff_files:
  - context/handoffs/2026-12-22-p1a-candidates.md
  - context/handoffs/2026-12-22-p1a-completed-refunds.md
---

# 目标

只用当前 TikTok 平台数据，建立 SG 单店完成售后退款风险基线。该基线必须
与付款后取消风险分开命名、排序和解释。

# 范围

- 完成售后只认 `RETURN_OR_REFUND_REQUEST_COMPLETE`。
- 退款金额使用完成售后行自身金额。
- 分母使用已完成商业订单的商品行和商品金额。
- 不把财务退款扣减、取消状态、完成售后混成一个指标。
- 不推断成本、广告净消耗、银行到账或净利润。

# 验收

- 核对完成售后 167 条及按 `return_type` 的金额桥接。
- 输出 SKU 原始分子、分母和比值，不把行数叫件数。
- 固定最低样本门槛，分别给出完成退款金额和退款强度候选。
- 与 5 个付款后取消代理候选对照，但不合并排名。
- 报告断言全部通过并登记证据。

## 完成结果

- 报告 `EV-SG-P1A-COMPLETED-REFUNDS-001` 已生成并登记。
- 339 项断言全部通过，总耗时约 219 ms，语句超时 15,000 ms。
- 完成售后 167 条：`REFUND` 65，`RETURN_AND_REFUND` 102。
- 退款行 185 行，全部匹配完成商业销售行；无未匹配行。
- 退款商品小计 `1,223,178` minor；退款金额 `1,231,338` minor。
- 涉及 102 个 SKU；170 个 SKU 售后分配计数比 167 条唯一售后多 3，
  原因是跨 SKU 售后被分配到多个 SKU。唯一售后总数仍为 167。
- 固定门槛：完成商业订单至少 30、完成售后至少 3、退款行全部匹配。
- 12 个 SKU 达到门槛；金额组和强度组分别取前 5。
- 旧 5 个财务取消代理候选均未进入新组；完成售后数依次为
  0、0、0、0、1，两类风险必须分开。

## 候选结果

完成退款商品小计前 5：

1. `rxtnew3+3`：`82,971` minor，9 条完成售后。
2. `rxtnew2+2`：`61,836` minor，9 条。
3. `Amedeefss3`：`54,024` minor，5 条。
4. `laohu6`：`50,699` minor，3 条。
5. `JadeLady1-58`：`41,590` minor，5 条。

退款商品价值强度前 5：

1. `JadeLady1-58`：13.80%。
2. `DrLzise002`（`1729551482759644304`）：5.49%。
3. `UVfs1`：4.45%。
4. `laohu6`：3.74%。
5. `rxtnew3+3`：1.60%。

强度是历史分子除以历史分母的描述性占比，不是同队列退款率。最低样本
SKU 只有 35 个完成商业订单，扩大到因果或概率结论前必须补队列验证。
