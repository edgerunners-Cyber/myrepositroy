# 调度平台架构

## 当前定位

调度平台已具备受控的统一调度运行时，包括目录发布、到期计算、PostgreSQL
租约互斥、心跳续租、依赖门禁、有限重试、重叠运行记录和人工重排审计。
运行时只执行目录白名单中的只读数据采集脚本，`external_writes` 始终为 0。

当前控制面仍以“目录同步模式”运行，即只发布并同步任务目录，不自动执行
采集脚本。真实运行时属于显式启用的接管模式；在旧 Windows 计划任务完成
所有权迁移前不会启用，避免两个调度所有者重复调用同一数据源。

## 任务目录

目录从 `source_platform.connector_catalog_release` 的只读 capability 派生。
当前目录版本为 `2026-12-28.2`，共 19 个任务：

- 13 个 `enabled` 物理采集任务。
- 2 个 `blocked` 任务：TikTok 客服会话和消息，官方接口返回权限阻塞。
- 4 个 `planned` 任务：2 个派生任务、合规读取和 Marketing API 读取。

每个任务绑定 `connectorId`、`capabilityId`、`dataset`、UTC 周期、最大数据
年龄、`singleton` 重叠策略、指数退避和依赖关系。错过运行只记录缺口，不追赶；
任务目录和运行账本均不允许外部写入。

### 物理采集与派生任务所有权

物理采集必须只有一个所有者。派生任务不能独立调用 API，也不能单独执行：

- `tiktok-shop-sg.shop.returns.read` 派生自
  `tiktok-shop-sg.shop.after_sales.read`。
- `boostware-sg.wms.packages.read` 派生自
  `boostware-sg.wms.orders.read`。

派生任务在目录中为 `executionMode = "derived"`、`state = "planned"`，并通过
`dependsOn` 指向唯一物理采集任务。执行器注册表不包含两个派生任务，因此不会
发生双 API 调用或并发写同一业务表。

`tiktok-shop-sg.shop.compliance.read` 在取得官方数据源、字段契约和可靠采集
脚本前保持 `planned`，不会在运行时反复登记执行器缺失。

当前受控运行时执行器只绑定 9 个 Shop/Ads 只读任务，固定脚本、固定参数。
Boostware 的 4 个只读任务暂不进入运行时执行器：其采集、映射、对账和工单
生命周期仍由旧维护任务作为一个完整单元持有，单独绑定其中几个读取器会形成
第二条并发采集路径。待整组生命周期迁移完成后再加入统一运行时。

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
- 租约为 300–3600 秒，Worker 默认在租约的三分之一处续租；租约丢失、执行
  超时或进程中断均记为 `outcome_unknown`，不自动重试。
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

`scheduleRegistry` 默认只发布并同步任务目录。真实运行时的 Worker、运行时
服务和执行器注册表是独立受控组件，只有显式传入 `--runtime-collectors`
（或由代码显式注入三者）时才会执行任务。当前默认控制面 Worker 不启用它。

健康快照和验收检查必须满足：

```text
active_schedule_catalogs = 1
schedule_external_write_runs = 0
invalid_running_schedules = 0
```

## 启用真实运行时前

正式接管采集前必须完成以下顺序：

1. 盘点现有 Windows 计划任务，为每个物理采集确认唯一所有者。
2. 部署显式启用运行时的调度进程，并先验证同步、租约和健康状态。
3. 逐项停用旧任务并使用数据库租约确认无重叠，不保留并行所有者。
4. 连续观察至少 3 个完整调度周期，确认所有启用物理任务成功或进入明确的
   权限/外部阻塞状态。
5. 检查运行账本、重叠记录、失败退避和 `external_writes = 0` 后再恢复自动
   发布任务。

任何时刻都不得同时让旧计划任务和统一运行时执行同一个物理采集。

## 命令

```text
npm run scheduling-platform:run
npm run scheduling-platform:status
npm run scheduling-platform:verify
npm run test:scheduling-platform
npm run scheduling-platform:integration:postgres
npm run control-plane:verify
```

前三条中 `scheduling-platform:run` 当前只同步目录。临时 PostgreSQL 集成
验证会创建受控前缀的临时库、应用全部迁移、验证运行时语义并在结束后删除
临时库，不得指向正式库。

`npm run control-plane:worker:runtime` 是显式接管入口，当前只能在完成旧
计划任务逐项释放所有权后使用。
