# 架构

## 当前运行态

当前 Shop API 采集链路继续运行：

```text
TikTok API
  -> 采集脚本
  -> PostgreSQL 原始快照/证据记录
  -> core 历史快照
  -> mart 最新态和经营视图
  -> 验证、严格校验与报告
  -> Parquet staging
  -> 不可变发布目录（manifest + verification + registration）
  -> PostgreSQL 注册 + 原子 latest.json 指针
  -> evidence-index.json（冷层完整索引）
  -> evidence-hot.json（热层摘要、统计和查询入口）
  -> 上下文摘要和任务包
```

## 平台控制层

数据写入与控制动作分离为以下平台层：

- 数据中台：只读采集、权威快照、质量、新鲜度和异常信号。
- 业务中台：信号路由、业务卡、审批材料和内部维护任务。
- 智能编排：版本化策略、知识复核提案、worker 顺序和可观测运行日志。
- 工具工厂：已批准精确计划、单次发送、执行台账、官方回读和结果投递。
- 运维平台：只读恢复、case、动作日志和人工升级。
- 来源平台：登记官方连接器、只读能力、阻塞原因和运行记录。
- 调度平台：已实现目录发布、PostgreSQL 租约、心跳续租、有限退避、重叠记录、
  依赖门禁和受控只读执行器；10 个物理任务由统一运行时执行，包括 9 个
  Shop/Ads 任务和 1 个 Boostware 整组维护任务。5 个 WMS 读取项是派生目录项，
  不进入执行器注册表；旧 `TikTokWmsMaintain15m` 只保留为禁用回退入口。
- Agent 平台：登记受治理角色和运行记录，只允许产出证据绑定提案。
- 店铺授权目录：按官方 Shop Code 绑定 Shop ID、Cipher、Token 密文引用、授权范围、
  币种、仓库档案和官方候选仓库；经营采集仍只绑定原 SG 主店。
- 人工协作平台：投影内部待办和内部拉取路由，不拥有审批或派单权，不外部通知。
- 可观测平台：只读采集 12 项内部指标并追加不可变健康快照。

智能编排层不能直接写外部平台，也不能静默修改知识文件。外部写继续由工具
工厂在精确审批、计划 SHA-256、金额门禁和单次发送约束下执行。

业务中台在每轮信号路由后自动扫描到期审批。系统只把超时 `pending` 审批取消、
把对应 `needs_approval` 卡片阻断并写审计；它不会自动批准、派发或重试外部
动作。业务审计 metadata 限定为 4 KiB 内普通 JSON，拒绝凭据字段、循环引用、
非有限数、URL、`@`、`signature=`、`token=` 和 `Bearer` 文本。

控制面按固定顺序运行。前序业务/工具链失败时，知识治理和健康快照仍运行并
保留失败状态；`intelligenceReview` 或 `healthSnapshot` 自身失败也会使整次
worker 运行标记为失败。详细边界见
`docs/intelligence-orchestration-architecture.md` 和 `DEC-0014`。

后半段固定为：

```text
sourceRegistry
  -> scheduleRegistry
  -> agentRegistry
  -> intelligenceReview
  -> collaborationSync
  -> observabilityCapture
  -> healthSnapshot
  -> chiefSupervision
```

`collaborationSync` 或 `observabilityCapture` 失败会降级本轮状态，但不会阻断
后续可观测采集或健康快照。协作只投影内部待办；可观测只读源表并追加内部
健康快照。外部动作仍只能走“业务中台 -> 人工审批 -> 工具工厂 -> 单次发送
-> 官方回读”，所有平台的外部写入计数保持 0。

`chiefSupervision` 读取本轮阶段结果和健康快照。异常只分派给对应模块主管；
维护 Agent 只执行登记的普通内部修复一次并验证后置条件。外部副作用失败、
`outcome_unknown`、凭据和冻结范围升级人工，不自动重试。

