---
id: DEC-0005
status: approved
decision_date: 2026-12-23
---

# 通用数据中台先行实施广告数据切片

## 决定

依据用户提供的《TikTok_SG_广告投放数据中台_整体修改提示词》，当前执行方向
调整为“架构一次按全业务域设计，实施先跑广告数据切片 A1–A8”。

`DEC-0004` 及其完成记录不得删除或改写。SG 单店 S5 选品结果继续作为历史证据
保留；S5–S8 投放执行链暂停，不作为当前数据中台实施依据。恢复该执行链须由
用户另行确认。

## 目标架构

- 全功能数据中台一次设计到位。主体、店铺、SKU、广告、履约、售后、库存、
  包裹和事件均按行式扩展，不为单个店铺分表，也不为广告单独建一套底座。
- 当前实施范围只包括广告数据切片 A1–A8，以及为 A2 服务的既有 Shop API
  商品池和 `item_group_id` 到 SKU 映射。
- 商品全量同步、订单履约、退款售后、库存、包裹物流、成本、预算和利润流
  本轮不启用；底层领域模型和主键规则预留。
- 成本、利润、保本 ROAS、止损和广告净消耗不在本轮采集或计算范围内。
- A4 只保留接口边界，不创建、不上传、不启用广告实体，也不产生广告花费。

## 锁定的技术路径

- 普通 Ads 采集使用 Airbyte OSS 与 `source-tiktok-marketing`。落地前复核
  最新稳定版本和所选流；2026-12-23 调研记录为 `v5.5.0`。
- GMV Max 专用数据使用最小自研 dlt source，至少覆盖
  `/gmv_max/store/list/`、`/gmv_max/report/get/` 和
  `/store/product/get/`。普通 Ads 报表不能替代 GMV Max 专用报表。
- MinIO/S3 保存原始响应和按 `dt` 分区的 Parquet。PostgreSQL 保存真相源。
  dbt Core 执行 bronze、silver、gold 建模和质量测试。
- DuckDB 与 Metabase 使用 gold 数据供数。
- 现有 Shop API 继续提供商品池、SKU 编码、商品名和 SPU 到 SKU 关联。

## 阶段门禁

一次只推进一个阶段。阶段完成后停止并回报，等待用户确认。

1. P0：授权与口径预检。确认 Marketing API OAuth、GMV Max 专用权限、
   `advertiser_id`、店铺可用性、专属授权和后台报表口径。
2. P1：Airbyte 普通 Ads 采集主干。
3. P2：dlt GMV Max 补流。
4. P3：dbt 建模和质量测试。
5. P4：供数与告警。
6. P5：扩店和非广告域扩展验证。

P0 未通过时不得进入 P1。禁止使用 Shop API token 代替 Marketing API
token。凭据只进入隐藏凭据库，不进入项目文件、报告、提示词或日志。

## 当前结论

2026-12-23 的本地预检未发现 Marketing API token，参数卡中的
`ad_account_id` 仍为 `null`。P0 状态为阻塞，未调用 GMV Max 接口，也未
形成口径对齐结论。

证据：`reports/SG-ad-data-platform-p0-preflight-v1.json`。
