# 工程容量与并发基线

更新时间：2026-12-30

## 定位

本基线用于验证关键模块在受控数据规模下的并发、延迟、内存和清理行为。
它不代表公网 API 延迟、多节点、磁盘故障或理论最大极限。

## 档位

| 档位 | 调度任务 | Worker | WMS 合成行数 |
| --- | ---: | ---: | ---: |
| `smoke` | 40 | 8 | 10,000 |
| `standard` | 200 | 24 | 100,000 |
| `stress` | 500 | 32 | 250,000 |
| `extreme` | 2,000 | 48 | 1,000,000 |

## 已测包络

`extreme` 在本地临时 PostgreSQL 中执行：

- 应用 83 个迁移，发布并同步 2,000 个只读调度任务。
- 48 个并发 Worker 领取全部 2,000 个任务，0 重复领取、0 外部写入。
- 领取吞吐 441.001 次/秒，p50 103.619 ms、p95 122.559 ms、p99 143.447 ms。
- 完成吞吐 6,566.031 次/秒，p95 8.712 ms、p99 9.415 ms。
- 进程峰值 RSS 约 241.6 MB；临时数据库验证后删除。
- WMS 合成分页 1,000,000 行、10,000 页、并发上限 4，31.318 ms；
  顺序完整、无丢页，RSS 增量约 116 KiB。

原始报告：

- `reports/engineering-load-smoke-v1.json`
- `reports/engineering-load-standard-v1.json`
- `reports/engineering-load-baseline-v1.json`

## 并发改进

负载测试发现 `claimNextDueTask` 一次锁住 100 个候选却只领取一个，导致低任务量时
多个 Worker 无法并行领取。现已改为每次只锁一个候选，并在同一事务内最多扫描
100 个不满足依赖或重试条件的候选。改进后任务领取利用率、吞吐和尾延迟均改善。

## 两分钟长稳与确定性混沌

2026-12-29 本地临时 PostgreSQL 实测：

- 连续 120.14 秒、469 轮，每轮 80 任务、16 Worker。
- 37,520 次领取全部完成，0 重复领取、0 外部写入。
- 领取 p50 3.643 ms、p95 5.993 ms、p99 13.543 ms；完成 p95 2.784 ms、
  p99 3.954 ms。
- 首尾窗口领取 p95 变化 +1.735%，尾部 p99 绝对值仍仅 13.5 ms；峰值 RSS
  141.0 MB，作为继续观察项。
- 两个并发过期回收仅一个成功；迟到完成被拒绝；过期租约转为
  `outcome_unknown`，不能普通 requeue，也不会自动重新领取。
- 临时 PostgreSQL 数据库已删除，残留 0。

该测试证明 2 分钟受控包络和关键租约故障语义，不代表多小时持续运行、多节点或
网络/磁盘级混沌。

## 十分钟长稳

2026-12-30 本地临时 PostgreSQL 复测：

- 600 秒、2,360 轮、188,800 次领取全部完成，0 重复、0 外部写入。
- 领取 p50 3.727 ms、p95 12.131 ms、p99 43.099 ms；完成 p95 5.347 ms、
  p99 11.902 ms。
- 首尾领取 p95 下降 73.499%、p99 下降 83.63%；峰值 RSS 155.5 MB，
  保留增量 107.4 MB，列为持续观察项。
- 租约过期、迟到完成与 `outcome_unknown` 混沌检查全部通过；临时库残留 0。
- 本轮发现并修复 `summarizeDurations` 对超大样本使用 `Math.min/max(...array)`
  导致栈溢出；新增 200,000 样本回归测试。

结果仍不代表多小时、多节点、网络或磁盘级混沌已覆盖。

## 多进程节点故障与数据库连接中断

2026-12-30 在本地临时 PostgreSQL 上启动 4 个真实独立 Worker 进程：

- 60 个任务最终 58 个成功、2 个转为 `outcome_unknown`，0 重复领取、
  0 外部写入。
- 对首个 Worker 执行进程强杀，其租约只能经一次并发安全的过期恢复转为
  `outcome_unknown`，之后不能自动重新领取。
- 对第二个 Worker 终止实际 PostgreSQL 后端连接；Worker 捕获连接中断并
  以专用退出码安全结束，其租约同样转为 `outcome_unknown`。
