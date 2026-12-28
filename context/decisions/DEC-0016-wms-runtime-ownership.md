---
id: DEC-0016
title: Boostware 整组生命周期迁入统一调度运行时
status: accepted
created_at: 2026-12-28
decided_by: user
---

# 决定

Boostware 的采集、映射、对账、健康检查和工单同步作为一个完整生命周期迁入
统一调度运行时。物理所有权只能有一个；禁止 Windows 旧任务和统一运行时
同时执行 WMS 维护。

## 唯一物理任务

- 任务 ID：`boostware-sg.wms.maintenance.read`。
- 执行模式：`collector`，状态 `enabled`。
- 周期：15 分钟；最大数据年龄 60 分钟；UTC；`singleton`。
- 固定命令：
  `scripts/maintain-wms.mjs --trigger=scheduled-runtime`。
- 固定顺序：仓库数据采集 -> SKU/订单/包裹精确映射提案 -> 连接覆盖 ->
  对账 -> 健康检查 -> 工单同步。
- `external_writes = 0`；仓库写入、面单下载、批量批准继续禁用。

以下目录项是派生结果，`executionMode = "derived"`、`state = "planned"`，
依赖且只依赖 `boostware-sg.wms.maintenance.read`，不进入执行器注册表：

- `boostware-sg.wms.warehouses.read`
- `boostware-sg.wms.orders.read`
- `boostware-sg.wms.packages.read`
- `boostware-sg.wms.inventory.read`
- `boostware-sg.wms.returns.read`

禁止把上述读取器绑定为独立物理任务。独立执行会绕过整组事务顺序，并可能与
旧维护任务并发写同一 WMS 业务表。

## 目录契约

- 源目录版本：`2026-12-28.3`。
- 源目录 SHA-256：
  `0ff0d03e6f4272a404f49e2af1495cb585cab0ef7098fab447aab94c24c65fab`。
- 调度目录版本：`2026-12-28.3`。
- 调度目录 SHA-256：
  `31723848080784dc9054458f0cf329af867e1e61c802ec4f3f39b05fff4b1dcc`。
- 调度目录共 20 项：10 个 `enabled` 物理任务、2 个 `blocked`、8 个
  `planned`。
- WMS 只有 1 个物理任务；5 个 WMS 读取项均为派生项。

## 生产切换门禁

代码和目录准备好不等于生产所有权已经切换。切换必须按以下顺序执行：

1. 备份并核对自动发布、控制面 Worker、旧 WMS 维护任务三个 Windows 计划
   任务定义和当前状态。
2. 停用自动发布，防止切换中发布未完成验证的版本。
3. 停用 `TikTokControlPlaneWorker1m`，阻止统一运行时领取任务。
4. 停用 `TikTokWmsMaintain15m`，保留任务定义供审计和受控回退。
5. 确认没有仍运行的 `scripts/maintain-wms.mjs` 进程或有效 WMS 租约。
6. 发布 `2026-12-28.3` 源目录与调度目录，核对两个 SHA-256。
7. 确认调度目录中 WMS 只有一个 `enabled` 物理任务，且执行器白名单包含
   `boostware-sg.wms.maintenance.read`。
8. 执行一轮统一运行时维护。必须记录维护运行 ID、开始/结束时间、状态、
   采集/映射/对账/健康/工单摘要和调度运行 ID。
9. 只有维护运行 `succeeded`、无重叠、无 `outcome_unknown`、无外部写入，
   才恢复控制面 Worker 和自动发布。
10. `TikTokWmsMaintain15m` 切换后保持 `Disabled`，不得重新设为自动运行。

最小验收条件：

```text
TikTokControlPlaneWorker1m = Ready/Running
TikTokSystemAutoPublish15m = Ready
TikTokWmsMaintain15m = Disabled
active_source_catalog_version = 2026-12-28.3
active_schedule_catalog_version = 2026-12-28.3
boostware-sg.wms.maintenance.read = enabled
WMS enabled physical task count = 1
maintenance status = succeeded
schedule overlap count = 0
schedule outcome_unknown count = 0
schedule external_write_runs = 0
```

任一项失败时，不恢复两个恢复项。先查明失败并保持旧任务停用，避免双写。

## 正式切换与周期验收

首次受控切换运行完成于 2026-12-28T11:33:46–11:36:17Z：

- 调度运行：`81ffa279-16a8-484c-a318-08209c5756b1`，任务
  `boostware-sg.wms.maintenance.read`，状态 `succeeded`，外部写 0。
- WMS 维护运行：`c235d8cf-fcca-4a94-9a76-70310fdcae1c`，状态 `succeeded`，
  耗时 146,644 毫秒。

随后 Windows 自动调度周期于 2026-12-28T11:49–11:52Z 再次执行成功：

- 调度运行：`37792d15-f685-4a34-89d2-dfa21faf7b46`，任务
  `boostware-sg.wms.maintenance.read`，状态 `succeeded`，开始
  `2026-12-28T11:49:12.796Z`，完成 `2026-12-28T11:52:07.380Z`，外部写 0。
- WMS 维护运行：`e6988fc8-74d2-4246-854d-e0bda07dfed7`，触发源
  `scheduled-runtime`，状态 `succeeded`，耗时 169,673 毫秒；采集快照 6、
  明细刷新 76、失败 0，映射/连接覆盖及 5 类对账成功，健康发现 0，工单变化 0。
- 运行期间没有第二个 `maintain-wms.mjs` 进程；结束后无残留 WMS 进程、
  `outcome_unknown = 0`、重叠运行 0、外部写入 0。
- `TikTokWmsMaintain15m` 保持 `Disabled`；`2026-12-28.3` 源目录与调度目录
  均只有一个活动版本，SHA-256 与目录契约一致。
- 最终计划任务验收：`TikTokControlPlaneWorker1m = Ready`、
  `TikTokSchedulingRuntime1m = Ready`、`TikTokWmsMaintain15m = Disabled`。

`TikTokSystemAutoPublish15m` 只在最终全量验证、提交和推送完成后恢复为
`Ready`；WMS 旧入口不得恢复自动运行。

## 回退

回退也必须遵守单所有权。只有确认统一运行时已停用且没有有效 WMS 任务租约后，
才允许重新启用 `TikTokWmsMaintain15m`。禁止通过同时启用新旧任务缩短切换
或回退时间。

## 非目标

本决定不增加 WMS 或 TikTok 外部写入，不启用仓库业务修改、面单下载、批量批准，
不启用 Marketing API、客服缺失 scope、财务或真实成本，也不扩展多店。
