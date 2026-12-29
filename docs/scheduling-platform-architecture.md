# 调度平台架构

## 当前定位

调度平台已具备受控的统一调度运行时，包括目录发布、到期计算、PostgreSQL
租约互斥、心跳续租、依赖门禁、有限重试、重叠运行记录和人工重排审计。
运行时只执行目录白名单中的只读数据采集脚本，`external_writes` 始终为 0。

2026-12-28T11:17Z 已完成 SG 单店首次统一调度接管。生产执行随后拆成两个
独立计划任务：`TikTokControlPlaneWorker1m` 只使用 `--once` 执行快速控制面；
`TikTokSchedulingRuntime1m` 使用 `scripts/scheduling-runtime-worker.mjs --once`
执行统一租约调度和长采集。11 个旧直接采集任务保持 `Disabled`，不再与统一
运行时形成双所有者。

Boostware 的采集、映射、对账、健康检查和工单同步已按 `DEC-0016` 建模为
一个受控生命周期任务 `boostware-sg.wms.maintenance.read`。目录与执行器
迁移与生产切换均已完成；2026-12-28T11:49–11:52Z 的维护运行成功，
`TikTokWmsMaintain15m` 保持 `Disabled`，统一运行时是 WMS 唯一所有者。

## 任务目录

目录从 `source_platform.connector_catalog_release` 的只读 capability 派生。
当前目录版本为 `2026-12-29.4`，共 40 个任务：

- 14 个 `enabled` 物理采集任务：4 个 Ads、8 个 Shop、Boostware 整组维护和
  妙手仓库核心读取。
- 2 个 `blocked` 任务：TikTok 客服会话和消息，官方接口返回权限阻塞。
- 24 个 `planned` 任务：派生任务、待启用读取及尚未开放的数据源/字段能力。

目录状态与运行态分列。当前运行态为 14 个 `scheduled`、2 个 `blocked`、
24 个 `planned`、0 个运行中、0 个退避、0 个 `outcome_unknown`。2 个真实
阻塞均为客服权限；派生项和无权限/数据源门禁项保持 `planned`。24 小时滚动
失败计数保留历史恢复轨迹，不表示当前存在未恢复运行。

每个任务绑定 `connectorId`、`capabilityId`、`dataset`、UTC 周期、最大数据
年龄、`singleton` 重叠策略、指数退避和依赖关系。错过运行只记录缺口，不追赶；
任务目录和运行账本均不允许外部写入。

### 物理采集与派生任务所有权

物理采集必须只有一个所有者。派生任务不能独立调用 API，也不能单独执行：

- `tiktok-shop-sg.shop.returns.read` 派生自
  `tiktok-shop-sg.shop.after_sales.read`。
- `boostware-sg.wms.warehouses.read`、`boostware-sg.wms.orders.read`、
  `boostware-sg.wms.packages.read`、`boostware-sg.wms.inventory.read` 和
  `boostware-sg.wms.returns.read` 全部派生自
  `boostware-sg.wms.maintenance.read`。
- 妙手库存、商品和仓库读取项派生自
  `miaoshou-erp-sg.miaoshou.warehouse_core.read`。

派生任务在目录中为 `executionMode = "derived"`、`state = "planned"`，并通过
`dependsOn` 指向唯一物理采集任务。执行器注册表不包含任何派生任务，因此不会
发生双 API 调用或并发写同一业务表。派生任务均不能独立执行；每个 WMS
provider 只通过一个物理任务持有完整生命周期。

`tiktok-shop-sg.shop.compliance.read` 在取得官方数据源、字段契约和可靠采集
脚本前保持 `planned`，不会在运行时反复登记执行器缺失。

当前受控运行时执行器绑定 14 个物理只读任务，固定脚本、固定参数。
`boostware-sg.wms.maintenance.read` 固定执行
`scripts/maintain-wms.mjs --trigger=scheduled-runtime`。它按顺序完成仓库 API
采集、SKU/订单/包裹精确映射提案、连接覆盖、对账、健康检查和工单同步，不能
拆成多个独立采集器。妙手由 `miaoshou-erp-sg.miaoshou.warehouse_core.read`
统一执行自身 manifest 声明的只读数据集。

当前执行所有权固定为：

