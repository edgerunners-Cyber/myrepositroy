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
| 自营仓库存 | `ewmStorageWarehouseSearchGoodsSkuWarehousePage` | `wms.inventory_balance_observation` |

真实首轮数据：

- 3 个自营仓；
- 174 个单品 SKU、31 个组合 SKU，共 205 条 SKU；
- 201 条当前仓库存，涉及 2 个有库存的仓。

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
完整数据。包详情、采购、出入库、周转、销售统计和售后等工具尚未纳入 allowlist；
它们的写工具全部默认禁止。

## 验证

```powershell
npm run wms:miaoshou:probe
npm run wms:miaoshou:collect
npm run wms:miaoshou:verify
```

验证证据：

- `reports/miaoshou-erp-readonly-verification-v1.json`
- evidence SHA-256：
  `ab5682d4964995acea426e1500195b037f35e2dba27f77c1e695911358390f7f`
- 三类核心同步均成功、完整分页、0 失败；
- 普通投影敏感/财务字段扫描 0；
- 每次运行新增的 raw object 全部位于妙手 provider 独立加密路径。

## 密钥轮换

截图中曾出现明文 MCP 密钥。当前密钥只存在于截图和隐藏 DPAPI，项目不接受把密钥写入
其他位置。建议在妙手后台轮换该密钥，然后通过本机隐藏输入更新 DPAPI；不要把新密钥
发送到聊天或普通文件。轮换后重新运行 `wms:miaoshou:probe` 和
`wms:miaoshou:verify`。
