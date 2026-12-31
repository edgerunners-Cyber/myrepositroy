# TikTok Shop Data Platform

面向 TikTok Shop SG 单店的只读数据与业务中台。当前范围包括官方 Shop/Ads
采集、PostgreSQL 与 Parquet、统一调度、运维工作台、受控审批及 Boostware
只读仓库域。真实采购成本、人工、仓储、到账和利润保留 `NULL`。

## 固定工作目录

```powershell
Set-Location 'D:\codex\projects\tiktok-shop-data-platform'
$ErrorView = 'ConciseView'
```

项目命令、Git 和文件操作都显式使用此 workdir。聊天可能没有自动绑定项目，
因此开始或压缩后必须手动完整读取 `AGENTS.md`、`TIMEOFF.md`、本文件，并用
`git status` 和项目证据核对当前状态。

聊天压缩检查点绑定实际 `SessionCwd`，不绑定项目根：

```powershell
node D:\codex\agents\context-bridge\update-checkpoint.js `
  --cwd "<SessionCwd>" --file "<checkpoint.md>"
```

`context/recovery/current.json` 和 `npm run context:recover` 只辅助恢复仓库
项目状态，不代替 SessionCwd 聊天检查点。

## 常用验证

```powershell
npm test
npm run verify:release
npm run verify:selfhosted
npm run context:audit
npm run backup:health
npm run backup:prune
npm run engineering:load
npm run engineering:soak
npm run ads:workflow:postgres-smoke
npm run control-plane:status
npm run scheduling-platform:status
npm run workflow-platform -- --help
npm run product-optimization -- --help
npm run product-optimization:monitor -- --execute
npm run shops:listing-readiness
npm run shops:select-warehouse -- --shop-code=<code> --warehouse-name="Boostware SG" --source=official_boostware
npm run tap:intake -- --input=<pids.json> --rate=2000
npm run listing:intake -- --mode=prepare --input=<products.xlsx> --copy-manifest=<copy.json>
npm run daily-brief:multistore -- --business-date=2026-12-30
```

数据库迁移使用隐藏凭据库：

```powershell
npm run postgres:migrate
```

## 当前状态与边界

- 实际能力、外部阻塞和最近验证见 `context/current-state.md`。
- 总体结构与平台边界见 `context/architecture.md`。
- 调度、控制面、可观测、智能与 WMS 设计见 `docs/`。
- 广告操作、配置、错误和指标先查 `knowledge/index.md`，再查官方资料。
- 发布门禁见 `docs/engineering-release-gates.md`，容量/长稳见
  `docs/engineering-load-baseline.md`，备份恢复见
  `docs/engineering-backup-recovery.md`。
- 受控广告写入必须经过精确计划、人工独立审批、计划哈希、现金门禁、单次发送
  和官方回读；当前真实外部写入为 0。
- PowerShell 7 是默认 shell；凭据只使用现有隐藏 vault，不进入文件、日志、
  检查点、报告或聊天。

## 主要能力

- Shop、订单、售后、包裹、Tracking、商品、SKU 与库存只读采集和版本化；
  商品/SKU/视频表现、诊断、机会、Coupon、类目属性规则、订单价格明细、配送
  选项、运费模板和可合并包裹已接入版本化投影。
- Ads 官方只读采集、受控工作流、日报/周报、审批与官方回读边界。
- Boostware 与妙手 ERP 独立 Provider 的 WMS 同步、映射、对账、运维投影和
  Provider 隔离维护工单；妙手覆盖自营仓、SKU、库存、流水、周转、供应商、
  采购、销售/订单统计和安全退货摘要。
- 妙手 20 项仓配写能力已绑定审核后的参数与回读契约，只能走精确计划、独立审批、
  单次发送、官方回读和未知结果恢复；当前真实外部写入为 0。
- `npm run wms:capabilities` 按 Provider 只读输出读取能力、阻塞、数据量、写入目录、
  待审映射/权威、最近同步和维护状态。
- PostgreSQL 租约调度、控制面 Worker、本地审批 API 与自动发布门禁。
- 商品链接优化：官方标题/描述建议、SEO 词、商品诊断、外部爆款风格蓝图、
  本品事实重写、单人审批和仅文本字段 LISTING 局部更新。
- SG 全量链接优化可用官方市场热销榜按一级类目构建同类爆款蓝图，再由
  DeepSeek 和事实规则生成候选；SG 不支持 `search_terms`，只更新标题和描述。
- 每次新优化轮次传入新的 `--round-id`，系统会重新读取官方热销榜；同一轮内
  同店同类目的蓝图冻结，旧轮实验与测量不得混算。
- 链接优化按 SGT 建立 D0 七日前基线和 D+7/D+14/D+21/D+30 测量；无效果或
  变差时关闭本轮并用新蓝图优化，提升结果保留至少 30 天。
- Agent：4 个只读提案 Agent + 16 个确定性 Capability Agent、22 个固定
  capability；功能 Agent 只能执行登记 capability 和固定 handler，无自由选工具、
  审批、外写或凭据权。
- `sg-chief-orchestrator` 每轮读取控制面状态并分类异常；只生成确定性决策和
  只读 capability 分派，不自动重试外部写，不审批，不持有派单或凭据权。
- 统一店铺授权目录：`workflow_platform.shop_authorization_profile` 保存官方
  Shop ID、Shop Code、Cipher、Token 密文引用、授权范围和运行时档案；
  `npm run shops:sync` 逐店官方核验，`npm run shops:status` 只读查看。
- 11 个平台模块各有固定模块主管 Agent；仅在出现异常时触发。普通内部异常交
  `sg-maintenance-agent` 按登记手册修复一次并验证后置条件；未修复则升级。
- Capability run 使用 2 分钟租约和 30 秒心跳；Worker 启动时回收过期运行并保留
  单次尝试。单个 handler 默认 300 秒上限并接收中止信号。
  `npm run agent-platform:soak` 在临时 PostgreSQL 上做持续压测。
- Parquet Provider-neutral WMS 与 Shop 投影、不可变发布、严格验证、生命周期和保留。
- 上下文证据冷热分层、任务打包及项目状态辅助检查点。
