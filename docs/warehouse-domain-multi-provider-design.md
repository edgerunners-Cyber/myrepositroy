# 多仓库系统接入框架

状态：总体框架已部分实现。标准 WMS 域、服务商注册、能力目录、同步运行与游标、
Webhook、来源问题、连接覆盖、映射、对账和维护生命周期已落物理表；Boostware
是首个启用并完成只读验证的适配器。新增其他 WMS 服务商仍按本文边界扩展，
尚未接入的服务商不得视为已支持。

新系统的分阶段登记、门禁和命令见
`docs/wms-new-provider-onboarding.md`。未实现 adapter 的厂商只能停留在草稿或
协议待补齐阶段，不能启用来源账户。

具体接入协议见 `boostware-warehouse-module-design.md`。该文档描述首个 WMS
适配器，不替代仓库域本身的边界。当前只开放 SG 单店只读范围；仓库写入、
面单下载、批量批准和财务成本保持禁用或 `NULL`。

## 1. 设计结论

仓库域是数据中台的一级业务域。Boostware 是其中一个 WMS 服务商。后续还会接入
其他 WMS、第三方仓、ERP 仓储模块或仓库门户。

核心分层：

```text
仓库服务商 A ──┐
仓库服务商 B ──┼─> 标准 WMS 适配器接口
仓库服务商 C ──┘              │
                               ↓
                       统一仓库域 wms
                               │
          ┌────────────────────┼────────────────────┐
          ↓                    ↓                    ↓
    仓库经营视图          TikTok 跨域对账        运维与 Agent
```

服务商差异留在适配器。库存、仓库、商品、入库、出库、包裹、退货和对账使用统一
仓库域模型。不能把 Boostware 的字段、状态或同步方式变成整个仓库模块的固定结构。

## 2. 统一仓库域

### 2.1 控制层

```text
wms.provider
wms.source_account
wms.provider_capability
wms.sync_plan
wms.sync_run
wms.sync_cursor
wms.webhook_delivery
wms.schema_drift
wms.source_issue
```

每个来源账户必须记录：

```text
provider_code
source_account_id
external_tenant_id
display_name
region
timezone
default_currency
credential_ref
capabilities_version
enabled
```

业务表不按服务商分 schema。所有核心表带 `provider_code` 和
`source_account_id`，内部主键使用中台生成的稳定 ID，外部 ID 单独建唯一约束。

### 2.2 仓库与商品主数据

```text
wms.warehouse_location
wms.warehouse_source_record
wms.item
wms.item_identifier
```

一个物理仓可以由一个或多个系统记录。TikTok 店铺、WMS、第三方仓和 ERP 可能使用
不同仓库 ID。因此“物理仓”“系统里的仓记录”“服务商账户”分别建模。

仓库映射记录：

```text
physical_warehouse_id
provider_code
source_account_id
external_warehouse_id
relation_type
valid_from
valid_to
evidence
approval_status
```

商品使用内部 `item_id`。外部身份由以下字段唯一定位：

```text
provider_code + source_account_id + external_item_id
provider_code + source_account_id + external_sku
```

UPC、EAN、SKU、商家编码和 central code 作为辅助标识保存，不单独决定合并。

### 2.3 库存

```text
wms.inventory_balance_observation
wms.inventory_lot_observation
```

标准数量字段只在服务商提供对应语义时写入：

```text
on_hand_quantity
allocated_quantity
quarantined_quantity
available_quantity
in_transit_quantity
```

每个数量同时保存 `measure_kind`、单位和官方字段来源。不同系统的
`available` 可能表示可承诺量、未分配量或渠道可售量，不能仅凭字段名称合并。

服务商不提供某数量时写 `NULL`。不得从其他数量反推并冒充官方值。批次行单独
保存批次号、效期和官方状态。

### 2.4 入库

统一对象：

```text
wms.inbound_order
wms.inbound_line
wms.receipt_line
```

标准事实包括来源单号、仓库、预计到仓、状态、预期量、实收量、合格量和不良量。
ASN、GRN、采购入库单等叫法由适配器映射为统一对象，并保留原状态码。

### 2.5 出库与履约

```text
wms.outbound_order
wms.outbound_line
wms.shipment_package
wms.tracking_event
```

分别保存 WMS 出库单状态、包裹状态、承运商轨迹和 TikTok 订单状态。一个订单可拆
多包，一个包裹也可包含多行，不能把订单号、包裹号和运单号当成同一个键。

### 2.6 退货

```text
wms.return_order
wms.return_line
wms.return_receipt_line
```

分别保存退货申请、仓库实收、质检结果和最终回库或隔离量。TikTok 退款完成不能
替代仓库退货实收。

### 2.7 映射与对账

```text
wms.external_record_link
wms.channel_catalog_mapping
wms.inventory_authority
wms.reconciliation_run
wms.reconciliation_result
```

TikTok 订单、退款、商品和库存分别与标准仓库对象建立带证据的链接。一切跨来源
连接必须可追溯到两端记录、映射规则、确认人和有效期。

## 3. 来源权威与防重复统计

接入多个仓库系统前，先登记库存权威范围：

```text
shop/channel
physical warehouse
inventory segment
authoritative provider/account
valid_from
valid_to
reason
```

例如同一批库存同时出现在两个系统时，不能把两边数量相加。系统按权威范围选择
主来源，其他来源仅作对照。

库存权威还可以按范围细分：

- 自营仓实物库存
- 第三方仓可承诺库存
- 在途库存
- 隔离与待检库存
- 平台店铺可售库存

