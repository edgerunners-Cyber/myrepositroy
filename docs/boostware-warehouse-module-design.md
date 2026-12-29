# Boostware 仓库模块与数据中台同步方案

状态：Boostware 单店只读接入已实现并验证。本文保留总体设计；当前真实基线、
映射与运行边界以 `context/current-state.md` 和
`reports/wms-real-readonly-baseline-v1.json` 为准。

已实现范围包括标准 WMS 域表、只读适配器、原始对象保存、列表和详情同步、
Webhook 接收、SKU/订单/包裹映射提案、逐项对账、维护编排和工单。Boostware
源账户已启用，SG 店铺独立接入。仓库写入、面单下载、批量批准和库存权威映射
仍禁用；批准映射与库存权威保持 0，未匹配记录保持 `unmapped_*`。

仓库账面库存与 TikTok 可售库存仍为独立事实。财务成本继续留空；缺少官方值
的字段保持 `NULL`。

## 1. 目标与边界

为 SG 单店增加独立 WMS 数据域，保存 Boostware 官方仓库库存、批次、入库、
出库包裹、退货入库和 SaaS 仓库主数据。仓库事实与 TikTok Shop 事实分别保存，
再通过可审计映射和逐项对账形成经营视图。

本模块只读 Boostware。禁止自动调用创建、更新、取消类接口，禁止自动调整
TikTok 库存。配送面单、电子面单地址、买家姓名、电话、邮箱、地址和订单备注
不进入业务表、日志、上下文或审批台。

仓库账面库存不等于 TikTok 可售库存，也不等于真实成本。可用量、分配量、
隔离量和在手量分别保留官方值。来源缺失保存为 `NULL`，不能改成零。

## 2. 官方接口范围

事实源为 Boostware Open API：

- `https://docs-open-api.boostware.sg/`
- `https://docs-open-api.boostware.sg/dist.yaml`
- `https://open-api.boostware.sg/v1`

本轮查证的官方文档版本为 `1.0.7`，限流为 `1000 requests/minute`。正式接入仍须
保存 OpenAPI 文档哈希，并用首个只读响应验证字段、分页、日期、时区和枚举。

### 2.1 只读端点

允许客户端接入：

```text
GET /merchant
GET /product/search
GET /product/{id}
GET /asn/search
GET /asn/{id}
GET /order/search
GET /order/{id}
GET /return/search
GET /return/{id}
GET /warehouse/list
```

每次搜索都保存分页元数据。已查证的官方上限：商品和订单搜索每页最多 100，
ASN 搜索每页最多 10；其他接口以实际 OpenAPI 契约为准。

永久禁用客户端路径白名单之外的端点，尤其禁止：

```text
GET /shipment-package/{id}/shipping-label/download
PUT /merchant
POST /product/bulk-create
PUT /product/bulk-update
POST /asn
PUT /asn/{id}/cancel
PUT /order/{id}
POST /order/bulk-create
PUT /order/{id}/cancel
PATCH /shipment-package/{id}/delivery-status
POST /return/bulk-create
PUT /return/{id}/cancel
PUT /return/{id}/tracking-number
```

API Key 即使带写权限，客户端也只实现只读白名单。不能用工具透传接口绕过白名单。

### 2.2 Webhook

官方事件：

```text
STOCK_UPDATE
ORDER_STATUS_UPDATE
LASTMILE_STATUS_UPDATE
ASN_STATUS_UPDATE
RETURN_STATUS_UPDATE
ORDER_AWB_REQUEST
```

建议先订阅前五类。`ORDER_AWB_REQUEST` 只用于展示人工待处理事项，不自动上传
AWB，不调用配送状态更新接口。

签名头为 `X-OPEN-API-FULFILLMENT-HMAC-SHA256`。使用 Secret Key 对官方规定的
请求数据计算 HMAC-SHA256，再将结果做 Base64 编码。实现前必须用官方文档和
固定签名样例确认签名原文是否为未修改的原始请求体。

接口要求 10 秒内响应 `200 OK`。接收器只做验签、最小字段检查和持久化入队，
业务拉取由异步工作进程执行。非 2xx、重定向和超时都会失败；官方最多以指数
退避重试 2 小时。定时对账负责补齐丢失事件。

## 3. API Management 配置

在 Boostware 后台创建专用 Key：

```text
名称：data-platform-sg-wms-readonly
用途：SG 单店仓库数据中台只读采集
Merchant：选择 Beauty with you SG 对应的仓库商户
状态：Active
```

若页面提供接口类别或权限勾选，只启用 Merchant、Product、Warehouse、ASN、
Order、Return 的读取权限。禁用所有创建、修改、取消、批量导入、面单下载和
配送回传权限。若页面没有分项权限，只用一个专用 Key，并由本项目的端点白名单
限制能力。

