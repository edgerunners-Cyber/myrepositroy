---
id: DEC-0020
title: 旧上架包 26 店执行权限范围
status: accepted
created_at: 2026-12-30
decided_by: user
---

# 决定

用户批准旧版 TikTok Shop 上架工作流凭据配置中的全部店铺进入工厂执行范围。
不再只允许原 SG 主店；旧包中的 SG、MY、PH 店铺配置均标记
`execution_permission=approved`。

范围清单固定在：

```text
tool-factory/legacy-listing-store-scope.mjs
```

范围版本：`legacy-listing-store-scope.v1`。

- 店铺总数：26。
- SG：14。
- MY：8。
- PH：4。
- 凭据密文引用：`legacy-listing-auth-notes-20261217`。

范围配置只保存店铺代码、区域、执行许可和运行档案状态，不保存 Token、
refresh token、app secret、Shop Cipher 或仓库映射值。

## 执行许可与运行就绪分离

全部 26 店已获执行许可，但许可是必要条件，不代表适配器可直接发送：

- 旧脚本 `SHOP_PROFILES` 当前只有 3 套运行档案：
  `CNSGCBCPLLCV`、`CNMYCBCPLLCT`、`CNMYCBFDLLEY`。
- 其余 23 店的运行档案保持 `source_profile_configured=false`。
- 每店必须有经过核验的店铺代码、Shop Cipher、币种、图片/仓库档案及授权账号。
- 库存写动作还必须有该店已批准仓库映射；缺映射时阻断，不得猜仓库。
- 在补齐运行档案、固定适配器、预检、官方回读和失败映射前，相关工厂原子仍为
  `proposed`。

## 计划边界

每个精确计划必须绑定：

- `store_code` 和 `shop_cipher`。
- 输入表文件、行号和行哈希。
- 币种、SKU、价格、库存、仓库和完整商品字段。
- 外部写动作、单次发送和官方回读合同。

任何成员一人批准该精确计划即可，不要求独立审批人。每次外部写最多一次；
超时或 5xx 进入 `outcome_unknown`，禁止自动重试。

## 不自动扩大的范围

本决定只开放旧上架工作流中的店铺执行许可。其他采集、广告、WMS、财务和日报
范围不会因本决定自动扩成 26 店；需要另行接入账号、权限和验收后才能启用。
