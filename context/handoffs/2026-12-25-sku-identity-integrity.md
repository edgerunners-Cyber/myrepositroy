# 2026-12-25 SKU 身份完整性与 S5 修复交接

## 范围和边界

- 本轮只修复 SG 单店数据口径、S5、只读运维和采集审计。
- 未进入 S6/S7。
- 未绑定 Ads 与 SG Shop。
- 未创建、上传、启用、暂停广告，未改预算或出价，无广告支出。
- 未改写或终止运行中的官方 Ads Identity 采集。
- 未使用 Marketing API。

## SKU 复合身份

迁移 `database/migrations/017_historical_sku_identity.sql` 已应用。
`mart.shop_sku_identity` 使用以下复合键：

`shop_id + product_id + sku_id`

当前身份覆盖：

- 当前目录 SKU：`4631`
- 官方订单历史 SKU：`1033`
- 仅官方订单历史存在、当前目录未返回的 SKU：`101`
- 一个 SKU 对应多个 Product 的冲突：`0`
- 缺少 Product ID 或 SKU ID：`0`
- 未解决身份：`0`

迁移将 PostgreSQL 保留字冲突的 CTE 名改为
`current_catalog_sku`。迁移应用退出码 `0`。

历史-only SKU 对应 `4937` 条最新订单行和 `4437` 个订单；这些 SKU
不得伪造为当前商品，也不得进入 S5 当前目录分层或排序。

## 商品历史缺口策略

修改 `scripts/collect-products.mjs`，新增：

- `lib/product-history-gap-policy.mjs`
- `tests/product-history-gap.test.mjs`

终态规则：

- 官方商品快照已观察该 Product，但 SKU 不在当前目录：记为历史-only。
- 当前目录和官方历史均无复合身份：记为未解决缺口，审计失败。
- API/传输失败和拒绝响应始终保留，不得降级为历史-only。
- 完整补洞仅在仍有未解决身份时返回 `partial`；仅存在历史-only 时返回
  `succeeded`。

补洞运行：

- run：`04e7a55c-6bbb-4a36-8dc8-56b9cf272de2`
- 状态：`succeeded`
- 选中 Product：`0`
- 详情请求：`0`
- 历史-only SKU：`101`
- 未解决 SKU：`0`
- 报告：`reports/SG-product-history-gap-resolution.json`
- SHA256：`9dd06b8d49ccb0e1d8d7e60936fa2737d0d9ab42664382430b29ea778499a73e`

## S5

重算命令：

```powershell
node scripts/build-sg-s5-selection.mjs --output=reports/SG-S5-selection-v1.json --quiet
```

结果：

- 退出码：`0`
- 断言：`14/14`
- head：`2`
- waist：`6`
- new：`95`
- tail：`4528`
- 暂列候选：`5`
- 正式保本 ROAS 候选：`0`
- 所有输出 SKU 均为 `current_catalog`
- 复合身份重复：`0`
- 历史-only SKU 进入 S5：`0`

正式保本 ROAS 和目标 ROAS 仍为 `NULL`。采购、头程、包装、履约、
仓储、退货处理等真实成本未补齐，禁止按零成本计算。

报告哈希：

- JSON：`18a86d952001b5072304905c8105a510142270d36f72af9c093e7dcbe21b863a`
- Markdown：`43c954cb973449bff5af875b18188bfb5d7d8a900d491ea1c189e51a5b321934`

## 售后审计

`scripts/audit-after-sales.mjs` 已改为使用
`mart.shop_sku_identity` 复合身份。

最新结果：

- `ok=true`
- 退款明细历史-only 引用：`56`
- 历史-only SKU：`10`
- 订单行历史-only 引用：`4937`
- 未解决退款 SKU：`0`
- 未解决订单行 SKU：`0`
- 金额不一致：`0`
- 哈希不一致：`0`
- 结构问题：`0`
- 关联问题：`0`

历史-only 是已解释的官方身份，不再是 `unknown SKU` 警告。

## 官方 Ads 审计与运行中任务

`scripts/audit-tiktok-ads-official.mjs` 将
`meta.ingestion_run.status = 'running'` 的响应计数差额放入
`activeRunResponseCountGaps`。已完成或失败 run 的差额仍判失败。

最新结果：

- `ok=true`
- 记录：`121374`
- 官方响应：`3163`
- 官方对象：`3163`
- 记录哈希不一致：`0`
- 无同 run manifest 记录：`0`
- 终态响应计数不一致：`0`
- 运行中差额：`2`
- 对象哈希/大小不一致：`0`

Identity run `eebb9054-66c7-44eb-88ae-1e309bffd494` 仍为 `running`，
开始于 `2026-12-25T06:57:26.933Z`。它持续写入是正常状态；不得终止、
改写或伪报完成。

## Ads 与 SG Shop 绑定

报告：`reports/SG-ads-shop-binding-v1.json`

- SG Shop：`8647084055408379024`
- Ads Advertiser：`7504950952621948935`
- `store_list_get` Store IDs：`7495529187670853668`、
  `8647201451051418660`
- `gmv_max_store_list_get` 返回相同 Store IDs
- SG Shop 不在两份官方列表
- `binding_status=blocked`
- `s7_blocked=true`

不得绑定 Ads 与 SG Shop，不得进入 S7。

## 维护与运维台

维护 run `9a04d202-4582-4633-8724-0d1c271635fd`：

- 18 个数据流全部 `fresh`
- integrity findings：`0`
- 开放工单：`0`
- P0/P1/P2/P3：全 `0`
- 本次记录 identity video 变化事件：`1382`
- 只读运维台：`reports/ops-console/index.html`
- 生成时间：`2026-12-25T07:25:02.062Z`
- 大小：`42946` bytes

运维台保持本地静态只读。审批仍为 `pending`。官方 Ads 账户币种为
`USD`，审批币种为 `SGD`，冲突未解决。

## 回归结果

- `node --test tests`：`55/55` 通过
- `audit-orders.mjs`：`ok=true`
- `audit-products.mjs`：`ok=true`
- `audit-after-sales.mjs`：`ok=true`
- `audit-tiktok-ads-official.mjs`：`ok=true`
- `ops-maintenance.mjs --run`：退出码 `0`，开放工单 `0`

## 后续约束

- 下一阶段仍停在 S5，等待用户确认候选。
- S6 前必须补库存、可购买状态、广告资格、至少 5 条授权视频和合规材料。
- 当前不授权广告创建、绑定、预算、出价、启用或暂停。
- 不把广告报表 ROI、平台结算参考下界或 `cost` 当作正式保本 ROAS
  或真实成本流水。
