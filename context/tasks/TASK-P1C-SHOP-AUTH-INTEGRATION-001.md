---
id: TASK-P1C-SHOP-AUTH-INTEGRATION-001
title: 多店授权身份接入统一店铺运行目录
status: engineering-verified
started_at: 2026-12-31T02:30:00Z
priority: P1C-engineering
---

# 目标

把用户已授权的 TikTok Shop 店铺接入统一目录、Token 解析、上架规划和执行鉴权链路，
同时保持原 SG 主店的经营采集和财务口径不变。

# 已完成

- 新增 `workflow_platform.shop_authorization_profile` 及仓库候选迁移。
- 15 个官方店铺身份全部写入统一目录，Shop Code、Shop ID、Cipher 和范围已核验。
- 15 个 Token 巡检身份全部健康；店铺 Token 按 `shop-token-<region>-<shop_id>` 隔离。
- 原 SG 主店保留 `is_primary_shop=true`，继续服务经营数据单店范围。
- 12 店加载原工作流规则中的币种和仓库后进入 `ready`。
- 3 店未猜选仓库：保存 TikTok 官方启用销售仓候选，规划返回
  `runtime_store_profile_pending`。
- 上架规划可通过 `--registry` 或 Capability Agent 使用实时 ready 档案。
- Control Plane 和 Agent 的 Store Profile Resolver 已解析到店铺专属 Token/Cipher。
- 真实新店规划验证：`SGLCPTLLE7` 输出 SGD、仓库 `7369937283767011080`、
  0 阻断、0 外部写入。

# 真实库验证

- `shops:sync`：15/15 身份成功，15/15 授权，12 ready，3 pending。
- `shops:status`：15 个店铺档案，所有凭证健康。
- Agent run：`9dca7a88-1460-47f0-a7ce-3080f2128cad`。
- 真实规划 run：`45162b1d-c9b2-4e00-a735-5d048978d4ea`。

# 边界

候选仓不作自动选择。Global Edit Lab、JOYRUQO、Polaris Jewelry 需要时再由用户
选定仓库，或在实际需求表提供明确仓库 ID。
