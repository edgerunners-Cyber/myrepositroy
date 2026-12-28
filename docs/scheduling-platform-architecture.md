# 调度平台架构

## 当前定位

调度平台已具备受控的统一调度运行时，包括目录发布、到期计算、PostgreSQL
租约互斥、心跳续租、依赖门禁、有限重试、重叠运行记录和人工重排审计。
运行时只执行目录白名单中的只读数据采集脚本，`external_writes` 始终为 0。

2026-12-28T11:17Z 已完成 SG 单店首次统一调度接管。
`TikTokControlPlaneWorker1m` 显式使用 `--once --runtime-collectors`，由统一
运行时执行 9 个 Shop/Ads 只读任务。11 个旧直接采集任务保持 `Disabled`，
不再与运行时形成双所有者。

Boostware 的采集、映射、对账、健康检查和工单同步已按 `DEC-0016` 建模为
一个受控生命周期任务 `boostware-sg.wms.maintenance.read`。目录与执行器
迁移与生产切换均已完成；2026-12-28T11:49–11:52Z 的维护运行成功，
`TikTokWmsMaintain15m` 保持 `Disabled`，统一运行时是 WMS 唯一所有者。

## 任务目录

目录从 `source_platform.connector_catalog_release` 的只读 capability 派生。
当前目录版本为 `2026-12-28.3`，共 20 个任务：

- 10 个 `enabled` 物理采集任务：9 个 Shop/Ads 任务和 1 个 Boostware 整组
  维护任务。
- 2 个 `blocked` 任务：TikTok 客服会话和消息，官方接口返回权限阻塞。
- 8 个 `planned` 任务：6 个派生任务、合规读取和 Marketing API 读取。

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

派生任务在目录中为 `executionMode = "derived"`、`state = "planned"`，并通过
`dependsOn` 指向唯一物理采集任务。执行器注册表不包含任何派生任务，因此不会
发生双 API 调用或并发写同一业务表。6 个派生任务均不能独立执行；WMS 只通过
一个物理任务持有完整生命周期。

`tiktok-shop-sg.shop.compliance.read` 在取得官方数据源、字段契约和可靠采集
脚本前保持 `planned`，不会在运行时反复登记执行器缺失。

当前受控运行时执行器绑定 10 个物理只读任务，固定脚本、固定参数。
`boostware-sg.wms.maintenance.read` 固定执行
`scripts/maintain-wms.mjs --trigger=scheduled-runtime`。它按顺序完成仓库 API
采集、SKU/订单/包裹精确映射提案、连接覆盖、对账、健康检查和工单同步，不能
拆成 4 个独立采集器。

当前执行所有权固定为：

| 所有者 | 范围 | 约束 |
| --- | --- | --- |
| 统一调度运行时 | Ads account、entities、identity、report；Shop after_sales、orders、packages、products、tracking；Boostware 整组维护 | 10 个固定只读执行器；禁止外部写入 |
| `TikTokWmsMaintain15m` | Boostware 旧入口 | 切换前保持独占；切换后保持 `Disabled`，不得与运行时并行 |
| 物理任务派生层 | Shop returns；WMS warehouses、orders、packages、inventory、returns | 不独立调用 API，不进入执行器注册表 |
| 目录门禁项 | 客服会话、客服消息、合规读取、Marketing API 读取 | 未达到数据源、权限或字段契约门禁 |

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
运行时服务和执行器注册表是独立受控组件，只有显式传入
`--runtime-collectors`（或由代码显式注入三者）时才会执行任务。生产计划任务
`TikTokControlPlaneWorker1m` 已固定传入该参数，因此每分钟受控执行到期任务。
不带参数的本地命令仍保持目录同步语义。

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

Boostware 生命周期迁移目录版本为 `2026-12-28.3`，SHA-256 为
`31723848080784dc9054458f0cf329af867e1e61c802ec4f3f39b05fff4b1dcc`。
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

调度运行 `37792d15-f685-4a34-89d2-dfa21faf7b46` 与 WMS 维护运行
`e6988fc8-74d2-4246-854d-e0bda07dfed7` 均 `succeeded`；空闲态 20 个
调度项为 10 个 `scheduled`、10 个 `blocked`、0 个运行中、0 个退避、
0 个 `outcome_unknown`。切换步骤、回退顺序和禁止并发约束见 `DEC-0016`。

## 命令

```text
npm run scheduling-platform:run
npm run scheduling-platform:status
npm run scheduling-platform:verify
npm run test:scheduling-platform
npm run scheduling-platform:integration:postgres
npm run scheduling-platform:requeue -- --task-id=<id> --actor=<actor> --reason=<code>
npm run control-plane:verify
```

`scheduling-platform:run` 只同步目录。`scheduling-platform:requeue` 只用于
恢复经核验的 `blocked` 项，必须写入 actor 和原因码。临时 PostgreSQL 集成
验证会创建受控前缀的临时库、应用全部迁移、验证运行时语义并在结束后删除
临时库，不得指向正式库。

`npm run control-plane:worker:runtime` 是显式接管入口。生产入口
`TikTokControlPlaneWorker1m` 只允许在旧计划任务持续保持停用、且所有物理采集
只有一个所有者时启用。
