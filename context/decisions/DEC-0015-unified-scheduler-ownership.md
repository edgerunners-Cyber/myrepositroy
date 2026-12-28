---
id: DEC-0015
title: 统一调度运行时单所有权接管
status: accepted
created_at: 2026-12-28
decided_by: user
---

# 决定

SG 单店生产采集采用统一受控调度运行时。同一物理接口在任何时刻只能有一个
调度所有者，禁止 Windows 旧直接采集任务与统一运行时并行执行。

## 所有权边界

- 统一运行时独占 9 个固定只读任务：
  `tiktok-ads-sg.ads.account.read`、
  `tiktok-ads-sg.ads.entities.read`、
  `tiktok-ads-sg.ads.identity.read`、
  `tiktok-ads-sg.ads.report.read`、
  `tiktok-shop-sg.shop.after_sales.read`、
  `tiktok-shop-sg.shop.orders.read`、
  `tiktok-shop-sg.shop.packages.read`、
  `tiktok-shop-sg.shop.products.read`、
  `tiktok-shop-sg.shop.tracking.read`。
- `TikTokWmsMaintain15m` 继续独占 Boostware warehouses、inventory、orders、
  returns 的整组采集、映射、对账和工单生命周期。迁移前不得只拆出部分读取器。
- Shop returns 和 WMS packages 是派生任务，不独立调用 API，不进入执行器注册表。
- 客服会话、客服消息、合规读取和 Marketing API 读取继续保持目录门禁。

## 运行约束

- 生产入口 `TikTokControlPlaneWorker1m` 固定传入
  `--once --runtime-collectors`。不带该参数的命令仍只同步目录。
- 执行器只接受目录白名单任务，使用固定脚本和固定参数，并强制
  `external_writes = 0`。
- Worker 使用 PostgreSQL 租约和心跳续租控制所有权。默认不按租约长度推导
  执行超时；仅显式设置 `runTimeoutMs` 时启用超时。
- `outcome_unknown`、部分失败和回读冲突不得自动重试。人工重排必须使用
  `scheduling-platform:requeue` 留下只追加审计事件。

## 接管验收

- 接管时间：2026-12-28T11:17Z。
- 目录版本：`2026-12-28.2`。
- 目录 SHA-256：
  `67e3e9f95af58464bad0ed89e88eb1c2cf0216d779136b08a9d0ecd4d21f97ae`。
- 11 个旧直接采集任务保持 `Disabled`，`TikTokControlPlaneOperatorApi`
  保持运行。
- 9 个统一运行时任务执行成功，无 `outcome_unknown`，外部写入为 0。
- 19 个调度项初始归属为 9 个 `scheduled`、10 个 `blocked`、0 个运行中、
  0 个退避。健康快照仍强制 `active_schedule_catalogs = 1`、
  `schedule_external_write_runs = 0` 和 `invalid_running_schedules = 0`。

## 非目标

本轮不增加 TikTok 或仓库外部写入，不启用 Marketing API，不填写财务与真实
成本，不扩展到多店。仓库业务写、广告创建、启用、停投和预算调整继续受人工
精确审批、单次发送和官方回读约束。

## 后续续接

本决定记录的是 2026-12-28T11:17Z 首次接管时点。`2026-12-28.2`、19 个调度项
以及生产入口使用 `--runtime-collectors` 均属于当时事实，保留不改写。
Boostware 所有权迁移、双 Worker 运行入口和 `2026-12-28.3` 正式验收由
`DEC-0016` 与最新调度平台架构续接。