| 所有者 | 范围 | 约束 |
| --- | --- | --- |
| `TikTokSchedulingRuntime1m` | Ads、Shop、Boostware 整组维护与妙手仓库核心读取 | 调用统一调度运行时，持有 14 个固定只读执行器；禁止外部写入 |
| `TikTokControlPlaneWorker1m` | 快速控制面阶段与健康快照 | 只执行 `--once`；不运行长采集，不传 `--runtime-collectors` |
| `TikTokWmsMaintain15m` | Boostware 旧入口 | 生产切换后保持 `Disabled`，仅保留审计和受控回退定义，不得与运行时并行 |
| 物理任务派生层 | Shop/WMS 派生读取项 | 不独立调用 API，不进入执行器注册表 |
| 目录门禁项 | 客服、合规、Marketing API 及待启用读取 | 未达到数据源、权限或字段契约门禁 |

## 数据库边界

表位于 `scheduling_platform`：

- `task_catalog_release`：不可变任务目录版本。
- `task_run`：运行账本，强制 `external_writes = 0`。
- `task_schedule`：当前到期时间、租约、尝试次数和完成水位。
- `task_schedule_event`：只追加的人工重排审计事件。

数据库约束和触发器阻止以下绕过：目录篡改、运行绑定篡改、结束态回退、
运行中租约被直接替换、无审计事件把 `blocked` 或 `outcome_unknown` 改回
`scheduled`、删除账本或修改审计事件。

## 运行时语义

运行时的基本流程是：

```text
同步目录
  -> 回收过期租约
  -> 记录重叠运行
  -> 标记缺失执行器
  -> 原子领取到期任务（最多并发 4）
  -> 心跳续租并执行受控脚本
  -> 持久化终态、退避或阻塞
```

- 任务通过 PostgreSQL 事务和 `FOR UPDATE SKIP LOCKED` 原子领取；同一任务
  同时只能存在一个租约。
- 租约为 300–3600 秒，Worker 默认在租约的三分之一处续租。默认不按租约
  长度推导任务超时；心跳持续续租时，长任务可正常完成。仅显式设置
  `runTimeoutMs` 时启用执行超时。租约丢失、续租失败、显式超时或进程中断
  均记为 `outcome_unknown`，不自动重试。
- `partial` 或 `failed` 最多尝试 3 次，退避 60 秒、120 秒，耗尽后转为
  `blocked`。`succeeded` 重置尝试次数。
- 运行期间跨过下一次到期时间时，只记录一条 `skipped_overlap`，随后对齐到
  下一个周期，不并行启动同一任务。
- `outcome_unknown` 保留 `OUTCOME_UNKNOWN_REQUIRES_REVIEW`，必须经过核验后
  才能恢复；`blocked` 可通过 `requeueTask` 人工重排并留下只追加审计事件。
- 依赖任务必须位于已启用目录、不处于阻塞或未知状态、当前没有运行且最近
  周期已成功，否则下游记为等待或阻塞。
- 执行器只接受目录中状态为 `enabled`、`internalOnly = true`、
  `externalWriteAllowed = false` 的任务。进程使用固定脚本、固定参数、
  `shell: false`，不保存 stdout/stderr，错误只持久化安全错误码。

## 控制面

控制面阶段保持：

```text
sourceRegistry
  -> scheduleRegistry
  -> agentRegistry
  -> intelligenceReview
  -> collaborationSync
  -> observabilityCapture
  -> healthSnapshot
```

`scheduleRegistry` 的命令行默认只发布并同步任务目录。真实运行时的 Worker、
运行时服务和执行器注册表是独立受控组件。生产使用双 Worker：

- `TikTokControlPlaneWorker1m` 每分钟执行
  `scripts/control-plane-worker.mjs --once`，55 秒上限，只跑控制面阶段，
  不领取或执行长采集任务。
- `TikTokSchedulingRuntime1m` 每分钟执行
  `scripts/scheduling-runtime-worker.mjs --once`，30 分钟上限，通过原子租约
  领取到期任务并运行固定只读执行器。

`--runtime-collectors` 是接管期间的显式测试入口，不属于当前生产计划任务。
它只能用于无双所有者的受控接管或验收，不得与 `TikTokSchedulingRuntime1m`
并行。默认 `scheduleRegistry` 仍只发布并同步任务目录。

