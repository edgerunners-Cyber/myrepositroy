# 通用数据中台目标架构

状态：当前实现与目标态并存。SG 单店数据底座已经部署；下列 Airbyte、dlt、
dbt、多店和完整财务域仍属目标态，不能视为已实现。

决策：`DEC-0005`。

## 目标效果

建立一个面向未来所有经营自动化的统一数据底座。架构按全业务域一次设计；
首个实施切片只打通广告数据的账户、商品池、授权素材、计划状态、效果、
供数和异常告警。

新增店铺时只增加维度行。新增业务域时复用同一套采集、原始存储、建模、
测试和供数机制。不得为每个店铺或每个功能重建数据库。

## 当前已实现

- 官方 TikTok Shop API 与官方 Ads 只读链路直接采集，不依赖 Marketing API。
- PostgreSQL 保存官方原始对象、当前投影、版本、对账和运行审计；Parquet
  通过 staging、严格校验、不可变版本和原子 `latest.json` 发布。
- A1 完整性、新鲜度、变更检测、异常维护和共享只读目录已部署。
- 统一调度平台已实现原子领取、租约、心跳、退避、依赖、重叠门禁和固定执行器；
  SG Shop/Ads 生产采集由该运行时执行。
- 业务中台、工具工厂、人工协作、Agent、智能复核和可观测平台已有持久化目录、
  受控边界和验证；外部写入仍为 0。
- Boostware 真实只读接入、WMS 标准域、映射、对账、Webhook、维护工单和
  多服务商适配边界已实现。仓库写入、面单下载和批量批准保持禁用。
- 财务真实成本、人工、仓储、到账和利润保持 `NULL`；客服 scope
  `TIKTOK_API_105005` 仍为外部权限阻塞。

旧 S5 报告保留为历史证据。Marketing API 未获权限，不把其能力计为已上线。

## 目标态候选管道

以下结构是候选实施路线，不是当前部署事实。Airbyte、dlt 和 dbt 尚未落地；
当前直接官方采集、PostgreSQL 和 Parquet 发布路径继续有效。

```text
TikTok Shop API ───────────────┐
                               ├─> MinIO/S3 原始对象与 Parquet
TikTok Marketing API ─ Airbyte ┤
GMV Max 专用 API ─ dlt ────────┘
                                      │
                                      ├─> PostgreSQL bronze/silver/gold
                                      │
                                      ├─> dbt 建模、测试和血缘
                                      │
                                      └─> DuckDB / Metabase
```

若未来采用该候选管道，Airbyte 负责普通 Ads 的分页、限流、增量状态和标准
回补，dlt source 补 Airbyte 不覆盖的 GMV Max 专用链路，dbt 负责建模、测试
和血缘。PostgreSQL 是供数和真相源查询入口；对象存储保留可重放的原始响应；
Parquet 按 `dt` 分区，避免把首次拉取结果永久冻结。启用前须另立决策和迁移，
不得并行制造第二个采集所有者。

## 两层设计

### 架构层

- 统一主体、店铺、SKU、广告账户、广告计划、素材、交易、履约和事件主键。
- 所有经营事实保留来源、采集批次、事件时间、写入时间和幂等键。
- 所有业务域使用统一 bronze、silver、gold 分层和质量门禁。
- 多店铺通过 `shop_id` 隔离。不同地区通过店铺维度关联币种、时区和地区。
- 敏感凭据不进入数据湖、数据库、上下文、报告或日志。

### 实施层

当前生产范围仍是 SG 单店。Shop、Ads 只读采集和 WMS 只读域已落物理表；
仓库写入、财务域、多店和 Marketing API 未开放。新域须经过目录、迁移、
受控执行器、验证和运行所有权决策后启用。

## 逻辑数据域

目标底层模型包含 18 个逻辑表：

| 域 | 逻辑表 | 本轮写入 |
|---|---|---|
| 基础实体 | `dim_entity`、`dim_shop`、`dim_sku` | 仅广告所需行 |
| 广告 | `dim_ad_account`、`dim_shop_ad_account`、`dim_campaign`、`fact_ad` | 是 |
| 广告素材与合规 | `dim_creative`、`dim_compliance` | 仅广告切片所需行 |
| 运营 | `ops_alert` | 是 |
| 原始对象 | `raw_object` | 是 |
| 预留交易与履约 | `dim_warehouse`、`fact_ledger`、`fact_refund`、`fact_aftersale`、`fact_inventory`、`fact_parcel`、`fact_tracking_event` | 否 |

