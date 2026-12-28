---
date: 2026-12-28
status: verified
---

# 数据发布与运行可靠性收尾

- Parquet 生命周期已完成实库闭环：严格验证、不可变发布目录、数据库注册、
  原子 `latest.json`、`fresh/stale/missing/invalid` 状态与保守保留清理。
  生命周期会重算实际 Parquet 文件大小和 SHA-256；登记后指针发布失败有补偿
  路径，清理后退役失败有只读对账修复路径，脚本异常只输出安全码与指纹。
  当前权威版本 `current-20261228T094534320Z` 为 12 表、150,642 行、
  60,499,021 字节，状态 `fresh`；A1 明确排除财务域。
  生命周期 owner 锁及恢复标记均支持死亡进程安全回收、异常内容 15 分钟窗口和
  内容变化 fail-closed；恢复进程中途退出不会永久阻塞后续任务。
- `TikTokParquetExportDaily` 已注册，每日 `02:05 +08:00` 运行。
  `parquet:prune` 默认 dry-run；最新演练计划删除 0，2 个未注册旧目录只保留告警。
- A1 使用固定顺序的双 advisory lock；锁竞争记录跳过，解锁确认失败销毁连接。
  完整快照消失/重现可追溯；partial、身份不完整与空快照 fail-closed。
- 控制面 worker 持久化受限运行历史和阶段耗时，失败证据只保留安全错误码与
  16 位 SHA-256 指纹；不新增真实 TikTok 写权限。
- 客服两条流因官方 `TIKTOK_API_105005` 保持 `never`。官方结论是应用或 Token
  缺少 endpoint scope；需在 Partner Center 启用、核对 `granted_scopes` 并重新
  授权换 Token。其余 18 条流 `fresh`，完整性扫描无异常。
- 回归：完整 `npm test` 326 通过、1 跳过；控制面 56/56、客服 14/14、
  运维与全快照 43/43、Parquet 23/23。实库确认迁移
  `041/045/046/048/049/050`。真实广告写入、预算调整、暂停和花费均为 0。
- 发布门禁：提交前保持 `TikTokSystemAutoPublish15m` 为 `Disabled`；只有验证、
  提交并推送成功后恢复。
