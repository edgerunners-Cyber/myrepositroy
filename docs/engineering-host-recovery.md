# 主机重启与运行时路径恢复

更新时间：2026-12-30

## 已发现故障

2026-12-30 电脑异常重启后，旧 Codex runtime 包被清理。缓存与 5 个 Windows
计划任务仍指向旧 `pwsh.exe`，导致 PostgreSQL 没有自动启动，控制面 Worker、
调度 Worker 和审批 API 失败；原定每日 PostgreSQL 备份也未生成。

## 防复发改动

- 5 个 PowerShell 型任务改由稳定 `D:\workbuddy\node\node.exe` 运行
  `scripts/run-pwsh-task.mjs`。
- 启动器通过 `resolvePwshExecutable()` 动态解析当前 PowerShell，固定
  `-NoLogo -NoProfile -NonInteractive -File`、`shell: false`、无原始输出记录。
- `scripts/repair-pwsh-task-launchers.ps1` 可幂等修复：
  `TikTokShopPostgresStart`、`TikTokShopPostgresBackup`、
  `TikTokShopObjectBackup`、`TikTokShopTokenRefresh`、`TikTokShopOrderUpdates`。
- `scripts/register-shop-maintenance-tasks.ps1` 注册后自动调用上述修复。
- `.runtime/pwsh-path.txt` 与 `system-tool-paths.json` 缓存在 runtime 更新后
  需刷新；动态解析在缓存失效时继续发现当前 runtime。

## 重启后检查

1. `npm run db:status` 确认 PostgreSQL 和数据计数。
2. 检查所有 `TikTok*` 计划任务可执行路径存在。
3. 核对 `TikTokControlPlaneWorker1m`、`TikTokSchedulingRuntime1m` 的
   `LastTaskResult=0`，`TikTokControlPlaneOperatorApi` 为 `Running`。
4. 运行 `npm run backup:health`，确认最新完整备份满足 26 小时 SLA。
5. 运行 `npm run verify:selfhosted` 与 `npm run verify:release`。

原始故障与恢复证据：
`reports/incident-20261230-reboot-recovery-v1.json`。
