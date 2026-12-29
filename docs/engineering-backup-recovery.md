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

最新备份：`tiktok_shop_platform-20261228T193002503Z.dump`

- 清单大小与 SHA-256 一致；文件 748,890,050 字节
- 恢复数据库约 8.9 GB；67 个迁移
- 恢复耗时：570.079 秒（约 9 分 30 秒）
- 商品、SKU、库存、订单、订单行、包裹、财务、退货、轨迹和采集状态计数通过
- 临时恢复库已删除，残留 0；源库未修改

当前按每日备份运行，测得数据库恢复耗时约 10 分钟。没有数据库 HA/failover，
因此 RPO 仍取决于最近一次成功备份；生产级 RTO/RPO 需按业务 SLA 正式批准。

## 命令

```powershell
npm run objects:backup
npm run objects:verify-backup -- -BackupFile <directory>
npm run postgres:backup
npm run postgres:restore-drill -- -BackupFile <dump-file>
```

原始结果：`reports/postgresql-restore-drill-current.json`。
