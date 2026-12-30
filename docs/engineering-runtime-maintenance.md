# 运行历史保留与运维通知

更新时间：2026-12-30

## 目标

本维护包补齐两类系统工程能力：

- 清理明确标识的过期运行日志和临时文件，避免备份有效但本地历史无限增长。
- 将结构化运行报告压缩成脱敏通知，支持 dry-run 和显式单次发送。

它不修改数据库、业务数据、调度状态、备份文件或外部业务平台，也不自动发送
通知。维护人员必须显式选择清理确认或通知发送。

## 运行历史保留

dry-run 是默认模式：

```powershell
npm run runtime:retain
```

只有显式确认后才删除：

```powershell
npm run runtime:retain -- --apply --confirm-cleanup
```

默认策略：

- `.runtime/` 和 `.runtime/archive/` 中，文件名同时包含日志扩展名和日期标记的
  轮转日志，保留 30 天。
- `.runtime/` 中名称明确以 `.tmp` 结尾的临时文件，保留 24 小时。
- 未包含日期标记的活动日志永不删除。
- `reports/`、上下文证据、数据库备份、缓存目录和非白名单文件不进入扫描。
- 符号链接、目录重解析点、硬链接、未来时间戳和逃逸根目录的路径不删除。
- 删除前重新校验路径、文件类型、硬链接数、大小和修改时间；文件发生变化则拒绝。
- 失败项保留并写入结构化报告，命令返回非零。

可调参数：

```powershell
npm run runtime:retain -- `
  --rotated-log-retention-days=30 `
  --temporary-retention-hours=24 `
  --output=reports/runtime-retention-cleanup-v1.json
```

输出报告包含候选路径、删除项、受保护项、拒绝原因和回收字节数。默认报告路径为
`reports/runtime-retention-cleanup-v1.json`。

## 运维通知

默认只构建脱敏通知，不发送：

```powershell
npm run ops:notify -- `
  --input=reports/system-engineering-readiness-2026-12-30.json
```

显式单次发送：

```powershell
npm run ops:notify -- `
  --input=reports/system-engineering-readiness-2026-12-30.json `
  --send
```

通知只从输入报告提取白名单字段：来源名、状态、是否通过、检查通过数、声明阻塞数、
外部写入数和标准时间。Token、Webhook URL、邮箱、电话、原始错误文本和业务载荷
不会进入通知文本或命令输出。

Webhook 只能从以下隐藏位置解析：

- 环境变量 `TIKTOK_SHOP_OPERATIONS_WEBHOOK`。
- 现有 DPAPI 凭据库中的 `operations-webhook`，可用
  `--secret-name=<name>` 指定其他名称。

没有通知配置时，`--send` 返回 `noop_not_configured` 和退出码 0。发送使用
HTTPS/HTTP POST、超时和 2xx 检查；网络错误或非 2xx 返回通用错误码，不输出 URL
或响应内容。发送不自动重试，避免网络结果未知时产生重复通知；需要重发时由维护
人员显式再次执行。

## 验证

专项测试：

```powershell
node --test tests/runtime-retention.test.mjs tests/operations-notification.test.mjs
```

覆盖默认 dry-run、显式确认、活动日志和报告保护、重解析目录和硬链接拒绝、过期与
未过期边界、脱敏摘要、严重度、单次发送、无配置 no-op、发送失败不重试和不泄露
Webhook。
