# 工程备份与恢复演练

更新时间：2026-12-29

## 对象库备份

`scripts/backup-object-store.ps1` 使用 staging 目录复制，完成后写入内嵌
`backup-manifest.json`，再原子改名并写 sibling 清单。缺少清单的备份不能被
当作有效备份；24 小时后清理遗留 staging。

2026-12-29 实测：

- 备份：`object-store-20261229T102048565Z`
- 对象：60,538；响应清单：60,612；总字节：654,079,672
- 复制耗时：68.645 秒
- 逐对象 SHA-256：60,538/60,538 通过，失败 0
- 内嵌清单与 sibling 清单均可验证

历史目录 `object-store-20261228T194502578Z` 缺少清单，保留作为故障证据，
不作为可用备份使用。

## PostgreSQL 恢复演练

2026-12-29 恢复演练备份：`tiktok_shop_platform-20261228T193002503Z.dump`

- 清单大小与 SHA-256 一致；文件 748,890,050 字节
- 恢复数据库约 8.9 GB；67 个迁移
- 恢复耗时：570.079 秒（约 9 分 30 秒）
- 商品、SKU、库存、订单、订单行、包裹、财务、退货、轨迹和采集状态计数通过
- 临时恢复库已删除，残留 0；源库未修改

当前按每日备份运行，测得数据库恢复耗时约 10 分钟。没有数据库 HA/failover，
因此 RPO 仍取决于最近一次成功备份；生产级 RTO/RPO 需按业务 SLA 正式批准。

2026-12-30 异常重启后发现原定 03:30 备份未完成，已立即生成：

- `tiktok_shop_platform-20261230T014018177Z.dump`
- 2,134,924,221 字节；SHA-256
  `f9f2b60f622f333809907fefafb82bcd0d70fe7dea60cf442960c99d00670cc8`
- 补跑对象库备份 `object-store-20261230T015054460Z`：65,584 个对象、
  65,496 份响应清单、724,785,273 字节。
- `backup:health` 验证 PostgreSQL 与对象最新完整备份均为 `healthy`；
  检查时年龄分别为 0.239 与 0.039 小时，PG 大小与 SHA-256 一致。
- 该 2.13 GB 新备份尚未重新执行完整恢复演练；最近一次完整恢复证据对应
  2026-12-29 的 748,890,050 字节备份。

## 健康监控

`npm run backup:health` 默认检查：

- PostgreSQL 最新清单、dump、大小、SHA-256 与 26 小时 SLA；
- 对象库最新完整目录的内嵌/sibling 清单、文件计数、字节一致性与 26 小时 SLA；
- 比最新完整备份更新的 incomplete 备份为故障；更旧 incomplete 仅保留 warning。
- 默认不逐对象哈希；`--deep` 才验证对象内容。

## 保留与清理

`npm run backup:prune` 默认 dry-run，显示保留与待删清单但不删除。清理必须显式
使用 `npm run backup:prune -- --apply --confirm-prune`。

- 默认策略：保留 7 天内备份，且 PostgreSQL/对象库分别至少保留最新 3 份完整备份。
- 只删除超过保留期且超过最少份数的完整备份。
- 缺清单、大小/计数不匹配、哈希不符、符号链接、staging 和未登记文件永不自动删。
- 删除前重新校验 PostgreSQL dump SHA-256 或归档 SHA-256，失败则拒绝。
- 可分别用 `--postgres-retention-days` / `--object-retention-days` 和对应
  `min-keep` 参数调整策略。

2026-12-30 首次实盘清理：

- 删除 6 份过期 PostgreSQL 备份、2 个旧对象目录和 2 个旧 zip。
- 回收 505,850,089 字节（约 482 MiB）。
- 保留 10 份 PostgreSQL 备份和 6 份完整对象备份。
- 缺少清单的 `object-store-20261228T194502578Z` 保持 protected，不自动删除。
- 报告：`reports/backup-retention-prune-v1.json`。

## 命令

```powershell
npm run objects:backup
npm run objects:verify-backup -- -BackupFile <directory>
npm run postgres:backup
npm run postgres:restore-drill -- -BackupFile <dump-file>
npm run backup:health
npm run backup:prune
```

运行日志和临时文件不属于备份保留器；分别使用 `npm run runtime:retain`，默认
dry-run，策略及保护边界见 `docs/engineering-runtime-maintenance.md`。

原始结果：`reports/postgresql-restore-drill-current.json`。