最快闭环先只做轮询。Callback URL 留空，Event Types 暂不启用，避免把仓库模块
卡在公网 HTTPS 接收端和部署上。接收器部署并验收后，再填写公网 HTTPS 回调地址
并启用上述五类事件。

API Key 和 Secret Key 只允许 Secret 首次创建时显示。不得把两者粘贴到聊天、
任务、文档或日志。导入时由本机交互式脚本读取隐藏输入，分别写入现有隐藏
DPAPI 凭据库：

```text
 .secrets/wms/boostware/api-key.dpapi
 .secrets/wms/boostware/secret-key.dpapi
 .secrets/wms/boostware/access-token.dpapi
 .secrets/wms/boostware/refresh-token.dpapi
```

数据库只保存 Key ID、令牌到期时间、刷新时间和状态，不保存密钥或 Token。

## 4. 令牌与客户端

首次认证使用：

```text
POST /token/connect
```

刷新使用：

```text
POST /token/refresh-token
```

官方说明 Access Token 有效 7 天，Refresh Token 有效 365 天。客户端在到期前
24 小时刷新；遇到当前令牌的 401 时，只允许重新认证一次再重试原请求。并发刷新
使用本地互斥锁，避免多个任务同时轮换令牌。

新 Token 先写入同卷临时文件，再原子替换 DPAPI 文件。若响应返回新 Refresh
Token，必须一并原子保存；是否轮换以真实首次认证响应和官方文档为准，不能假定。

HTTP 客户端统一处理 Bearer Token、超时、有限重试、`Retry-After`、429 退避、
响应大小上限和字段白名单。并发上限首版设为 4，低于官方 1000 RPM 限额。

## 5. 数据分层与表设计

新增 PostgreSQL schema `wms`，不覆盖现有 `raw`、`core`、`mart` 中的 TikTok
事实。数据流为：

```text
Boostware API / Webhook
  -> 加密受限原始对象与 SHA-256
  -> wms 不可变观测快照
  -> wms 当前态与业务视图
  -> wms 映射和对账
  -> ops 只读投影
```

完整官方原文可能包含收件人 PII，只能进入单独加密、访问受控的原始对象层。
普通业务表和维护队列在写库前按字段白名单脱敏。签名下载 URL 不保存；面单
下载接口不调用。

### 5.1 控制与证据表

```text
wms.source_account
wms.sync_run
wms.api_cursor
wms.webhook_delivery
wms.change_event
```

`sync_run` 保存来源、账户、数据集、窗口、起止时间、请求数、成功数、失败数、
分页是否完整、结果状态和错误摘要。只有完整成功后推进游标。

`webhook_delivery` 保存验签结果、事件类型、官方唯一标识或载荷哈希、首次和最近
接收时间、重试次数和处理状态。原始载荷不写普通日志。

### 5.2 主数据

```text
wms.warehouse_snapshot
wms.product_snapshot
wms.product_identifier
```

仓库只保留 `warehouse_id`、名称、状态和类型。商品保留 Product ID、SKU、UPC 集合、
central code、状态、单位、尺寸和重量。商品和 SKU 的官方身份优先使用 Product ID
与 SKU；UPC 和 central code 只作辅助证据。

### 5.3 库存与批次

```text
wms.inventory_snapshot
wms.inventory_lot_snapshot
```

库存事实键为：

```text
source_account + merchant_id + product_id + warehouse_id + recorded_at/run_id
```

分别保存 `availableQuantity`、`allocatedQuantity`、`quarantinedQuantity` 和
`onHandQuantity`。批次行另存数量、生产日期、到期日期、批次号、central code 和
官方合格状态。每个新观测都追加新版本；相同业务哈希不新增版本。

### 5.4 入库与 GRN

```text
wms.asn_snapshot
wms.asn_line_snapshot
wms.grn_line_snapshot
```

保存 ASN 号、采购单号、预计到仓日期、状态和行级预期、收货、合格、不合格数量。
GRN 另存实收日期、仓库、批次和效期。该域用于在途、短装、差异和供应提前期，
不代表采购成本。

### 5.5 出库与包裹

```text
wms.order_snapshot
wms.order_line_snapshot
wms.package_snapshot
wms.channel_reference
```

保留 WMS 订单号和状态、SKU 数量、包裹号、marketplace package ID、承运商、
跟踪号、末公里状态、打包时间、发货时间和重量。丢弃收件人、地址、备注、面单
URL 和电子面单 URL。

