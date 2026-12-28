# 数据源

所有结论以当前 PostgreSQL 中可重跑的数据为准。原始响应不进入上下文。

| 数据 | 主要入口 | 事实粒度 | 用途 |
|---|---|---|---|
| 授权店铺 | `meta.authorized_shop` | 店铺 | 确认范围和区域 |
| 订单 | `core.order_snapshot`、`mart.order_latest` | 订单 | 状态、支付时间、取消原因 |
| 订单行 | `mart.order_line_latest` | 订单行 | SKU、单行订单识别 |
| 商品与 SKU | 商品核心表和 `mart.sku_product_performance` | SKU/订单 | 销售与售后表现 |
| 财务 | `mart.finance_statement_transaction_latest` | 账单交易 | 收入、费用、结算 |
| 财务组件 | `mart.finance_statement_component_latest` | 交易组件 | 费用桥和退款扣减 |
| 售后 | `mart.completed_refund_latest`、`mart.refund_line_item_latest` | 退货/退款行 | 已完成售后 |
| 包裹与追踪 | 履约表和审计脚本 | 包裹/事件 | 履约覆盖率 |

## 规则

- 不使用聊天、截图或人工记忆替代数据库事实。
- 支付状态、订单状态、财务交易、售后完成状态分别判断。
- 平台退款代理不能当作实际现金退款。
- 采集时间、业务时间和证据生成时间分开记录。
- 计划任务名不代表数据实时；以报告中的 `data_as_of` 为准。
