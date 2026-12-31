---
id: TASK-P1C-PRODUCT-OPTIMIZATION-ALL-001
title: 四店官方同类爆款全量商品链接优化
status: platform-review-in-progress
started_at: 2026-12-31T03:30:00Z
priority: P1C-engineering
decision_files:
  - context/decisions/DEC-0023-product-link-optimization-tool.md
  - context/decisions/DEC-0025-official-market-bestseller-optimization.md
  - context/decisions/DEC-0026-round-fresh-optimization-blueprints.md
  - context/decisions/DEC-0027-seven-day-product-optimization-monitoring.md
---

# 范围

用户指定四家店的当前全部 `ACTIVATE` 商品：

- Beauty with you `CNSGCBCPLLCV`：338
- Joyruqo Store `CNSGCBJMLLT8`：41
- JOYRUQO `SGSGLCFVLL93`：33
- Polaris Jewelry `SGSGLCJVLL6X`：241

合计 653 个。Thalassa Jewels 按用户要求排除。

# 已完成

- 官方 SG 7D 同类一级类目热销榜已验证，返回最多100个同类外部商品。
- DeepSeek 使用榜单结构和共享关键词，仅依据本品事实生成标题/描述候选。
- SG `12052666` 实测不支持 `search_terms`，正文请求已改为仅标题和描述。
- 原图片标签保留，违规/无事实数字/无来源词候选被拒绝。
- 每个商品独立精确计划、一人批准、单次发送、官方回读。
- 652 个商品被平台受理并进入只读审核跟踪。
- 1 个商品被平台硬阻断：`1731447933702997136`，现有万色东莞仓不支持该品类
  CN→SG，不自动修改库存/仓库。
- 每轮使用独立 `round_id`；同轮首次取得的官方榜单蓝图冻结，恢复执行不改图。
- 新轮重新读取官方榜单，并通过不可变快照、商品实验和追加式测量表隔离历史数据。
- 活跃实验、审核中商品、旧轮阻断/结果未知请求受到保护，不能在新轮自动重复写入。
- 只有实验关闭且结果为 `no_effect` 或 `worse` 的商品进入下一轮候选。
- 652 条历史审核已回填为实验：587 条 `monitoring`、65 条 `submitted`；
  587 个已发布商品全部取得完整 D0 七日前基线。
- 官方商品表现按店分页采集并写入 `core.commerce_entity_observation`；
  基线、D+7/D+14/D+21/D+30 判定按实验隔离并追加审计。
- `TikTokProductOptimizationMonitorDaily` 每日 05:30 运行；D+7 确认
  `no_effect`/`worse` 后关闭实验并自动用新 `round_id` 重新优化。

# 审核状态

审核记录共652条，审核 Worker 持续回读。当前 `pending` 与 `published` 数量按
真实表状态为准；不重发 `partial_edit`。

# 后续

- 保持审核 Worker 运行，直到652条全部进入 `published` 或 `rejected/expired`。
- 真正生效时间以官方页面值与新文案完全一致为准，7天效果监测从该时间开始。
- 独立决定是否更改仓库后处理被阻断的1个商品，不能混入文案优化。
- 当前最早 D+7 判定时间为 2027-01-09 05:30（UTC+8）；之前只采集，不重写。
- 新发布商品进入 `monitoring` 后由次日任务补齐其 D0 基线。
