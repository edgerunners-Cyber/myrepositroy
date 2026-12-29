# WMS Parquet 导出

WMS Parquet 使用 provider-neutral 规范，但每行仍保留 `source_region`、
`provider_code`、`source_account_id`，不合并不同 Provider 或账号的事实。
查询只读取目标区域中已启用 Provider 和已启用来源账号的数据。

## 当前目录

总目录 43 张表，其中 WMS 28 张：

- 库存核心：仓库、SKU、逐仓库存、批次库存、商户、商品库存汇总。
- 入库与出库：ASN、入库行、GRN 收货行、出库单、出库行。
- 包裹与跟踪：包裹、包裹行、承运事件；不导出 `tracking_number`。
- 退货：退货单、退货行、GRR 收货行、入库仓拆分、退货仓拆分。
- 安全辅助投影：库存流水、周转、供应商指标、采购单摘要、第三方仓授权/平台仓、
  销售统计、订单商品统计和退货退款摘要。

## 数据边界

- 供应商、库存流水、周转和采购单从允许列表投影为显式列，不导出
  `payload` 或 `payload_json`。
- 不导出原始 WMS 响应、地址、收件人、联系方式、面单号、签名 URL、
  采购成本、银行信息或利润。
- `numeric(20, 4)` 库存数量以十进制文本导出，避免浮点误差。日期字段
  以 `YYYY-MM-DD` 文本导出。
- Parquet 验证会检查 SHA-256、文件大小、行数、唯一键、类型、禁止列、
  区域一致性、Provider 代码和账号绑定。同一来源账号不能在不同行绑定到
  不同 Provider。

## 验证与发布

只验证、不发布：

```powershell
node scripts/export-parquet.mjs --dry-run
```

只检查数据库投影列：

```powershell
node scripts/preflight-parquet-specs.mjs
```

正式 `npm run parquet:export` 继续使用 staging、严格验证、不可变目录、
PostgreSQL 登记和原子 `latest.json` 指针。任一验证失败不会移动权威指针。
目录增加后，旧版只含 15 张表的权威导出不再满足当前 43 张表清单。已执行的正式
导出为 `current-20261229T071052596Z`：43 表、279,302 行、108,462,618 字节，
权威指针 `latest.json` 已切换并通过只读回读，状态 `fresh`。
