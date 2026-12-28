---
id: DEC-0013
title: Parquet 不可变发布、严格验证与保守保留
status: accepted
created_at: 2026-12-28
decided_by: user
---

# 决定

Parquet 发布采用 staging、严格验证、不可变版本目录、数据库登记、原子权威指针
切换的单向流程。任何环节失败都不得把 `latest.json` 推进到未完成或不一致的版本。

## 发布与验证

- 验证必须读取实际文件，核对清单大小和 SHA-256、行数、唯一键、字段类型、金额
  `INT64`、跨表关系、隐私限制和禁止原始敏感载荷。
- 版本目录写入 `manifest.json`、`verification.json` 和 `registration.json` 后登记
  `ops.parquet_export_registration`，最后原子替换 `latest.json`。
- 登记后指针写入失败先补偿退役登记并删除本次目录；补偿失败保留可审计的失败关闭
  状态。
- 生命周期状态分为 `fresh`、`stale`、`missing`、`invalid`，判断前重新校验实际
  Parquet 字节。
- A1 发布明确排除 `finance_*`；财务对账保持留空，不能用平台收入冒充正式财务。

## 保留与清理

- 默认保留 30 天且至少保留 7 个已验证版本，仅可清理已注册、过期、非当前权威且
  满足最小版本数的目录。
- 未注册目录、非普通文件和符号链接不删除；未注册旧目录计入告警并保留。
- `parquet:prune` 默认 dry-run，真实删除必须显式确认。
- 删除后登记退役失败不得静默忽略；后续对账仅在目录确已不存在且非当前权威时补记
  退役，当前权威目录缺失保持失败关闭。

## 调度

`TikTokParquetExportDaily` 每日 `02:05 +08:00` 执行导出和验证；状态与演练清理为
独立只读或受控操作。
