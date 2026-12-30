# 系统工程化就绪门禁

更新时间：2026-12-30

## 入口

```powershell
npm run engineering:readiness -- --business-date=2026-12-30 --register-evidence
```

该命令只读核验当前运行态和已有证据，不执行外部写入。

## 核验范围

- 13 项关键工程证据存在、状态为 active、SHA-256 与证据索引一致，且报告
  验证通过。
- 数据流无 `failed`、`stale`、`late`；预期未授权的客服流最多 2 条 `never`。
- 无开放 P0/P1 工单，开放 P2 不超过 1 条。
- Source Platform 24 小时内无失败和外部写入。
- Scheduling Platform 24 小时内无 `outcome_unknown`、外部写入，且不存在
  executor unavailable。
- 最近一次维护运行成功。

正在正常执行的任务不算未就绪。

## 输出

- 当前 SG 范围是否可运行。
- 证据、运行态、备份和恢复、容量与韧性、内部工具、数据质量维度。
- 独立能力声明：
  - 生产分布式 HA
  - 生产外部写
  - 客服
  - 财务利润
- 已声明阻塞和证据明细。

## 当前策略

门禁不把生产阻塞伪造成已就绪，也不因外部连接故障放宽运行条件。
当前若 Ads 或内置数据库报告异常，门禁必须 fail-closed 并生成可追踪报告。

结果文件：

- `reports/system-engineering-readiness-2026-12-30.json`
- `reports/system-engineering-readiness-2026-12-30.md`

## 外部分页/连接恢复

运行态门禁可能因外部只读连接故障 fail-closed。外部恢复采用独立监控，
不放宽就绪条件：

- TikTok Ads DNS 使用安全 DNS 多解析器回退。
- TCP/TLS 预检必须完成证书校验，全部地址连接重置时快速退出。
- TLS 恢复后执行一次官方只读 `auth_advertiser_get` OAuth 探针。
- 探针成功后才将 `RETRY_EXHAUSTED` 的只读报表任务重排。
- 不自动重排 `outcome_unknown`，不自动重试任何外部写动作。

手动入口：

```powershell
npm run ads:report:recover
```

计划任务 `TikTokAdsReportRecovery10m` 每 10 分钟执行一次。
