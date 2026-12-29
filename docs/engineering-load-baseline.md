# 工程容量与并发基线

更新时间：2026-12-29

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

## 命令

```powershell
npm run engineering:load
npm run engineering:load:extreme
```
