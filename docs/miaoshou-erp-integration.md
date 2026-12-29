# 妙手 ERP MCP 只读仓库接入

状态：已通过真实只读验证并进入统一小时调度。来源与 Boostware 完全隔离。

## 来源身份

- provider：`miaoshou_erp`
- source account：`miaoshou_erp.sg.primary`
- source account ID：`9d66df66-834e-4401-b360-bc2e6f178652`
- MCP：`https://j.erp.91miaoshou.com/mcp`
- 协议：Streamable HTTP MCP，`2025-03-26`
- 服务器：`miaoshou-erp-mcp 1.0.0`
- 认证：`X-Mcp-Key`，密钥只在
  `.secrets/wms/miaoshou_erp/mcp-key.dpapi`
- 原始响应：`data/wms-encrypted/miaoshou_erp/`，使用独立 DPAPI 加密密钥

任何 API Key、Token 或具体密钥值不得进入项目文件、日志、报告或聊天。

## 当前已开放

| 能力 | 官方只读工具 | 落库 |
|---|---|---|
| 自营仓 | `ewmWarehouseFetchSearchWarehousePage` | `wms.warehouse_source_record` |
| 单品/组合 SKU | `ewmGoodsGoodsSkuSearchGoodsSkuPage` | `wms.item_source_record` |
| 多规格商品详情 | `ewmGoodsFetchGetGoodsInfo` | `wms.item_source_record` |
| 自营仓库存 | `ewmStorageWarehouseSearchGoodsSkuWarehousePage` | `wms.inventory_balance_observation` |
| 出入库流水 | `ewmGoodsOutInFetchSearchGoodsSkuWarehouseLogPage` | `wms.provider_auxiliary_observation` |
| 商品周转 | `ewmStatGoodsTurnoverDataSearchGoodsTurnoverDataPage` | `wms.provider_auxiliary_observation` |
| 供应商 | `ewmSupplierFetchSearchSupplierPage` | `wms.provider_auxiliary_observation` |
| 采购单 | `ewmGoodsPurchaseOrderFetchSearchGoodsPurchaseOrderPage` | `wms.provider_auxiliary_observation` |
| 第三方仓授权 | `ewmThirdWarehouseFetchSearchThirdProviderAuthPage` | `wms.provider_auxiliary_observation` |
| FBT/FBA 平台仓 | `ewmThirdWarehouseFetchSearchPlatformWarehousePage` | `wms.provider_auxiliary_observation` |
| 商品销售统计 | `ewmStatGoodsSaleDataSearchGoodsSaleDataPage` | `wms.provider_auxiliary_observation` |
| 订单商品统计 | `orderDataOrderStatSearchItemStatList` | `wms.provider_auxiliary_observation` |
| 退货退款列表 | `orderAfterSalesFetchOrderReturnList` | `wms.provider_auxiliary_observation` |

真实首轮数据：

- 3 个自营仓；
- 列表返回 174 个单品 SKU、31 个组合 SKU，另有 7 个多规格 SKU 通过商品详情补齐，共 212 条；
- 201 条当前仓库存，涉及 2 个有库存的仓。
- 105 条出入库流水；
- 最近 30 天 62 条商品周转统计；
- 17 个供应商安全摘要；
- 1 张采购单及安全 SKU 数量摘要。
- 最近 30 天 3 条商品销售统计、54 条订单商品统计、4 条退货退款记录。
- 第三方仓授权和 FBT/FBA 平台仓当前官方总数均为 0；读取合同已验证，不伪造仓库。

普通投影只保留仓库和 SKU 身份、状态、尺寸、数量与官方字段映射。采购价、最后采购价、
订单金额、佣金、运费成本、结算金额、买家消息、备注、收货地区、图片 URL 和清关金额
不进入普通表。

`onHand/available/allocated/in_transit` 来自官方 `stockNum/availableStockNum/`
`lockedStockNum/onWayNum`。`onPlanNum` 保留在安全数量和语义 JSON 中，不与在途混算。
未提供的隔离量保持 `NULL`。

## 明确未开放

包裹列表虽然可读取第一页，但官方接口存在深分页缺陷：

- 未过滤总数返回 3,139；
- 第 154 页后到第 155 页只返回 10 条而不是 20 条；
- 再请求第 156 页要求 `shopId`；
- 按当前 10 个 TikTok 店铺过滤后的合计与未过滤总数不一致。

因此 `shipment_package` 在 provider capability 中保持 `unsupported`，普通包表不伪造
完整数据。