`channel_reference` 只保存可审核的 TikTok 订单、包裹与 WMS 订单号引用关系。
匹配必须来自官方引用号或人工确认，不能按时间或相似度猜测。

### 5.6 退货与 GRR

```text
wms.return_snapshot
wms.return_line_snapshot
wms.grr_line_snapshot
```

保存退货单、原订单号、状态、预期、实收、合格和不合格数量，以及仓库、批次、
GRN/GRR 号和关闭时间。TikTok 退款完成状态与仓库实收状态分别保存。

### 5.7 映射与对账

```text
wms.store_wms_account_mapping
wms.sku_mapping
wms.reconciliation_run
wms.reconciliation_result
```

账号映射明确绑定 TikTok Shop 与 Boostware Merchant。一个 Merchant 可以服务多个
店铺，因此不能假定一对一。

SKU 映射绑定：

```text
TikTok shop_id + product_id + sku_id
<-> Boostware merchant_id + product_id + sku
```

映射保存候选证据、状态、确认人、确认时间和版本。状态为 `proposed`、`approved`
或 `rejected`。未批准映射不进入自动对账。多个 UPC、组合 SKU、替换 SKU 和虚拟
SKU 必须单独建模。

所有观测表至少保留以下元数据：

```text
source_system
source_account_id
record_key
record_hash
fetched_at
occurred_at
official_updated_at
run_id
source_endpoint
source_object_sha256
schema_version
```

官方没有更新时间时 `official_updated_at` 为 `NULL`。`fetched_at` 只能说明系统
何时看见数据，不能冒充官方业务更新时间。

## 6. 同步与变更发现

主方案是“定时对账保证完整性，Webhook 缩短发现延迟”。Webhook 不是唯一事实源，
也不能替代全量或增量对账。

建议频率：

| 数据 | 首版轮询 | Webhook 后动作 |
|---|---|---|
| 仓库列表 | 每日 | 无 |
| 商品与逐仓库存 | 每 15 分钟，每日全量复核 | 拉取该 Product 详情 |
| ASN / GRN | 每小时或每日，按每页 10 慢速分页 | 拉取该 ASN 详情 |
| WMS 订单 | 每 15 分钟窗口，并刷新未终态订单，每日回看 | 拉取该 Order 详情 |
| 包裹和末公里 | 每 15–30 分钟补漏 | 拉取关联订单详情 |
| 退货 / GRR | 每 15–30 分钟并每日全量补漏 | 拉取该 Return 详情 |

最终窗口和终态枚举以首个官方响应及 OpenAPI 为准。若订单搜索日期只表示创建
时间，就不能声称该搜索能直接发现旧订单状态变化。此时必须轮询刷新未终态订单，
并用每日回看和 Webhook 补漏。

同步规则：

1. 每个来源记录最近成功拉取、最近完整分页和最近变化时间。
2. 相同记录的规范化业务字段哈希不变，不新增版本。
3. 哈希变化时追加新观测和 `wms.change_event`，不覆盖旧观测。
4. 官方更正数据只生成新版本。当前视图只读最新完整、验签或官方 GET 成功的观测。
5. Webhook 不直接覆盖当前态；它触发官方详情 GET 或进入待核验队列。
6. 乱序事件不能按事件显示时间覆盖较新的官方 GET 结果。
7. 重复事件以官方事件 ID 优先幂等；没有官方 ID 时仍保留投递记录，再通过详情
   GET 的结果哈希保证业务写入幂等。
8. 失败任务不推进游标。超时、限流和部分分页失败进入补偿队列。
9. 每日运行完整性检查，比较搜索总数、分页条数、已处理条数和详情失败数。

## 7. 对账规则

### 7.1 库存

TikTok 可售库存与 Boostware 逐仓可用量并列展示，不合成一个“真实库存”。

差异只记录输入和时间：

- TikTok `stock=0` 不能推断广告停投资格。
- WMS `availableQuantity` 不等于所有渠道都可售数量。
- 平台订单尚未进入 WMS、WMS 已分配未发货、隔离、退货未回库、同步延迟都要
  作为解释输入，不能直接从来源库存中扣减。

每一组对照标记为：

```text
consistent
timing_difference
allocation_difference
unmapped
stale_source
unreconciled
```

若官方字段之间出现 `onHandQuantity = availableQuantity + allocatedQuantity +
quarantinedQuantity` 不成立，只记录 `formula_variance` 并保留官方原值，不能
为了让公式成立而修改数据。

### 7.2 订单、包裹和退货

