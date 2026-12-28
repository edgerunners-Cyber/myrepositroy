# 调度平台架构

## 当前定位

调度平台从来源连接器目录派生任务目录，登记计划配置和运行记录。当前只提供
目录发布、运行开始/结束记账、幂等控制和状态核验。

当前尚未实现：

- 到期计算和定时触发。
- PostgreSQL lease、并发重叠锁和抢占。
- 失败退避与自动重试。
- 依赖任务顺序执行。
- 统一连接器执行器。

因此当前平台不能称为完整调度器，也不能声称会自动采集数据。

## 任务目录

任务从 `source_platform.connector_catalog_release` 的只读 capability 派生。
每个任务绑定：

- `connectorId`、`capabilityId`、`dataset`。
- 状态 `enabled`、`blocked` 或 `planned`。
- UTC 周期、最大数据年龄和 `singleton` 重叠策略。
- 仅记录缺口，不追赶错过运行。
- 指数退避参数，最多 3 次。
- `internalOnly = true`。
- `externalWriteAllowed = false`。

目录版本跟随来源目录版本。目录不可变，活动版本只能通过替换旧 active 版本
切换。

## 数据库边界

表位于 `scheduling_platform`：

- `task_catalog_release`
- `task_run`

数据库触发器阻止目录篡改、运行绑定篡改、结束态回退和删除。`task_run`
强制 `external_writes = 0`；调度平台不持有任何外部写权限。

`startTaskRun` 和 `finishTaskRun` 当前是受控记账 API。它们不执行任务，也不
发送网络请求。

## 控制面

控制面阶段：

```text
sourceRegistry
  -> scheduleRegistry
  -> agentRegistry
  -> intelligenceReview
  -> healthSnapshot
```

`scheduleRegistry` 只发布并幂等登记任务目录。失败会降级本次控制面运行，
但后续 Agent、智能编排和健康快照仍执行。

## 健康快照

健康快照记录活动目录、任务数量、阻塞/计划数量、运行中 run、24 小时失败
及外部写 run。验收要求：

```text
active_schedule_catalogs = 1
schedule_external_write_runs = 0
```

## 命令

```text
npm run scheduling-platform:run
npm run scheduling-platform:status
npm run scheduling-platform:verify
npm run test:scheduling-platform
```

## 完成执行器的前提

实现真实调度执行前，必须先增加：

1. 每任务唯一 lease 和并发互斥。
2. 无重叠运行与心跳续租。
3. 依赖拓扑和失败传播。
4. 有上限的退避，`outcome_unknown` 永不自动重试。
5. 受控连接器执行白名单。
6. 到期时间、尝试次数、跳过原因和完成水位的持久化。
