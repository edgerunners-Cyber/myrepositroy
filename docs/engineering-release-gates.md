# 工程发布门禁

## 目标

`npm run verify:release` 提供一个离线、可重复、不会自动发布或调用外部 API 的
发布前门禁。`npm run check:syntax` 可单独运行 JavaScript 语法检查。

## 检查阶段

顺序固定如下，任一阶段失败立即停止：

1. `required-artifacts`：必需入口、锁文件、上下文与源码目录存在且类型正确。
2. `syntax`：并发对项目 JavaScript 源文件运行 `node --check`。
3. `tests`：运行 `tests/*.test.mjs` 全量离线测试。
4. `context-audit`：运行上下文审计，校验检查点、证据、隐私和预算。

脚本不读取凭据、不写正式数据、不提交、不推送，也不调用 TikTok 或无界仓库。

## 本地命令

```powershell
npm run check:syntax
npm run verify:release
npm run verify:selfhosted
```

已接入的 package scripts：

```json
"check:syntax": "node scripts/check-js-syntax.mjs",
"verify:release": "node scripts/verify-release-gates.mjs",
"verify:selfhosted": "node scripts/verify-selfhosted-gates.mjs",
"engineering:load": "node scripts/run-engineering-load-tests.mjs --tier=standard",
"engineering:load:extreme": "node scripts/run-engineering-load-tests.mjs --tier=extreme"
```

## CI

`.github/workflows/ci.yml` 在 `push main` 和 pull request 上使用
`windows-latest`、Node 22 运行 `npm ci`、语法检查和离线测试，只授予
`contents: read`，不注入项目凭据。GitHub checkout 不包含被 `.gitignore`
排除的本机证据报告，因此远端 CI 不执行依赖报告的 `context:audit`；完整
`npm run verify:release` 继续由本机自托管发布门禁执行。

## 明确不在离线 CI 内的门禁

- 自托管 PostgreSQL 临时库集成测试和快速冒烟。
- PostgreSQL/对象库备份和恢复演练。
- TikTok、Ads、Boostware、妙手真实只读探针及受控写测试。
- 长稳、容量和混沌测试；当前独立容量基线见
  `docs/engineering-load-baseline.md`，可通过 `engineering:load` 单独执行。

这些步骤依赖本机工具、数据库或外部权限，必须作为独立自托管门禁执行并保存证据，
不能因为离线 CI 通过而宣称已完成。

`verify:selfhosted` 在本机顺序运行控制面/调度 PostgreSQL 集成、控制面/WMS/Ads
回滚 smoke、已发布 Parquet 独立校验和备份健康检查，7 项全部通过才返回零；它不调用真实外部写
API，临时数据库在每步结束后清理，结果写入 `reports/selfhosted-gates-v1.json`。