`vw_sku_refund_rate` 与 `vw_sku_unit_economics` 保留为后续业务视图定义，本轮
不启用。表中的逻辑名不是已执行迁移；物理字段、键、索引和分区将在进入对应
实施阶段前形成可审计 SQL。

## A1–A8 来源与落表

| 功能 | 来源 | 落表或输出 |
|---|---|---|
| A1 账户与授权 | 官方 Ads 只读链路与 GMV Max 店铺能力 | `ads`、`ad`、`ad_workflow` 官方落表 |
| A2 可投商品池 | 已接 Shop API；`/store/product/get/`；SPU 到 SKU 映射 | `dim_sku` 子集 |
| A3 授权素材池 | `CreativeAssetsVideos`、`SparkAds`、GMV Max 素材状态 | `dim_creative` |
| A4 计划配置创建 | 只冻结接口契约 | 不启用 |
| A5 计划状态审核 | `Campaigns`、`Ads`、GMV Max 计划状态 | `dim_campaign` |
| A6 广告效果 | 普通 Ads 日报；GMV Max `/gmv_max/report/get/` | `fact_ad` |
| A7 报表供数 | PostgreSQL 查询与不可变 Parquet | 当前已发布；DuckDB、Metabase 未部署 |
| A8 异常告警 | A1 完整性、新鲜度、运行健康与授权状态 | `ops` 工单和健康快照 |

广告接口返回的 SPU 使用 `item_group_id` 关联 Shop 商品池。没有 Shop API
映射时不得从广告素材名称猜 SKU。

## 口径边界

- GMV Max 使用专用报表，不用普通 Ads 报表推算。
- 广告效果按互动日记录，店铺订单按下单日记录；两列分存，不混算。
- 报告延迟、归因窗口和回补策略必须作为管道参数，不得写死在分析 SQL。
- 公共资料提出的约 11 小时延迟、至少 3 天归因窗口和具体限流错误码，须在
  P0 或 P1 用官方当日文档及真实响应复核。
- 归因收入包含平台定义的归因订单，不等于利润、结算或保本 ROAS。
- 成本、货值、履约摊销、预算、止损、保本 ROAS 和利润本切片不计算。

## 后续扩展条件

Marketing API、Airbyte、dlt、dbt、DuckDB、Metabase、完整财务域和多店均未
部署。后续启用必须逐项满足：官方权限、目录门禁、数据库迁移、单一调度
所有者、无外部写验收、证据登记和用户确认。授权缺失或运行证据不足时保持
阻塞，不以脚本或报告声称已完成。

## P0 所需输入

- TikTok Marketing API 生产 OAuth 授权及所需 scopes。
- 已获授权的 `advertiser_id`。
- GMV Max 店铺列表和报表读取权限。
- 一个已知的 GMV Max 店铺、日期范围和后台页面数值，用于小样本对账。
- 如店铺列表要求专属授权，提供当前绑定关系或授权待办。

凭据只进入隐藏凭据库。聊天、报告和代码只记录凭据是否存在、权限结果和
非敏感账户标识。

## 文件现状

附件列出的 7 个历史 Markdown/SQL 文件多数不在 canonical 项目和下载目录。
本轮不创建空壳文件，不声称已修改缺失文件。目标设计先落在本文档和
`DEC-0005`；实际 Schema、管道和提示词在对应实施阶段生成并审计。

## P0-F 官方导出备用来源

Marketing API 暂不可用时，`DEC-0006` 增加文件导出路线：

```text
Seller Center / Ads Manager 官方界面导出
→ 不可变原件归档与 SHA-256
→ 真实样本 Schema
→ 批次、幂等、字段校验与口径对账
→ 与 API 路径共用的 Parquet、PostgreSQL 和 dbt 分层
```

来源适配器分为 `file_export` 与 `api`。两条路线只替换采集层，不改变主体、
店铺、商品、广告计划、素材和事实表的底层边界。Marketing API 获批后增加
`api` 适配器，不回写或删除历史文件导入批次。

P0-F 已捕获 `product_data` 和 `creative_data` 两个 Seller Center GMV Max
报表家族。两者都先落不可变原件、清单和版本化规范化 Schema，再进入原始层。
Creative 行以活动、平台商品、创意类型和创意 ID 为候选身份；商品卡片没有
创意 ID，必须保留类型和源行号。授权类型标签不等同当前审核或广告资格。
文件样本当前只完成规范化与算术校验，不写生产广告事实表。

文件导出暂不提供实时余额、实时拒审和程序化创建广告能力。A8 对该路线只
告警文件缺失、过期、解析失败、字段变化和批次重复。A4 边界不变。
