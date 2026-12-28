# 广告口径词典

| 术语 | 本项目定义 | 禁止混淆 |
|---|---|---|
| Campaign | TikTok 广告计划实体。Product GMV Max 的 Campaign 由官方工具创建和回读。 | 不能把本地计划文件当作已创建 Campaign。 |
| Creative Boost | 在现有 Campaign 下给指定创意增加独立预算的 Session。 | 不等于 Max Delivery，也不等于新 Campaign。 |
| Max Delivery | 使用 `NO_BID` 的短期放量优化模式，目标是提高预算消耗并最大化交付或 GMV。 | 不等于 Creative Boost；可能牺牲 ROI 稳定性。 |
| Target ROI | 用户或运营设置、由平台优化的目标 ROI。 | 不等于 SKU 保本线；市场推荐值也只能作参考。 |
| ROI | 官方 GMV Max 报表用 `Gross revenue ÷ Cost` 表示。 | 不是净利润率，不是现金回报，不一定等于全店增量回报。 |
| ROAS | 通用的广告收入与广告成本比值。Product GMV Max 官方页面主要使用 ROI。 | 不能未经口径对齐直接与 Product GMV Max ROI 比较。 |
| 保本 ROAS | 根据 SKU 售价、平台费用、履约、售后、采购等完整经济模型算出的经营阈值。 | 不是平台推荐值；成本缺失时必须保持 `NULL`。 |
| 目标 ROAS/ROI | 经营选择的优化目标，必须覆盖风险、目标和计划约束。 | 不能由平台推荐值自动覆盖。 |
| 日报成本 `cost` | 官方报表中的成本指标。 | 不等于银行扣款或已核验净现金。 |
| 报表 `net_cost` | 官方报表字段，按官方字段口径保存。 | 不等于项目已核验现金净消耗。 |
| 已核验现金 | 有账单或财务证据、账户、币种、日期、文件哈希、核验人和时间支持的实际扣费。 | 报表 `cost` 不能自动升级为已核验现金。 |
| `cash_cap_minor` | 单个本地投放计划本次获批的内部累计现金门禁，输入为正安全整数分。 | 不是 TikTok 原生 Campaign 累计硬上限，也不是全局默认预算。 |
| `daily_budget_minor` | 单次计划设置的日预算，单位为该广告账户币种的最小单位。 | 不能因历史案例自动固定为某金额。 |
| `planned_days` | 本地计划预计运行天数。日预算乘预计天数必须落在本次现金上限内。 | 不代表平台保证累计现金不超过该值。 |
| 完整日 | 广告账户时区下完整结束的一个自然日。 | 不能用未结束当天或跨时区截日替代。 |
| `CUSTOM` | 报表或实体中的 Target ROI 模式标记。Max Delivery 创建前必须确认 Campaign 为 `CUSTOM`。 | 不能用本地配置推测；应官方回读。 |
| `NO_BID` | Max Delivery Session 的竞价类型。 | 不能用于 Creative Boost；Creative Boost 使用 `CREATIVE_NO_BID`。 |
| `DISABLE` | Campaign 停投状态更新。保留实体，可回读。 | 不等于 `DELETE`。 |
| `ENABLE` | 恢复 Campaign。 | 本地当前未开放普通写入。 |
| `DELETE` | 永久删除 Campaign，不可恢复。 | 不得当作普通停投。 |
| 官方推荐预算 | TikTok 基于历史 data 提供的优化建议，例如 `2 × 历史 non-LIVE GMV ÷ ROI target`。 | 不是项目默认预算，不覆盖用户预算或内部现金上限。 |
| 官方推荐 ROI | 平台根据市场、相似商品、国家和时间给出的参考值。 | 不能替代 SKU 经济模型和目标确认。 |

## 口径规则

- Product GMV Max 的官方 ROI 包含广告与非广告归因订单，不能当作广告增量净利润。
- “目标 ROI 达到”与“累计真实现金达到内部阈值”是两套判断。
- “计划现金上限”是内部审批和停投门禁。平台不提供可据此宣称的 Campaign 累计现金硬保证。
- 金额在数据库中用整数最小单位，避免浮点误差。

