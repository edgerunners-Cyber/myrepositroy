---
id: DEC-0006
status: approved
decision_date: 2026-12-23
---

# Marketing API 暂缓期间的官方后台导出路线

## 决定

Marketing API 生产 OAuth 暂时不可申请时，不把它作为单店数据中台唯一前置条件。
广告数据切片增加 `file_export` 来源适配器，先接收 Seller Center 与 Ads Manager
的官方界面导出文件。

该路线不绕过 TikTok 审核或访问控制。文件必须由有后台权限的用户从官方界面
导出。禁止伪造 Token、抓取 Cookie、复用未授权会话或把凭据写入项目。

`DEC-0005` 的原 Marketing API P0 证据和阻塞记录不删除。新增 `P0-F`
文件导出预检；两种来源并存，未来 Marketing API 获批后只增加 `api` 适配器，
不重建底层模型。

## 来源边界

- Seller Center GMV Max 报表作为 GMV Max 商品、素材和效果的首选文件来源。
- Ads Manager Custom Reports 作为普通 Ads、计划状态和日维度效果的补充来源。
- 账单页或 Ads Manager 账单导出作为净消耗、余额和拒审的核对来源。
- Shop API 的广告费字段只能作核对线索，不能未经对账直接替代广告净消耗。
- 定时报表邮件只作通知或下载入口。能否自动下载、导出字段和文件格式必须以
  真实账户与真实样本验证。

## P0-F 门禁

1. 原件按 SHA-256 不可变归档，并记录文件名、大小和获取时间。
2. 每个报表家族必须至少有一份真实样本，冻结中文表头到规范字段的 Schema。
3. 金额、标识、日期和币种必须保留精确类型；缺失值不得改成零。
4. 文件名提供的活动 ID 和日期范围必须标记来源。未证明的时区、端点是否包含
   和报表粒度不得当成事实。
5. 规范行必须通过 Schema 校验，能复算的报告派生指标必须与源值对账。
6. 广告导出的商品 ID 只能与 Shop API 的精确 `product_id` 关联。相似标题不得
   自动关联。
7. 不符合日粒度、SKU 粒度或授权证据要求的文件不得写入 `ad.daily_fact`。

## 当前结果

第一份 `Product data` 工作簿已归档。样本只有 1 个工作表、1 个数据行和 9 个
字段，表达活动窗口内的商品汇总，不是日报或 SKU 明细。

已冻结 `tiktok-seller-center-gmv-max-product-report-zh-cn-v1`。9 个表头全部
映射，商品 ID 保持文本，金额保持十进制文本。平均下单成本和 ROI 均可由同
行金额复算。

证据：
`reports/SG-ad-file-export-product-sample-p0f-v1.json`。

P0-F 结论为部分通过：该产品汇总报表可进入下一阶段的小样本入库实现，但不得
写入生产广告事实表。仍缺素材授权报表、日维度 Ads 报表、净消耗或账单证据、
店铺精确商品映射和日期时区口径。
