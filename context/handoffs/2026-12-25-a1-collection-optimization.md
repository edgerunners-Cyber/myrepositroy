# 2026-12-25 A1 官方 Shop API 采集闭环交接

## 状态

A1 SG 单店官方 Shop API 数据采集、不可变归档、审计、变更发现和运维
检查通过。没有接入仓库、财务或真实成本，没有调用 Marketing API，
没有创建、修改、启用或停止广告。

## 本轮代码与迁移

- `lib/tracking-collection.mjs`
  - Tracking 刷新判断改用订单关联包装的不可变内容指纹。
  - 指纹由排序后的 `package_id + record_hash` 集合生成。
  - `fetched_at` 变化不再触发 `package_changed`。
- `scripts/collect-tracking.mjs`
  - 持久化并读取 `last_package_fingerprint`。
  - 候选订单按包装内容指纹筛选。
- `scripts/audit-tracking.mjs`
  - 增加缺少包装指纹的状态审计。
- `tests/a1-collection.test.mjs`
  - 覆盖相同内容不刷新、内容变化才刷新、unsupported 变化重试。
  - 测试结果：`10/10` 通过。
- `database/migrations/015_tracking_package_fingerprint.sql`
  - 已应用并为历史 Tracking 状态回填当前包装内容指纹。
- `scripts/build-a1-maintenance-evidence.mjs`
  - 只读执行五项 A1 审计并汇总最新运行、数据流状态和工单。
  - 不调用外部 API，不执行 Ads 或广告写操作。
  - 默认只读复验，不覆盖报告；仅 `--write` 时写入证据文件。
  - 输出：`reports/SG-A1-maintenance-evidence-v1.json`。

## 实测结果

### Tracking 历史积压刷新

- run：`0c7578c8-782b-41a3-9923-27820c1d371b`
- 配置：并发 `32`、间隔 `25ms`。
- 订单：`16720`。
- 官方响应：`16720`。
- 成功：`0`。
- 按官方响应分类的空结果：`16720`。
- 不支持：`0`。
- 失败：`0`。
- 客户端重试：`0`。
- 限流重试：`0`。
- 未采集剩余：`0`。

该轮是修正误判前的历史积压刷新。空结果是官方接口实际返回的分类，
不得写成已经取得物流事件。

### 指纹修复后抽样

- run：`3e99bf2c-5f05-4a28-8405-51bc841448e8`
- 参数：`--limit=5`
- `refreshDue=0`
- `ordersSelected=0`
- `remainingUncollected=0`
- `clientRetries=0`
- `rateLimitRetries=0`

修复后未再次全量触发 `package_changed`。

### 售后补采

- run：`027cef0d-dfb3-48a3-a397-5a318038d2e3`
- 返回退款单：`368`，去重后 `368`。
- 新增退款版本：`255`。
- 返回退款明细：`439`。
- 新增明细版本：`321`。
- 金额检查：`6611`，异常 `0`。
- 质量问题：`0`。

## 全量审计

- 订单：开放问题 `0`、金额错配 `0`。
- 包裹：`49560` 个版本、`22783` 个不同包裹；开放问题 `0`。
- Tracking：`22801` 个响应版本、`0` 个开放问题、`0` 个缺少包装指纹
  的状态。
- 商品：扫描 `4634` 个 SKU 版本；金额错配 `0`、解析问题 `0`。
- 售后：`899` 个退款版本、`368` 个不同退款单；开放问题 `0`。
  `56` 条退款明细引用当前官方商品目录未返回的 `10` 个历史 SKU；
  保留为目录覆盖警告，不伪造商品映射。

## 运维维护

- 最近维护 run：`acb1b42b-e1c1-4779-b69f-da823c1ea38c`。
- 维护耗时：`750ms`。
- Shop 数据流：`11` 个全部 `fresh`。
- Shop 完整性发现：`0`。
- Shop 开放工单：`0`。
- 全库仍有 `4` 个 Ads 历史 MCP 调用失败 P1 工单。
  这些工单不属于 A1 Shop 门禁，未隐藏、未关闭；本轮未调度 Ads。
- Ops 日报：`reports/ops-daily-brief.md`。

## 一键复验

```text
node --test tests/a1-collection.test.mjs
node scripts/build-a1-maintenance-evidence.mjs
node scripts/context-audit.mjs
```

仅在需要更新综合证据文件时运行：

```text
node scripts/build-a1-maintenance-evidence.mjs --write
```

综合证据：
`reports/SG-A1-maintenance-evidence-v1.json`
（`EV-SG-A1-MAINTENANCE-001`）。

## 边界与下一步

- A1 单店官方 Shop API 当前闭环已通过。
- Marketing API 权限仍未就绪，保持留空。
- 仓库域、财务域、真实采购成本、实际广告净消耗、银行到账和净利润未接入。
- 历史 SKU 目录覆盖警告需要保留；若未来取得官方历史商品能力，再另行
  评估补齐。
- 不自动进入下一阶段。后续扩展须由用户确认范围。

## 后续补齐：后台自治调度

- 新增 `scripts/register-shop-maintenance-tasks.ps1`，一次注册 Shop 单店
  自治任务并停用旧 `TikTokShopOrderUpdates`，避免订单重复拉取。
- `TikTokShopMaintenance15m`：每 15 分钟运行
  `ops-maintenance.mjs --run --trigger=scheduled-15m`。
- `TikTokShopOrdersHourly`：每小时 `xx:02` 增量拉订单与订单行，保留
  `1440` 分钟回看。
- `TikTokShopTrackingHourly`：每小时 `xx:06` 刷新到期 Tracking。
- `TikTokShopAfterSalesHourly`：每小时 `xx:10` 拉售后与退款。
- `TikTokShopProductsDaily`：每日 `00:30` 拉商品、SKU 与库存。
- `TikTokShopPackagesDaily`：每日 `00:50` 拉履约包裹并自动对账。
- 任务由 `D:\workbuddy\node\node.exe` 直接执行，设置
  `MultipleInstances=IgnoreNew`、`StartWhenAvailable`，失败重启最多
  `2` 次。
- 计划任务环境没有交互式 PATH，最初无法解锁 DPAPI 数据库凭据。新增
  `lib/pwsh.mjs` 统一解析 PowerShell 7；注册脚本把当前已验证的
  `pwsh.exe` 绝对路径写入 `.runtime/pwsh-path.txt`。Token 管理与
  PostgreSQL 凭据解锁共用该解析器。
- 实测：计划任务内的数据库探针返回 `exit=0`；维护、订单、Tracking、
  售后四个任务均完成且 `LastTaskResult=0`。立即重跑维护检查，店铺
  `11` 个流全部 `fresh`，Shop 开放工单 `0`。
- 综合证据只读复验：`ok=true`，五项 A1 门禁全部通过；A1 测试
  `10/10` 通过。
- 官方 Ads MCP 探针 `auth_advertiser_get` 当前返回 `code=0`、`OK`，
  可见授权广告账户 `1` 个，说明当前 MCP 授权可用。最近数小时前的
  `4` 个 Ads 报表/视频历史部分失败 P1 保留；本轮未重跑耗时 Ads 全量
  采集，未隐藏或关闭这些工单。
- 边界不变：Ads 当前只有既有官方归档、缺口、SLA/工单巡检，没有增量
  采集器，不能自动取得新的 Ads 数据。Marketing API 继续留空；不接入
  仓库、财务或真实成本；不执行任何广告写操作。