取消订单接口的 `total=65`，但第 2 页重复第 1 页同一批 20 条记录，后续页继续重复；
因此 `after_sales_cancel` 也保持 `unsupported`，采集器不写入不完整快照。

新版销量分析工具 `orderDataGoodsSkuSaleSearchSaleList` 返回官方
`responseParseError`，保持 `unsupported`。订单按天统计工具当前只返回空汇总结构，
保持 `unknown`。第三方仓库存需要实际授权仓 ID 才能验证分页和记录结构，当前保持
`unknown`。这些阻塞都不影响上表已列出的只读能力。

专项缺口审计：

```powershell
node scripts/probe-miaoshou-erp-gaps.mjs
```

证据：`reports/miaoshou-erp-gap-verification-v1.json`，evidence SHA-256
`ff7320a35cac622799ff1bc2b74267522d6133d755da484fdfb6ebba96225ff1`。

- 包裹按最大 15 天窗口扫描 `2026` 年，未过滤 TikTok 总数 3,010；26 个分窗合计
  2,978，仍少 32 条，不能证明分区并集完整。长窗口官方明确拒绝超过 15 天。
- 取消单 30 天总数 65；第 1、2 页各回 20 条且第 2 页新 ID 为 0。按天拆分为 30 个
  窗口后合计仍为 65，但单日最高 24 条；该日第 2 页新 ID 仍为 0，最多只能证明前
  20 条。
- 订单按天统计返回 success，但 `list`、`total`、`sumData` 可用字段均为空。
- 第三方仓授权、FBT、FBA 当前总数均为 0，第三方库存工具返回安全码
  `PROVIDER_TYPE_UNSUPPORTED`。
- 新版销量分析聚合查询返回 `RESPONSE_PARSE_ERROR`；逐店探测 9 店成功、1 个当前
  TikTok SG 店铺持续解析失败，且成功店铺该窗口返回 0 行。不能用 9 店结果冒充
  完整 10 店。

## 写入能力目录

妙手相关的 20 项写入已登记到
`config/wms/write-capabilities/miaoshou_erp.json`：

- 商品新增、修改、安全库存；
- 入库申请、出库申请；
- 采购单新增、修改、取消、结束、运单；
- 供应商新增、修改；
- 包裹申请运单、设置物流、下载面单、发货、备注、报关。

官方 MCP 工具 schema 已在 `2026-12-29.1` 版本核验并固定 SHA-256：
`0f94d3174a01c16cd96a78427487f76f7b1a55e5d80e1b87f830843d9b5fd110`。
20 项能力均绑定 `miaoshou_erp-contracts.json` 中的参数 JSON Schema 和只读回读
契约，目录状态为受控执行的 `enabled`；这不代表自动发送或已执行真实写入。

每份执行计划必须同时包含：

- capability 与精确 toolName；
- 已审核参数 schema 版本和契约目录 SHA-256；
- 目标引用和完整参数 JSON；
- 官方只读回读工具、参数、JSON Pointer 和期望值；
- 规范化 SHA-256 计划哈希；
- 与申请人不同的审批人；
- 60 分钟审批有效期。

执行前事务锁定计划并写成 `dispatching`，只允许发送一次。调用后必须执行只读回读：
匹配才记为 `succeeded`；不匹配记为 `readback_mismatch`；传输或工具结果不确定记为
`outcome_unknown`，禁止自动重试。执行前重新校验存储计划哈希、参数 schema、回读
契约和与申请人不同的审批人。

```powershell
npm run wms:miaoshou:writes
npm run wms:miaoshou:write-workflow -- catalog
```

计划、审批和单次发送命令：

```powershell
npm run wms:miaoshou:write-workflow -- plan `
  --capability=<id> --target=<exact-object> `
  --arguments-json=<json> --readback-json=<json> --actor=<requester>

npm run wms:miaoshou:write-workflow -- approve `
  --plan-id=<uuid> --actor=<different-reviewer>

npm run wms:miaoshou:write-workflow -- execute `
  --plan-id=<uuid> --actor=<executor>

npm run wms:miaoshou:write-workflow -- expire `
  --actor=<operator>

npm run wms:miaoshou:write-workflow -- recover `
  --stale-after-minutes=5 --actor=<operator>

npm run wms:miaoshou:write-workflow -- reconcile `
  --plan-id=<uuid> --actor=<reviewer>