- 其余 Worker 继续完成任务，临时数据库已删除，残留 0。

该演练覆盖真实独立进程崩溃和数据库连接丢失；真实主备提升由下一节单独
验证，仍不覆盖节点间网络分区、磁盘故障或多小时持续运行。

## 隔离 PostgreSQL 流复制与主备提升

2026-12-30 使用 PostgreSQL 18.7 在隔离端口执行真实主从演练：

- 初始化临时主库并建立流复制从库，101 条哨兵数据复制完成。
- 强制立即停止主库，从库提升为可读写的新主库。
- 新主库保留 101 条数据并成功写入第 102 条。
- 原子切换端点清单到新主库并递增 generation 到 2。
- 将旧主库配置为从库后重新启动；旧端口处于 recovery、不能写入，并成功
  复制 generation 2 的第 102、103 条写入。
- 从新主库重新建立第二个流复制从库，复制到 103 条；再写第 104 条并从两个
  从库确认。
- 生产端口 `55432` 未触碰，外部写入 0；临时集群进程停止且目录删除。
- 13/13 检查通过。

报告：`reports/engineering-postgres-ha-failover-v1.json`

该演练证明隔离环境下的流复制、提升、原子端点切换、旧主库 fencing 和重建
流程。端点清单与 fencing 仍是本地隔离演练，不等同于生产分布式一致存储、
共享 VIP、独立 fencing 设备、网络分区、磁盘故障或多小时持续故障。

## 隔离 HA 共识与共享入口

2026-12-30 使用 3 个文件见证节点、2 票 quorum 执行确定性共识演练：

- `node-a` 在 term 1 当选并激活 generation 1。
- `node-b` 在见证分区中通过另外 2 个见证节点当选 term 2。
- 共享入口原子切换到 generation 2、fencing token 2。
- 旧 leader 使用 token 1 切换入口被 `stale_fencing_token` 拒绝。
- 同 term 2 的分裂候选只获 1 票，无法形成 quorum。
- 伪造 lease 被 `unrecognized_lease` 拒绝，最终唯一 leader 为 `node-b`。
- 9/9 检查通过，临时目录删除，残留 0，外部写入 0。

报告：`reports/engineering-ha-consensus-v1.json`

这是单机隔离文件 quorum 的确定性语义演练，不是生产级 Raft/Paxos 存储、
真实跨机网络分区、独立仲裁硬件或共享 VIP 控制器。

## 两小时四进程多节点长稳

2026-12-30 使用 4 个真实独立 Node Worker 进程共享临时 PostgreSQL 运行：

- 真实墙钟时间 7,204 秒，完成 7,138 轮、71,380 次领取。
- 每轮 10 个任务全部且仅领取一次；0 重复、0 失败、0 `outcome_unknown`、
  0 外部写入。
- 领取 p50 1.86 ms、p95 12.946 ms、p99 17.942 ms。
- 完成 p50 1.02 ms、p95 1.878 ms、p99 3.255 ms。
- 4 个 Worker 全程存活；单节点峰值 RSS 约 62.0–62.25 MB。
- 临时数据库删除，残留 0。

报告：`reports/engineering-multinode-soak-v1.json`

该结果覆盖两小时、4 个真实独立进程的长稳，不等同于跨物理机多节点、
公网调用、故障注入全过程或生产数据库主备切换。

## 外部分页故障注入

2026-12-30 使用确定性外部响应模拟分页异常，0 网络调用、0 外部写入：

- 瞬时超时重试后完整恢复 3 页、250 条唯一记录。
- 跨页重复身份、缺失稳定身份、分页中途总数漂移、短页均 fail-closed。
- 并发预取失败时只按页序产出已成功的前置页，不越序吐出后续数据。
- 超出页上限立即停止；妙手重复身份页由真实适配器拒绝。
- 分页身份守卫已接入 Boostware 并发分页和妙手 ERP 分页。

报告：`reports/engineering-pagination-faults-v1.json`

## 命令

```powershell
npm run engineering:load
npm run engineering:load:extreme
npm run engineering:failover
npm run engineering:ha-consensus
npm run engineering:pagination-faults
npm run engineering:pg-ha
npm run engineering:multinode-soak
npm run engineering:soak
```
