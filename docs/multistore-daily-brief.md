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
   每家店使用三级标题直接展开完整分析，按店铺连续向下阅读。
5. 口径：支付 GMV 口径、7 天窗口及利润字段边界。

## 当前覆盖

2026-12-31 全量同步后：

- 授权店铺 15 家，经营数据可用 15 家，待接入采集 0 家。
- 首轮 15 家均完成商品、订单、财务、财务明细和售后采集，75/75 步成功。
- 当前快照：89,950 个订单、5,756 个商品、29,809 条财务流水、587 条已完成退款。
- 广告账户没有绑定到所有店铺，WMS 库存没有逐店权威映射；两者不混入分店 GMV。

2026-12-30 的 1 家已采集、14 家待接入样报保留用于历史对比。

## 全店内容同步

```powershell
npm run shops:collect:all -- --concurrency=3 --orders-mode=auto
npm run shops:collect:core
npm run shops:collect:products
```

- `TikTokShopMultiStoreCore30m`：每 30 分钟刷新全店订单、财务、财务明细和售后。
- `TikTokShopMultiStoreProductsDaily`：每日 05:45 刷新全店商品、SKU 和库存快照。
- 店铺按自身 region 与 `token_source` 选择区域令牌或店铺令牌；新店自动跑订单
  全量基线，已有成功基线的店铺自动切换增量。
- 旧单店订单、商品、售后与订单更新任务已停用，避免和统一全店采集重复。

## 命令

```powershell
npm run daily-brief:multistore -- --business-date=2026-12-30
```

输出：

- `reports/multistore-daily-brief-<business-date>.docx`：可直接打开、编辑和转发的
  Word 日报。
- `reports/multistore-daily-brief-<business-date>.pdf`：版式固定的 PDF 日报，
  适合手机查看和直接转发。
- `reports/multistore-daily-brief-<business-date>.md`
- `reports/multistore-daily-brief-<business-date>.json`

命令每次都会同时生成 Markdown、JSON、Word 和 PDF 四个文件；Word 或 PDF 生成
失败时命令失败，不静默交付半套文件。计划任务 `TikTokMultiStoreDailyBriefDaily`
每天 10:00 自动生成同样的四件套。
