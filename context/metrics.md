# 指标口径

金额全部使用 minor units。SGD 展示金额除以 100。任何比率都保留原始
分子分母。

## 平台经营指标

- `revenue_minor`：财务交易收入，等于对应收入组件之和。
- `fee_tax_minor`：平台费用和税费。
- `shipping_minor`：平台运费项。
- `adjustment_minor`：平台调整项。
- `settlement_minor`：交易平台结算金额。
- `platform_contribution_ratio = settlement_minor / revenue_minor`：
  平台结算贡献率，不是利润率。

## 退款代理指标

- `gross_subtotal_minor`：
  `subtotal_before_discount_amount`。
- `refund_subtotal_deduction_minor`：
  `refund_subtotal_before_discount_amount`。
- `refund_deduction_to_gross_subtotal_ratio`：
  `abs(refund_subtotal_deduction_minor) / gross_subtotal_minor`。

该指标仅用于筛选平台财务退款代理风险，不是已完成现金退款率。
仅适用于最新订单恰好一行且订单交易为 `PAID` 的 SKU。

`refund_subtotal_deduction_minor` 也可能来自已付款后取消的订单。
没有对应 `RETURN_OR_REFUND_REQUEST_COMPLETE` 时，不得写成退货或完成退款。

## 完成售后

- 完成状态仅认 `RETURN_OR_REFUND_REQUEST_COMPLETE`。
- 售后行退款金额使用退款行本身的金额。
- 不把多行订单财务组件分摊到 SKU。

## 订单和数量

- `orders` 是订单数。
- `paid_order_transactions` 是交易数，不是订单数。
- 当前没有 `quantity`，不得把行数写成商品件数。

## 空值

采购成本、人工、仓储、实际广告净消耗、银行到账和净利润无证据时保持
`NULL`，不得用 0 代替。
