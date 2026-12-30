# 库存对账新鲜度策略

更新时间：2026-12-30

## 问题

旧对账对所有来源统一使用 30 分钟新鲜度，并只比较记录自身 `fetched_at`。
未变化记录不会刷新观测时间，每日 TikTok SKU 采集与 WMS 增量同步因此被误判为
`source_stale`。

## 现行策略

- 默认新鲜度使用调度目录中该来源任务的 `maximumAgeMinutes`，并读取最近成功
  水位 `last_success_at`。
- TikTok 商品 SKU：目录 SLA 4320 分钟，任务周期 1440 分钟。
- Boostware 维护：目录 SLA 60 分钟，任务周期 15 分钟。
- 妙手仓库核心：目录 SLA 240 分钟，任务周期 60 分钟。
- 若显式传入 `--max-age-minutes`，该值覆盖目录 SLA，保留严格人工核查能力。
- 若没有成功水位，回退到记录 `fetched_at`，不把“未知”当新鲜。
- 输出包含 `source_freshness`，记录 task、水位、SLA、basis 与 stale。

## 实测结果

2026-12-30 重启后：

- 妙手对账 run `cc7b596d-ce58-4579-bb20-3e9d3e2700af`：共同源均不 stale；
  77 映射、2 权威；剩余 41 quantity mismatch、11 warehouse-scope mismatch。
- Boostware 对账 run `7df89b47-905c-4022-8a4a-e51c2757ac9e`：共同源均不 stale；
  0 映射、1 权威；466 条 SKU 提案仍待人工审阅。
- 两家对账均不自动调平，业务差异保持可追溯。

原始报告：`reports/inventory-reconciliation-fresh-v1.json`。
