# 2026-12-23 Creative 文件导出样本 P0-F 交接

## 状态

Creative 样本已完成归档、规范化、Schema 校验和算术对账。P0-F 结论为
`partial`，不写生产广告事实表，不进入 P1-F，不创建或启用广告。

## 证据

- 归档原件：
  `data/incoming/ads/seller-center/gmv-max/SG/2026/12/23/f918600653ba8180c7dd6df047db219d8fdcb4a0f689d4a01a5f8df2a75f5167/original.xlsx`
- 原件 SHA-256：
  `f918600653ba8180c7dd6df047db219d8fdcb4a0f689d4a01a5f8df2a75f5167`
- 输入清单：
  `data/incoming/ads/seller-center/gmv-max/SG/2026/12/23/f918600653ba8180c7dd6df047db219d8fdcb4a0f689d4a01a5f8df2a75f5167/intake-manifest.json`
- 冻结 Schema：
  `schemas/ads/file-exports/tiktok-seller-center-gmv-max-creative-report-zh-cn-v1.schema.json`
- 报告：`reports/SG-ad-file-export-creative-sample-p0f-v1.json`
- 证据 ID：`EV-SG-AD-EXPORT-CREATIVE-SAMPLE-001`
- 同轮补登记 Product 证据：
  `EV-SG-AD-EXPORT-PRODUCT-SAMPLE-001`

## 已证实

- 一个可见工作表 `Sheet1`，范围 `A1:AD22`，21 个数据行、30 列。
- 无公式、合并单元格、隐藏行列、表格、超链接或批注。
- 21 行全部通过 AJV 2020 Schema；63 项逐行算术检查中 37 项可算且通过，
  26 项因分母为零或值不可用而单独标记，0 项算错。
- 1 行商品卡片、20 行视频；20 个视频作品 ID 唯一。
- 20 个视频的授权类型均标为 `TikTok Shop 官方账号`；1 个视频为
  “不符合条件 / 不可用”。
- 全行合计：成本 `92.06`、SKU 订单 `5`、收入 `164.22`、曝光 `17,901`、
  点击 `174`、联盟成本 `6.95`，币种 `USD`。
- 商品卡片合计：成本 `66.33`、订单 `5`、收入 `164.22`、曝光 `15,131`、
  点击 `142`、CTR `0.0094`、ROI `2.48`。
- 20 个视频合计：成本 `25.73`、订单 `0`、收入 `0.00`、曝光 `2,770`、
  点击 `32`。源文件 `0.00` 平均下单成本和 ROI 已保留并标记零分母。
- 全行复算：平均下单成本 `18.41`、ROI `1.78`、CTR `0.0097`。
- Product 与 Creative 窗口不同；成本差 `0.74`、收入差 `0.00` 只保留，
  不按同窗口对平。

## 未证实

- 来源签名和可靠导出时间；窗口、端点包含规则、时区均未证实。
- 日粒度、广告账户/广告组/广告 ID、归因窗口。
- 真正 SKU、素材当前审核、持续授权、广告资格。
- 现金净消耗、账户余额、账单、拒审。
- 平台商品 ID `1739044504098997392` 到 Shop API 当前商品的精确映射。
- 利润、真实成本、正式保本 ROAS。

## 下一步

等用户确认本轮结论后，才考虑 P1-F 文件适配器。继续索取：

1. Ads Manager 日维度报表，含日期、计划/广告组/广告 ID、展示、点击、
   转化、成本、收入和币种。
2. 账单或账户导出，含净消耗、余额和拒审状态。
3. 刷新后的 Shop 商品目录，用于精确核对平台商品 ID。
4. 若要证明当前至少 5 条合格视频，提供素材管理/授权状态导出或审核证据。
