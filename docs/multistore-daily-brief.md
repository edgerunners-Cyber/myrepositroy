# 多店经营日报

## 目标

一份日报覆盖所有已授权店铺，按地区清晰分组。控制篇幅，优先展示结论、异常和
数据覆盖；不把未采集店铺写成零销售。

## 固定结构

1. 今日结论：有数据店铺数、待接入数、近 7 天支付订单和活跃商品；不跨币种相加。
2. 需要处理：待接入采集和已接入店铺的关键异常。
3. 店铺总览：按 MY/SG/PH 等地区分组，列出店铺、Shop Code、采集状态、近 7 天
   支付单、支付 GMV、环比、活跃/全部商品和数据时间。
4. 有数据店铺详情：近 7 天与前 7 天对比、成交趋势判定、峰值日与集中度、
   零支付天数、订单状态/完成时滞、活跃商品占比、行动建议和数据提示。
   每家店使用 Markdown `<details>/<summary>` 默认折叠；摘要行保留店名、地区、
   Shop Code 和支付 GMV 环比，点击后查看完整分析。
5. 口径：支付 GMV 口径、7 天窗口及利润字段边界。

## 当前覆盖

2026-12-30 样报：

- 授权店铺 15 家。
- 有订单/商品/财务/退款数据 1 家：SG 主店 Beauty with you。
- 待接入采集 14 家。
- 广告账户没有绑定到所有店铺，WMS 库存没有逐店权威映射；两者不混入分店 GMV。

待接入店铺先补多店订单、商品、财务、退款采集，再进入趋势分析和异常判断。

## 命令

```powershell
npm run daily-brief:multistore -- --business-date=2026-12-30
```

输出：

- `reports/multistore-daily-brief-<business-date>.md`
- `reports/multistore-daily-brief-<business-date>.json`

计划任务 `TikTokMultiStoreDailyBriefDaily` 每天 10:00 生成。