```

`expire` 只把过期的 `approved` 计划改为 `expired`。`recover` 只把超过阈值仍未回读的
`dispatching` 改为 `outcome_unknown`，不会重发。`reconcile` 只调用只读工具核对
`outcome_unknown`；匹配才确认 `succeeded`，不匹配继续保持未知。

当前提交没有创建真实执行计划，妙手真实写入仍为 0。

## 与其他模块的对接

- 来源与调度：`miaoshou-erp-sg.miaoshou.warehouse_core.read` 小时任务已启用并真实成功。
- 映射：77 条 `miaoshou_erp` 精确 SKU 提案经 owner 明确确认后全部批准，审批证据绑定
  当前 TikTok/WMS 哈希与 `owner-chat`。审阅与状态审计按 provider/source account 隔离；可用
  `npm run wms:mapping:audit -- --provider-code=miaoshou_erp` 只读核对。
- 库存权威：上海万色 `285868` 与东莞万色 `285871` 两条 sellable 提案均经 owner 明确
  确认批准。
- 对账：妙手 inventory 对账运行 `3e4328bc-8eea-44b4-99c1-d5e353169356` 成功，读取
  77 条批准映射和 2 条批准权威。默认 30 分钟新鲜度门禁标记 `source_stale=220`；
  另有 `quantity_mismatch=41`、`warehouse_scope_mismatch=11`、未匹配 4,690，
  没有自动调平，旧快照不得当作最终库存差异。妙手库存以稳定
  `goodsSkuId` 为身份，对账时通过 `wms.item_identifier.merchant_code` 解析商家 SKU。
- 自动维护：`scripts/maintain-wms.mjs` 逐个枚举已启用 WMS provider。每个 provider
  使用独立 `wms.maintenance_run` 记录、运行摘要、发现项键和工单 evidence；单个
  provider 失败不会阻断后续 provider。妙手维护只运行自身 manifest 声明的数据集，
  对账仅运行 `inventory`，不回退成 Boostware 的 ASN、订单、包裹或退货范围。
- 运维台：按 Provider 显示 Boostware 与妙手各自的仓、SKU、库存、辅助数据、映射、
  权威、失败、写计划、最近维护与最近成功时间。
- 写计划：`wms.controlled_write_plan` / `wms.controlled_write_event` 与 provider、
  source account、审批和执行台账关联。
- 原始对象：所有妙手 raw fetch 引用均落在
  `data/wms-encrypted/miaoshou_erp/`。
- 并发保护：同一来源账号和数据集用 PostgreSQL advisory lock 互斥；重叠运行返回
  `WMS_SYNC_IN_PROGRESS`，不创建 `sync_run`，不写重复观测。
- Parquet：妙手与 Boostware 的 WMS 当前态及安全辅助投影进入同一 Provider-neutral
  目录，仍保留 `provider_code` 和 `source_account_id` 隔离。

## 验证

```powershell
npm run wms:miaoshou:probe
npm run wms:miaoshou:collect
npm run wms:miaoshou:verify
```

验证证据：

- `reports/miaoshou-erp-readonly-verification-v1.json`
- evidence SHA-256：
  `cf5d1f3042cc0fc6ec723f2c1636846ae0185d91421ff3daefbed30c655372c5`
- 15 项支持读取探针全部成功；取消单缺陷检查确认前两页重复 20 条；
- 当前同步结果：3 仓、212 SKU、201 库存、105 流水、62 周转、17 供应商、
  1 采购单、3 销售统计、54 订单商品统计、4 退货记录，失败 0、真实写入 0；
- 连续第二次完整同步为 0 新增、0 变更、0 删除；
- 普通投影敏感/财务字段扫描 0；
- 每次运行新增的 raw object 全部位于妙手 provider 独立加密路径。

## 密钥保管与可选轮换

截图中曾出现明文 MCP 密钥。当前密钥只存在于截图和隐藏 DPAPI，项目不接受把密钥写入
其他位置。用户已明确选择保留现有密钥、不进行轮换；截图暴露风险由用户接受。
现有密钥继续从 DPAPI 隐藏读取，真实只读探针和验证均已再次通过。

未来如需轮换，可在妙手后台更换密钥后，在本机交互终端执行：

```powershell
npm run wms:miaoshou:rotate-key
npm run wms:miaoshou:probe
npm run wms:miaoshou:verify
```

轮换命令只接受本机 TTY 隐藏输入，界面仅显示 `*`，密钥经 stdin 进入现有 DPAPI
保护流程并保留旧密文历史。不要把新密钥发送到聊天、命令行参数、环境变量、普通文件
或日志。轮换后必须重新运行探针和验证。本次未执行轮换，也未读取密钥明文。
