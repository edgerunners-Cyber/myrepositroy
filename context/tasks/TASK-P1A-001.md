---
id: TASK-P1A-001
title: SG 单店高退款候选 SKU 基线
status: completed
completed_at: 2026-12-22T10:53:40Z
priority: P1A
decision_files:
  - context/decisions/DEC-0001-single-store-boundary.md
  - context/decisions/DEC-0002-context-system.md
handoff_files:
  - context/handoffs/2026-12-22-p1a-candidates.md
---

# 目标

为 5 个高财务退款扣减代理 SKU 建立可复核基线，帮助选择下一步经营
验证问题。

## 范围

复用诊断报告已选出的 5 个候选 SKU：

1. `BIOLAB-bbox99`：`1733116972911002768`
2. `Flyode-NW2-1`：`1732565377163691152`
3. `Amedeeplla 3`：`1732273009925588112`
4. `BIOLAB-Toner-3`：`1732406704984261776`
5. `BIOLAB-bbox169`：`1733113268818314384`

## 完成结果

- 候选直接复用诊断报告，未重算 703 个 SKU。
- 目标查询设置 15 秒语句超时。
- 总耗时约 0.90 秒；最慢单查询 108 毫秒。
- 报告 `EV-SG-P1A-CANDIDATES-001` 的 50 项断言全部通过。
- 前 4 个候选的财务退款扣减全部来自 `CANCELLED` 订单。
- 第 5 个候选 96.88% 的财务退款扣减来自 `CANCELLED` 订单。
- 完成退货数为 0、0、0、0、1。该组是付款后取消风险，不是高退货组。

- 不重算全部 SKU 筛选：完成。
- 查询范围先限定到 5 个候选：完成。
- 设置语句超时并记录耗时：完成。
- 候选基线通过断言并登记证据：完成。
- 成本、广告净消耗、银行到账、净利润保持 `NULL`：完成。

## 结论限制

财务退款扣减代理主要识别付款后取消，不识别完成退货。下一项应单独用
完成售后记录筛选 SKU，不能把本组称为“高退货商品”。
