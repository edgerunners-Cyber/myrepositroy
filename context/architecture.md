# 架构

## 当前运行态

当前 Shop API 采集链路继续运行：

```text
TikTok API
  -> 采集脚本
  -> PostgreSQL 原始快照/证据记录
  -> core 历史快照
  -> mart 最新态和经营视图
  -> 验证与报告
  -> evidence-index.json（冷层完整索引）
  -> evidence-hot.json（热层摘要、统计和查询入口）
  -> 上下文摘要和任务包
```

## 目标数据中台

`DEC-0005` 将目标架构调整为“全业务域一次设计，先实施广告切片 A1–A8”。
设计目标见 `docs/data-platform-target-architecture.md`。目标架构尚未部署。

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

## 当前 Shop 链路分层职责

- `meta`：授权店铺和运行元数据。
- `core`：带来源和记录哈希的快照，保留历史。
- `mart`：最新态、关联结果和经营分析视图。
- `reports/`：机器生成的完整证据，不手改。
- `context/`：稳定事实、规则、决策、任务和导航。
- `scripts/`：采集、验证、报告和上下文工具。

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
