---
date: 2026-12-28
status: completed
---

# 智能编排层与跨平台治理

- 新增 `intelligence` schema 和版本化策略目录。策略发布绑定版本和 SHA-256；
  同版本内容不可覆盖，发布记录不可删除，最多一个活动版本。
- 新增知识扫描与复核提案。扫描 front matter、真实日期、官方来源证据、重复 ID、
  临期和逾期；Worker 重复运行幂等，始终 `externalWrites=0`、
  `knowledgeFilesModified=0`。
- 新增人工决定 CLI。支持 `acknowledge`、`complete`、`dismiss`；终态不可修改，
  动作 append-only，审批原因只保存 SHA-256。
- 控制面 worker 在 `operationsHandle` 后运行独立 `intelligenceReview`，再运行
  `healthSnapshot`。前序执行链失败时治理和健康观测仍运行；治理失败会降低运行
  状态。健康快照升级为 `control-plane-health.v3`。
- 迁移已注册到统一迁移器和控制面实库冒烟；运维验证脚本检查迁移标记和三个
  数据库保护触发器。
- 架构文档：`docs/intelligence-orchestration-architecture.md`；
  决策：`DEC-0014`；本地知识：`KB-LOCAL-002`。
- 智能编排层只产生内部提案和观测，不执行 TikTok、WMS 或其他外部写入。
- 业务 worker 在信号路由后扫描到期审批。仅将超时 `pending` 审批改为
  `cancelled`，把对应 `needs_approval` 业务卡改为 `blocked`，写
  `approval_expired` 审计；不批准、不派发、不重试外部动作。
- 业务审计 metadata 限定为 4 KiB 内普通 JSON 对象，拒绝凭据字段、循环引用、
  非有限数、URL、`@`、`signature=`、`token=` 和 `Bearer` 文本。
- 新增 `control-plane:integration:postgres` 临时库入口，自动创建受控测试库、
  应用 63 个迁移、运行真实 PostgreSQL 集成测试并强制清理临时库。
- 修复真实集成测试发现的问题：业务卡 INSERT 多写一个占位符。

最终验证：

- `npm test --silent`：345 项，344 通过、0 失败、1 项环境跳过。
- `npm run control-plane:integration:postgres --silent`：11/11 通过。
- `npm run control-plane:smoke --silent`：通过。
- `npm run control-plane:verify --silent`：通过；活动策略 1，开放知识提案 9。
- `npm run context:audit --silent`：通过，0 错误、0 告警。
- `npm run parquet:verify --silent`：通过；12 表、150,642 行、60,499,021 字节，
  生命周期 `fresh`。
- 本轮真实外部写入为 0；仓库写入、真实财务成本和其他未授权域保持留空。