控制面 Worker 取得独占 advisory lock 后，先把遗留的 `running` 运行记录标记为
`CONTROL_PLANE_RUN_INTERRUPTED`，再开始新轮次；只恢复运行台账，不重放业务或
外部动作。真实库已验证 3 条历史孤儿记录被回收，`stuckWorkerRuns=0`。

真实 PostgreSQL 控制面验收使用 `npm run control-plane:integration:postgres`：
它会创建匹配受控前缀的临时库、应用全部迁移、运行集成测试，并在结束后强制
删除临时库；该命令不得指向正式库。

控制面健康快照为 `control-plane-health.v8`。统一接管后，同一物理采集只允许
一个调度所有者；派生任务不独立执行，禁止旧 Windows 任务与统一运行时并行
采集。详细边界见 `docs/scheduling-platform-architecture.md` 和 `DEC-0015`。

快速控制面与长调度运行时分属两个计划任务：`TikTokControlPlaneWorker1m`
每分钟运行 `control-plane-worker.mjs --once`，不执行长采集；
`TikTokSchedulingRuntime1m` 每分钟运行 `scheduling-runtime-worker.mjs --once`，
由统一运行时按租约领取到期只读任务。后者执行时间上限为 30 分钟，避免
Boostware 整组维护被 55 秒超时终止。WMS 所有权收敛见 `DEC-0016`。

## 目标数据中台

`DEC-0005` 将目标架构调整为“全业务域一次设计，先实施广告切片 A1–A8”。
设计目标见 `docs/data-platform-target-architecture.md`。当前已部署 SG 单店
官方只读采集、PostgreSQL、Parquet、调度、业务中台、工具工厂、协作、Agent、
智能复核与可观测底座；下列 Airbyte、dlt、dbt、DuckDB 和 Metabase 仍是候选
目标态，不能视为已部署。

```text
Shop API ───────────────────────────────┐
                                        ├─> MinIO/S3 原始对象与 Parquet
Marketing API -> Airbyte source ────────┤
GMV Max API -> dlt custom source ───────┘
                                             |
                                             v
                                      PostgreSQL bronze
                                             |
                                             v
                                      dbt silver / gold
                                             |
                                             v
                                      DuckDB / Metabase
```

- Airbyte 采集普通 Ads；dlt 只补 GMV Max 和店铺商品能力。
- MinIO/S3 保存可重放的原始对象和 `dt` 分区 Parquet。
- PostgreSQL 为真相源。dbt 承担建模、血缘、主键、外键和新鲜度测试。
- 现有 Shop API 提供商品池和 SPU 到 SKU 映射。
- 成本、利润、保本 ROAS、预算、止损和其他业务域采集本轮不启用。
- A4 只保留接口边界，不创建、上传、启用广告或产生花费。
- 仓库写入、面单下载、批量批准保持禁用；真实成本与利润继续为 `NULL`。

## 当前 Shop 链路分层职责

- `meta`：授权店铺和运行元数据。
- `core`：带来源和记录哈希的快照，保留历史。
- `mart`：最新态、关联结果和经营分析视图。
- `reports/`：机器生成的完整证据，不手改。
- `context/`：稳定事实、规则、决策、任务和导航。
- `scripts/`：采集、验证、报告和上下文工具。

## Parquet 发布与保留

- 每次发布先写受控 staging 目录，再验证文件哈希与大小、行数、唯一键、字段类型、
  金额 `INT64`、跨表关系、隐私和原始载荷限制。验证失败不发布。
- 验证通过后写入不可变版本目录及 `manifest.json`、`verification.json`、
  `registration.json`，登记 `ops.parquet_export_registration`，最后原子替换
  `latest.json`。旧版本不能覆盖较新权威版本；注册失败撤销本次发布；登记后
  指针失败先退役本次登记并删除目录，补偿失败则保留失败关闭证据。
- 状态由权威指针、发布文件、注册记录和年龄共同判定：
  `fresh`、`stale`、`missing`、`invalid`。判定前重新读取实际 Parquet 文件并
  核对清单大小与 SHA-256；只有元数据和实际字节均完整时才可算 `fresh`。
