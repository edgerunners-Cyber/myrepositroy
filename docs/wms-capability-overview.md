# WMS 能力总览 CLI

`wms:capabilities` 提供 Provider 隔离的只读能力盘点，用于确认每个仓库系统当前
支持什么、缺什么、数据有多少、还有哪些人工审核项。

```powershell
npm run wms:capabilities
npm run wms:capabilities -- --provider=boostware
npm run wms:capabilities -- --provider=miaoshou_erp
```

输出为单个 JSON，顶层固定包含 `read_only=true` 和
`external_writes_performed=0`。CLI 在 PostgreSQL `READ ONLY` 事务中查询，不发送
外部请求、不创建审批、不执行写入。

## 每个 Provider 的内容

- 注册信息：Provider 是否启用、adapter/manifest 哈希是否与本地合同一致。
- 读取能力：manifest 状态、数据库登记状态、支持/未知/不支持数量。
- 数据集：分页模式、页上限、详情能力、增量模式、当前状态和阻塞原因。
- 受控写入：是否存在已审核目录、合同版本与 SHA-256、领域/风险/状态统计，
  以及每项能力的目标状态和人工控制策略。目录存在不代表自动发送授权。
- 账号数据：每个来源账号分别显示 onboarding 阶段、最新全量同步、各数据集
  当前行数、SKU 映射和库存权威待审数量。
- 维护：最新 Provider 级维护状态、finding 数和未关闭工单数。

## 当前阻塞表达

妙手官方工具缺口以固定 reason code 输出：

- `shipment_package`: `official_deep_pagination_scope_defect`
- `after_sales_cancel`: `official_duplicate_page_payload`
- `sales_analysis_v2`: `official_response_parse_error`
- `order_stat_daily`: `official_empty_summary_payload`
- `third_party_inventory`: `authorized_warehouse_ids_required`

未知或不支持状态不会自动降级为可用。CLI 也不会把 pending 映射、库存权威或
写目录状态解释成批准。

## 数据边界

输出只从 manifest、写入目录和安全计数/状态查询投影固定字段。不会输出
API Key、Token、Cookie、DPAPI 路径、买家信息、地址、面单 URL、成本、利润、
通用 raw payload 或 SQL 明文。数据库异常只输出稳定错误码和 16 位 SHA-256
指纹。