只有这些范围互不重叠时才能汇总。范围不明确时显示“不可汇总”，不输出总库存。

服务商迁移或切换期间允许双源观测，但同一范围只能有一个权威来源。切换生效时间
必须记录；旧来源保留历史，不删除。

## 4. 服务商适配器

每个服务商实现同一个只读适配器合同：

```text
describeCapabilities()
validateCredentials()
refreshCredential()
discoverAccountsAndWarehouses()
listRecords(dataset, page, cursor, window)
getRecord(dataset, externalId)
decodeOfficialRecord()
verifyWebhook()
mapErrorAndRateLimit()
```

适配器输出标准对象和官方来源元数据。服务商原生字段、状态码和枚举始终保留，
规范状态只作为额外映射。无法可靠映射的状态保持未映射，不能强行归类。

每个适配器必须声明能力：

- 认证方式和令牌生命周期
- 支持的数据对象
- 增量方式和日期字段语义
- 分页方式和每页上限
- Webhook 事件、验签、重试和乱序规则
- 字段单位、时区、币种和状态字典
- 数据延迟及官方更新时间字段
- 限流、配额和批量读取限制
- 是否提供批次、效期、预留、隔离或在途库存
- 是否存在 PII、面单或签名 URL

调度器只读取适配器能力，不写服务商条件分支。核心模型不增加 `boostware_*` 等
服务商专用列。确实跨服务商通用的新概念才进入标准模型；单服务商特有字段进入
经白名单校验、带命名空间和版本的服务商扩展。

## 5. 统一同步框架

```text
调度器
  -> 服务商适配器
  -> 官方响应与证据
  -> 隐私过滤和规范化
  -> 不可变观测
  -> 当前态
  -> 变化事件与补偿
  -> 对账与运维
```

所有服务商共用运行记录、重试、游标、新鲜度、哈希变化和完整性检查。认证方式、
分页、状态枚举和 Webhook 留在适配器。

同步仍采用“定时对账保证完整，Webhook 加速发现”。Webhook 只入队并触发官方详情
读取，不直接成为不可核验的最终当前态。各服务商可按官方能力配置不同频率。

每条观测至少包含：

```text
provider_code
source_account_id
dataset
external_record_key
record_hash
fetched_at
official_occurred_at
official_updated_at
run_id
source_object_sha256
adapter_version
schema_version
```

相同业务哈希不新增版本。官方修改新增观测和变化事件。旧观测不可修改。

## 6. 代码与存储隔离

代码按职责分开：

```text
lib/wms/core/                    标准对象、校验、同步、对账
lib/wms/providers/boostware/      Boostware 协议适配器
lib/wms/providers/<provider>/     后续服务商
config/wms/providers/<provider>/  非秘密配置和能力声明
.secrets/wms/<provider>/           DPAPI 凭据与令牌
```

数据库：

```text
wms.*       多服务商共用的标准仓库域
wms_raw.*   各服务商官方原始对象的受限、加密隔离层
ops.*       共用维护、变化、工作单和审批显示
```

完整原始对象可能包含收件人 PII、备注或签名 URL。原始层必须加密隔离并限制访问。
标准业务表只接收白名单字段。面单和下载签名不进入任何普通表或日志。

## 7. TikTok 对账

TikTok 域保持独立。仓库域通过已批准映射提供：

- 商品与 SKU 映射覆盖率
- 平台可售库存与各仓库权威库存
- TikTok 订单与标准出库单、包裹
- TikTok 退款与仓库退货、质检和回库
- 订单状态、包裹轨迹和退货状态的来源时间差

未映射、未匹配、来源过期和无法解释的差异进入工作单。系统不自动改 TikTok 库存，
不自动调平仓库账，不调用任何仓库写接口。

## 8. 运维审批台

运维台先按仓库域展示，再允许按服务商筛选：

```text
仓库域
  来源健康
  仓库与账户
  库存对照
  入库
  出库与履约
  退货
  映射审批
  对账差异
  变化记录
```

服务商只是来源维度，不是独立页面孤岛。每个数值显示服务商、账号、仓库、数据时间
和官方来源。不同服务商数量不可汇总时，页面明确显示不可汇总原因。

## 9. 新仓库系统接入流程

1. 登记服务商、账户类型、覆盖地区和业务范围。
2. 保存官方文档版本、OpenAPI、字段和状态字典。
3. 声明服务商能力、库存语义、时区、币种和数据延迟。
4. 确定它管理的物理仓和库存权威范围。
5. 实现只读认证、分页、增量、详情和错误适配器。
6. 用脱敏固定样例验证标准对象映射。
7. 接入同步框架、观测层、当前态和新鲜度。
8. 建立仓库、SKU、订单、包裹和退货映射。
9. 完成重复、变动、限流、失败、乱序和补偿测试。
10. 开启只读采集，再加入 Webhook 和对账投影。

接入新服务商原则上只增加一个新 adapter、配置和测试。若需要修改仓库域核心表，
先证明出现了跨服务商通用的新业务概念。

## 10. 首期实施

先建立与服务商无关的 `wms` 核心和适配器合同。Boostware 作为第一个参考适配器，
验证：

```text
认证与自动刷新
仓库和商品主数据
逐仓库存与批次
入库、出库、包裹和退货
变更发现与同步补偿
TikTok 映射与库存对账
运维审批投影
```

Boostware 跑通后，第二个仓库系统应复用核心、调度、观测、对账和页面，只新增
协议适配与能力差异，不能复制一套仓库模块。
