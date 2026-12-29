# 2026-12-29 妙手 WMS 跨模块收口

## 完成

- 妙手 ERP 继续使用独立 provider、账号、DPAPI vault、加密原始对象目录和映射空间。
- 新增并真实验证：商品详情、第三方仓授权/FBT/FBA 平台仓、商品销售统计、订单商品
  统计、退货退款列表。
- 官方列表遗漏的 7 个多规格 SKU 通过商品详情补齐；当前 212 SKU、201 库存。
- 库存身份改为稳定 `goodsSkuId`；对账通过 `merchant_code` 标识解析商家 SKU。
- 当前视图隐藏 change event 已退役身份；同 provider/dataset 用 PostgreSQL advisory
  lock 禁止并发写入。
- 20 项仓配写能力绑定审核后的参数/回读契约、目录 SHA-256、精确计划、独立审批、
  单次发送、官方回读和未知结果恢复；真实写入仍为 0。
- WMS 维护逐个枚举已启用 provider，各自写运行、发现项和工单，一个 provider 失败
  不阻断另一个。
- Boostware 全量同步用 dataset 独占锁，详情补数用 dataset 共享锁加 record 独占锁；
  每轮最多有序补 96 条详情，降低 15 分钟租约超时和积压饥饿。
- Parquet 扩展为 43 表，其中 WMS 28 表；Provider/账号/区域隔离并经过隐私和哈希
  验证。
- `wms:capabilities` 按 Provider 输出读取/写入能力、固定阻塞码、数据量、待审项
  和维护状态；`probe-miaoshou-erp-gaps.mjs` 可重复验证 5 项官方缺口。

## 当前真实数据

- 自营仓 3、SKU 212、当前库存 201、库存流水 105、周转 62、供应商 17、采购单 1。
- 销售统计 3、订单商品统计 54、退货退款 4。
- 精确 SKU 提案 77，库存权威提案 2，全部 proposed；批准 0。
- 妙手对账成功；未批准时 4,844 条未匹配。
- 妙手维护真实运行成功，finding 0、collection failure 0。
- 权威 Parquet `current-20261229T071052596Z`：43 表、279,302 行、
  108,462,618 字节，`fresh`。

## 明确阻塞

- 包裹列表深分页分页号漂移，保持 `shipment_package=unsupported`。
- 取消订单列表 `total=65`，但第 2 页重复第 1 页 20 条，保持
  `after_sales_cancel=unsupported`。
- 新版销量分析工具返回官方 `responseParseError`，保持
  `sales_analysis_v2=unsupported`。
- 第三方仓库存缺少实际授权仓 ID，保持 `third_party_inventory=unknown`；订单按天
  统计当前为空汇总，保持 `order_stat_daily=unknown`。
- 77 条映射和 2 条库存权威需人工审核；真实外部写仍需用户对精确动作单独授权。
- 妙手 MCP 密钥曾在用户截图出现，建议在供应商后台轮换并通过隐藏输入更新 DPAPI。

## 验证

- `npm test`：504 项，503 通过、1 个 PostgreSQL 集成项跳过、0 失败。
- `npm run wms:miaoshou:probe`、`collect`（连续两次幂等）、`verify` 通过。
- `npm run wms:maintain -- --provider=miaoshou_erp --trigger=manual` 通过。
- `npm run parquet:verify`、`parquet:status` 通过并回读最新权威目录。
- `npm run ops:console` 成功；HTML 含 Provider 明细且无 script/form/写控件。
- `node scripts/preflight-parquet-specs.mjs`：43/43 通过。
- `npm run wms:capabilities`、能力总览测试 5/5 和官方缺口只读复探 5/5 通过。
