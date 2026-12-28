# 广告日数据标准导入契约 v1

状态：已准备，等待真实 Ads Manager 官方导出样本  
标准版本：`ad-daily-canonical-report-v1`

## 目的

把不同格式的 Ads Manager 官方导出转换为同一份结构化日数据。当前没有真实
官方导出样本，因此本契约不声称兼容某一固定 CSV 列名。官方列名映射必须在
样本到达后单独验证。

标准文件是派生证据。必须保留原始官方文件、文件路径、SHA-256、文件大小、
导出时间和导出时区。标准文件不能替代原始证据。

## 证据类型

- `official_ads_manager_export`：官方日导出或其保真转换。
- `official_read_only_api`：广告账户只读 API 返回值。
- `synthetic_example_not_evidence`：结构示例，不得导入事实表，不得登记证据。

## 必填维度

- 广告账户 ID、账户币种、IANA 时区。
- 业务日期 `business_date`，保留账户时区自然日。
- Campaign、Ad Group、Ad、状态。
- Objective、优化事件、归因窗口。
- 商品锚点和 Creative ID。
- Shop、SKU ID 和 Seller SKU；不得只靠名称猜测映射。
- 原始行定位器 `source_row_locator`。
- 唯一 `record_key`。

`record_key` 是逻辑业务行的稳定键，不是导出批次 ID，也不是随机 UUID。真实
适配器必须用固定业务粒度生成它：至少包含实验、广告账户、业务日期、Shop、
SKU、Seller SKU、Campaign、Ad Group、Ad、商品锚点、Creative、优化事件和
归因窗口。相同业务粒度在后续官方导出中必须得到相同 `record_key`。上线适配
器前必须用同一导出的两次快照做幂等断言。

## 必填指标

金额使用整数 minor unit 字符串，避免浮点误差。

- 平台报告消耗 `reported_spend_minor`。
- 授权现金口径消耗 `cash_spend_minor`。
- 赠款 `grant_applied_minor`。
- 优惠券 `coupon_applied_minor`。
- 补贴 `subsidy_applied_minor`。
- 曝光、点击、转化和归因订单。
- 归因 GMV `attributed_gmv_minor`。
- 日预算和总预算，若官方来源提供。

字段值为 `null` 表示官方导出未提供该口径，不表示零。启动门禁要求必需字段
有明确口径；赠款、优惠券或补贴是否为零，必须以真实导出字段映射确认。

## 时间与水位的分离

以下时间不得混用：

- 广告业务日期。
- 订单创建或支付日期。
- 完成售后退款日期。
- 平台结算日期。
- 官方文件导出时间。
- 本地取得时间。
- 本地导入时间。

## 币种与金额

- 首轮只接受 `SGD`。
- `minor = major × 100`。
- 不把 Ads Manager ROAS、平台结算贡献或归因 GMV 写成利润。
- 广告赠款、优惠券和补贴不能扩大授权的 `S$50` 现金上限。

## 原始证据保存

- 原始官方文件保存在项目内受控证据目录。
- 标准 JSON 只保存相对路径和哈希，不内嵌凭据或会话信息。
- 不把原始广告载荷复制进入默认上下文。
- 同一 SHA-256 文件可以作为重复导出核验，但事实导入必须按记录键处理幂等。
- `ad.daily_fact` 保留每次完整官方导入批次，不覆盖旧批次。
- `ad.daily_fact_latest` 按 `source_exported_at`、取得时间、批次 ID 从新到旧
  选择每个 `experiment_id + record_key` 的最新完整批次。
- 汇总只能读取 `ad.daily_fact_latest`，不得直接累加 `ad.daily_fact` 的多个
  批次，否则重复导出会重复计数。
- 新导出可以修订旧值；旧批次仍保留用于追溯，不参与默认汇总。
- 官方导出时间乱序时，以官方 `source_exported_at` 为主排序键，不以本地
  导入顺序判断新旧。

## 真实样本到达后的映射检查

1. 确认账户、币种、时区、日期边界和归因窗口。
2. 确认“消耗”是否为现金扣款、赠款抵扣或混合口径。
3. 确认赠款、优惠券和补贴字段及正负号。
4. 确认转化、归因订单和归因 GMV 的定义与归因窗口。
5. 确认汇总行、总计行、空值、重复行和更新覆盖规则。
6. 固定官方列到标准字段的映射版本和测试断言。
7. 通过验证后才把适配器用于正式导入。

机器结构见 `ad-daily-report-v1.schema.json`。明显标注的合成示例见
`../examples/synthetic-example.json`，该示例不是证据。