- A1 Parquet 明确排除 `finance_*`。默认保留 30 天且至少 7 个验证版本；仅清理
  已注册、过期、非当前且满足最小版本数的目录。未登记目录和符号链接不删除。
- 删除后登记退役失败不会静默忽略；日报发布任务随后运行只读核对，对目录确实
  不存在且非当前权威指针的登记补记退役。当前权威版本缺失时不自动退役。
- `TikTokParquetExportDaily` 每日生成并校验发布；`parquet:status` 只读检查，
  `parquet:verify` 只验证已发布权威目录，`parquet:prune` 默认 dry-run。

## A1 完整性、锁与恢复

- 维护任务先按固定顺序取得两个 PostgreSQL advisory lock；锁竞争记录安全跳过
  原因，不执行扫描。解锁结果必须确认；解锁异常时销毁连接，不能回池复用。
- 完整目录快照才可参加删除对账。完整快照的消失记录产生一次消失证据；重现保留
  当前键并记录重现。partial、身份缺字段或空快照整体 fail-closed，不能推出删除。
- 客服域只存版本化会话/消息元数据，禁止正文、买家内容和白名单外字段。
  数据流失败只持久化安全 API 码及 16 位 SHA-256 指纹，不写原始异常。
- Parquet 生命周期使用 owner 目录锁；并发 owner 拒绝进入，死亡 owner 可回收，
  恢复中或异常内容 fail-closed。恢复标记自身也有 owner 与超时回收，且所有
  Parquet CLI 的异常只输出受限错误码和 16 位 SHA-256 指纹。
- 控制面 worker 的运行历史持久化在数据库，记录受限阶段耗时、状态与安全错误，
  供运维台和后续自动化消费；它不因此获得新的外部写权限。

## 上下文读取

默认读取启动层和当前任务。决策、交接和历史只在需要时加载。报告只读
相关小节；完整 JSON 仅在审计或复核时读取。

## 证据冷热分层

- 冷层：`context/evidence-index.json` 保留完整证据元数据、路径、哈希、
  水位和验证状态，兼容现有审计与证据写入。
- 热层：`context/evidence-hot.json` 只保留摘要、统计、证据 ID 和查询
  入口，以及最近 8 条 active 证据摘要，供默认展示与上下文读取。
- 查询：`npm run context:evidence -- --id=<evidence-id> --detail`。
  支持 `--source`、`--kind`、`--status`、`--hash`（SHA-256 前缀）、
  `--from`、`--to`、`--since`、`--until` 和 `--limit`。默认返回摘要，
  详情用 `--detail`，原文用 `--id=<evidence-id> --content` 并返回哈希校验。
- 重建：`npm run context:heat`。审计会校验冷层指纹；热层缺失或漂移
  时失败。
- 历史证据与原文不删除，哈希校验语义不变。文件少于 500 份继续使用
  索引加 `rg`，不引入向量库。

## 知识检索与回写

广告操作、配置、错误和指标问题先查 `knowledge/index.md`，再用 `rg` 查原子条目。
知识缺失、冲突或过期时，再查官方 MCP schema 与官方文档。官方仍无答案才查外部资料。
验证后的结论回写对应知识条目，并保留来源、证据和验证时间。

```text
项目问题
  -> knowledge/index.md 与 knowledge/ 原子条目
  -> 官方 MCP 实时 schema / 官方文档
  -> 外部资料（仅低置信度补充）
  -> 验证后回写知识库
```

`knowledge/` 是可维护的结论层，不保存 Token、原始大响应或买家个人信息。

## 多店演进

```text
context/
  project.md
  metrics.md
  shards/
    SG/state.md
    SG/overrides.md
    MY/state.md
    MY/overrides.md
```

共享架构、代码和公式。店铺结论、参数、成本证据和数据水位隔离。

广告数据中台使用行式 `shop_id` 扩展。新增店铺只新增维度和授权关系，
不新增表结构。

## 检索策略

文件少于 500 份时使用目录索引加 `rg`。暂不引入向量数据库。只有直接
检索持续失败后才评估全文或向量检索。
