---
id: DEC-0027
title: 商品链接优化按 7 天窗口监测、保留 30 天并无效果重优化
status: accepted
created_at: 2026-12-31
decided_by: user
---

# 决定

每个已发布链接优化实验按以下规则监测：

- `D0` 基线使用官方页面上线日前 7 个完整 SGT 自然日。
- 上线后的效果窗口从次日开始累计，检查点为 `D+7/D+14/D+21/D+30`。
- 每个窗口结束后等待 1 个 SGT 日报沉淀日，再读取官方商品表现。
- improved 结果继续保留，至少观察至 D+30；D+14/D+21 只采集数据，不因短期
  波动提前重写。
- no_effect 或 worse 关闭当前实验，并用新 `round_id`、最新官方爆款蓝图重新
  优化。
- inconclusive、样本不足、部分数据、币种不一致或退款护栏不可用时不能判定
  无效果，继续保持监控。

# 官方指标

只使用 TikTok Shop 官方商品表现接口
`/analytics/202611/shop_products/performance`：

- `product_impressions`
- `product_clicks`
- `add_cart_count`
- `orders`
- `gmv`
- `refunds`
- `ctr`、`click_order_rate`、`add_cart_rate`

接口不提供 `page_views`，不得用其他字段冒充。所有金额按 LOCAL 币种保存，
币种不一致时结论为 inconclusive。

# 判定规则

- 基线 7 天和当前窗口合并曝光少于 100：inconclusive。
- 当前日均 GMV 较基线提升至少 10%，或日均点击和加购均提升至少 20% 且日均
  GMV 降幅不超过 5%：improved。
- 当前日均 GMV 下降至少 20%、日均订单下降至少 30%，或退款率上升至少
  10 个百分点：worse。
- GMV、订单日均变化均在 10% 内，点击和加购日均变化均在 15% 内，且退款
  护栏未恶化：no_effect。
- 其他混合信号：inconclusive，继续观察。

退款字段不可用时只能保留观察，不得用退款为零的假设判定 improved 或
no_effect。

# 调度与边界

- `TikTokProductOptimizationMonitorDaily` 每日 05:30（机器本地时区，当前为
  UTC+8）运行。
- 每日只读采集官方表现和商品状态，写入实验隔离的观测及追加式判定。
- D+7 起出现 no_effect/worse 时，自动关闭本实验并启动新一轮；新一轮仍只
  处理已关闭且结果为 no_effect/worse 的商品。
- 新轮继续遵守 DEC-0026 的轮次内蓝图冻结、轮次间重新取样、单次发送和官方
  回读，不自动重试外部写入或 `outcome_unknown`。