健康快照和验收检查必须满足：

```text
active_schedule_catalogs = 1
schedule_external_write_runs = 0
invalid_running_schedules = 0
```

健康快照版本为 `control-plane-health.v7`，投影到期、租约、退避、阻塞、
执行器不可用、未知结果和外部写运行计数。

## 所有权接管门禁

统一接管必须按以下顺序执行：

1. 盘点现有 Windows 计划任务，为每个物理采集确认唯一所有者。
2. 备份任务定义，部署显式启用运行时的调度进程并验证目录、租约和健康状态。
3. 逐项停用旧直接采集任务，再经审计入口重排统一运行时任务。
4. 核对执行账本、重叠记录、失败退避和 `external_writes = 0`。
5. 观察调度周期无成功后，才恢复控制面 Worker 和自动发布任务。

任何时刻都不得同时让旧计划任务和统一运行时执行同一个物理采集。

历史首次接管快照（目录版本 `2026-12-28.2`，SHA-256 为
`67e3e9f95af58464bad0ed89e88eb1c2cf0216d779136b08a9d0ecd4d21f97ae`）
为 19 个调度项：9 个 `scheduled`、10 个 `blocked`、0 个运行中、
0 个退避、0 个 `outcome_unknown`。9 个绑定任务均执行成功，外部写入为 0。

正式切换后，2026-12-29 广告受控生命周期目录升级为 `2026-12-29.1`：
34 项来源能力，其中 12 项受控写入、16 项启用只读能力。源目录 SHA-256 为
`bd1eb85afb4765a0d454311266a995458006f3cb8095a5977eca7921bccf0f6b`，
调度目录 SHA-256 为
`0dbd648f4966f3aceb3fcf6ae74ea5b0495dd6e37dab245da66a98f817ac866f`。
切换验收已满足：

```text
TikTokWmsMaintain15m = Disabled
boostware-sg.wms.maintenance.read = enabled
WMS 物理任务 owner = 1
maintenance run = succeeded
schedule overlap = 0
schedule outcome_unknown = 0
schedule external_write_runs = 0
```

首次切换调度运行 `81ffa279-16a8-484c-a318-08209c5756b1` 与 WMS 维护运行
`c235d8cf-fcca-4a94-9a76-70310fdcae1c` 均 `succeeded`，维护耗时
146,644 毫秒。随后自动调度周期 `37792d15-f685-4a34-89d2-dfa21faf7b46`
与 WMS 维护运行 `e6988fc8-74d2-4246-854d-e0bda07dfed7` 也均 `succeeded`，
维护耗时 169,673 毫秒。

当前 40 个调度项的运行态为 14 个 `scheduled`、2 个 `blocked`、24 个
`planned`、0 个运行中、0 个退避、0 个 `outcome_unknown`、0 个活动租约。
Windows 计划任务验收状态为
`TikTokControlPlaneWorker1m = Ready`、`TikTokSchedulingRuntime1m = Ready`、
`TikTokWmsMaintain15m = Disabled`；自动发布只在最终验证、提交和推送完成后
恢复为 `Ready`。切换步骤、回退顺序和禁止并发约束见 `DEC-0016`。

## 命令

```text
npm run scheduling-platform:run
npm run scheduling-platform:status
npm run scheduling-platform:verify
npm run test:scheduling-platform
npm run scheduling-platform:integration:postgres
npm run scheduling-platform:requeue -- --task-id=<id> --actor=<actor> --reason=<code>
npm run scheduling-platform:runtime
npm run control-plane:verify
```

`scheduling-platform:run` 只同步目录。`scheduling-platform:requeue` 只用于
恢复经核验的 `blocked` 项，必须写入 actor 和原因码。临时 PostgreSQL 集成
验证会创建受控前缀的临时库、应用全部迁移、验证运行时语义并在结束后删除
临时库，不得指向正式库。

`npm run scheduling-platform:runtime` 执行一个受控长调度周期。生产中的
`TikTokControlPlaneWorker1m` 与 `TikTokSchedulingRuntime1m` 所有权分离。
`npm run control-plane:worker:runtime` 只保留为显式接管或验收入口；仅在旧计划
任务持续停用、所有物理采集只有一个所有者且 `TikTokSchedulingRuntime1m`
未并行运行时才可使用。