- TikTok 订单行只与经审核的 WMS 订单或包裹引用匹配。
- 已付款不等于 WMS 已接单，WMS 已发货不等于 TikTok 订单已完成。
- TikTok 包裹状态、Boostware 末公里状态和承运商轨迹分别保留来源。
- 已退款不等于仓库已实收，退货实收也不等于款项已退回。
- 多件订单和拆包订单按行及包裹引用逐项对账，不按订单总额平均分配。

### 7.3 入库

检查 ASN 预期量、实收量、合格量、不合格量和短装量。缺少重量、成本或采购价格
时保持 `NULL`。效期和批次只作仓库事实，不推断商品质量。

## 8. 运维审批台

审批台增加只读 `仓库` 域：

- 账户与同步：最新成功、完整分页、令牌到期、限流、失败任务。
- 库存：按仓库和 SKU 显示四类官方数量及 TikTok 对照。
- 差异：未映射 SKU、未匹配订单、短装、隔离、过期风险、未解释差异。
- 入库：ASN 在途、预计到仓、实收和 GRN。
- 出库：WMS 状态、包裹、末公里和 TikTok 对照。
- 售后：退款与仓库实收入库的时间差和数量差。
- 变化：官方记录哈希变化、来源、发现时间和前后值。

页面只展示白名单业务字段。页面按钮不构成写入 Boostware 或 TikTok 的权限。
本模块不增加库存调整、面单上传、取消订单或创建 ASN 的按钮。

## 9. 分阶段实施与验收

### P0：设计与契约

保存官方 OpenAPI 和 Webhook 文档快照、SHA-256、版本和验证时间。建立脱敏夹具。
不保存真实 PII。

验收：客户端只有 10 个只读 GET 路径；写路径、面单路径和任意透传在测试中失败。

### P1：凭据、令牌和只读烟测

用户通过本机隐藏输入把 Key 存入 DPAPI。依次读取 Merchant 和 Warehouse。只有
验证成功后才拉取商品、库存、订单、ASN 和退货。

验收：日志无密钥和 Token；到期前刷新成功；401 只重认证一次；并发刷新只发生
一次；429 遵守退避。

### P2：仓库主数据与库存闭环

先落仓库、商品、SKU、逐仓库存和批次，建立 freshness、哈希变化和当前态视图。
这是最快得到可用仓库闭环的一层，不依赖 Webhook 和公网服务。

验收：重复响应零新增版本；字段变化只新增一个版本；完整分页失败不推进游标；
四类库存数量可追溯到单次官方响应。

### P3：入库、出库和退货闭环

加入 ASN、GRN、订单、包裹、退货和 GRR，建立显式渠道引用和未匹配队列。

验收：不保存 PII 和面单 URL；订单、包裹、退款的行级对应可解释；未匹配不会
自动合并。

### P4：Webhook 加速

部署公网 HTTPS 接收器后再把 Callback URL 写入 Boostware 并启用事件。接收器
验签后 10 秒内完成持久化入队，工作进程再拉官方详情。

验收：错误签名拒绝；重复投递只产生一次业务结果；乱序不覆盖较新官方 GET；
停发 Webhook 时定时任务仍能在 SLA 内补齐。

### P5：对账和运维台

启用 SKU 映射审批、库存对照、订单与退货差异、供应入库差异和只读仓库页面。

验收：所有差异可追到来源记录、哈希、拉取时间和映射证据。无来源依据的数值
保持 `NULL`，未解释差异不自动调平。

## 10. 当前下一步

1. 用户按第 3 节创建专用只读 Key。首阶段 Callback URL 留空，不启用 Webhook。
2. Key 创建后，通过本机隐藏输入写入 DPAPI，不在聊天中发送。
3. 客户端只做 `/token/connect`、`GET /merchant`、`GET /warehouse/list` 三步烟测。
4. 烟测通过后实施 P2 库存闭环，再实施 P3 和 Webhook。

在真实凭据进入隐藏库前，本方案不宣称 Boostware 已连接或仓库数据已同步。

## 11. 当前实现状态（2026-12-29）

前文为设计演进记录。当前 Boostware 已通过独立 DPAPI 凭据接入，完成只读采集、
映射审批、库存权威、对账、维护工单和 Parquet 投影；外部写入仍为 0。

详情补数策略：

- 待刷新记录按最旧 `fetched_at`、再按 `external_id` 排序，避免字母序尾部饥饿。
- 单批仍为 96、并发与 dataset/record lock 不变。
- 首批满 96 且成功后，最多执行 1 个有界追补批次（单批仍不超过 96，总上限 192）；
  追补失败立即按 fail-closed 合并。
- 真机验收 `cd90827c-19c3-4309-8c6e-a432416d456e`：`detailCount=110`、
  `detailBacklog=0`、`findings=0`，P2 工单 `#35` 自动 resolved，外部写入 0。
