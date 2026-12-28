---
id: TASK-P1A-004
title: SG 单店最近 90 天完成退款快筛
status: completed
started_at: 2026-12-22T11:02:41Z
completed_at: 2026-12-22T11:04:30Z
priority: P1A
decision_files:
  - context/decisions/DEC-0001-single-store-boundary.md
  - context/decisions/DEC-0002-context-system.md
handoff_files:
  - context/handoffs/2026-12-22-p1a-recent-refund-screen.md
---

# 目标

在已完成退款风险基线后，只筛查订单数据水位前最近 90 天完成的售后，判断
是否存在值得进入最小经营动作验证的当前 SKU。

# 范围

- 时间窗以订单数据水位 `2026-12-20T18:24:42Z` 为上界。
- 下界为该水位前 90 天，不包含更早记录。
- 只查完成售后和退款行，不扫描取消订单、财务交易或原始载荷。
- 按 `sku_id` 输出时间窗 0–30 天和 31–90 天、类型、原因、退款行和金额。

# 验收

- 总完成售后与 `EV-SG-P1A-COMPLETED-REFUNDS-001` 的 167 条桥接。
- 最近窗口的订单、售后、退款行和金额可桥接。
- 区分唯一完成售后与跨 SKU 分配计数。
- 语句超时、查询耗时和断言结果写入报告。
- 报告通过后登记证据；窗口没有足够样本时明确停止当前干预。

## 完成结果

- 报告 `EV-SG-P1A-RECENT-REFUND-SCREEN-001` 已生成并登记。
- 64 项断言全部通过，总耗时约 80 ms；五条查询为 3/5/4/1/2 ms。
- 全部 167 条完成售后、185 个退款行、两种金额及 170 个 SKU 分配均与
  `EV-SG-P1A-COMPLETED-REFUNDS-001` 桥接。
- 最近 90 天有 8 条唯一完成售后、8 个订单、8 个退款行和 8 个 SKU
  分配；无跨 SKU 重复分配。退款商品小计 `42,637` minor，退款金额
  `42,847` minor。
- 0–30 天 1 条、`6,873` minor；31–90 天 7 条、`35,764` minor。
- 最近窗口全部为 `RETURN_AND_REFUND`：不再需要 6 条、缺陷 1 条、
  错发商品 1 条。
- 8 个 SKU 各仅 1 条完成售后和 1 个订单，全部低于“至少 3 条且至少
  3 个订单”的退款样本线；没有候选 SKU。
- 当前结论：停止退款经营干预验证，不进入动作验证，不把单条记录解释为
  退款率或根因。
