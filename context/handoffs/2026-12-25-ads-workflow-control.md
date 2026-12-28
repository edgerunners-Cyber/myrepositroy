# 2026-12-25 广告投放全流程控制工具交接

## 边界

SG 单店 GMV Max 控制；Marketing API 未用；当前真实 TikTok 写入 0 次、支出 0。

## 工作流

`scripts/tiktok-ads-workflow.mjs` 提供 `plan`、`preflight`、`approve`、`execute`、
`readback`、`status`、`monitor`、`monitor-cycle`、`stop --prepare`、`heat --prepare`、
`heat-update --prepare`、`heat-stop --prepare`、`weekly-report`、`control-request`、
`control-review`、`preview`。

- `execute` 只接受精确计划、独立审批和计划 SHA-256，默认绑定官方工具。
- 监控复核官方实体并保存响应哈希；绑定不符拒绝，不写外部实体。
- Creative Boost 三个取暖操作映射 `campaign_gmv_max_session_create`、
  `campaign_gmv_max_session_update`、`campaign_gmv_max_session_delete`。
- 每计划最多发送一次；超时不重发，只读回读；`unknown` 只可人工回读。
- 加热是独立 Creative Boost Session；停止加热只结束 Session，不停止 Campaign。
- 周报缺日保持 `reconcile_required`；审批不可变、不授权写入，`prepare_stop` 最多建一份
  `DISABLE` 草稿；`preview` 只读且始终 `executed=false`。

## 门禁与持久化

账户/Campaign 不符、现金缺失或冲突、指标缺口为 `reconcile_required`；核验现金达
`USD 50` 为 `stop_required`。官方 `cost`、`net_cost`、ROI 不是现金、利润或保本 ROAS。
迁移 `018` 至 `022` 已应用，固定 SG、`USD`、`5000` minor units、单次发送，覆盖现金
证据、日报/周报、审批、Campaign 调参和 Creative Boost Session 白名单。Direct BC 的
`advertiser_transaction_get`、`advertiser_balance_get` 返回 `code: 40002`、
`Invalid Business Center type.`；现金靠账单或财务对账。

## 运维台与验证

`reports/ops-console/index.html` 只读，无表单、按钮或写操作；敏感参数、理由、人员、
原始错误和响应不入页；审批页不构成写授权。工作流 43/43、Ads 5/5、运维台 12/12
及 PostgreSQL 回滚烟测均通过，烟测覆盖 Campaign 和 Creative Boost 创建、调预算、
停止且零残留。真实写入仍需用户确认精确计划 SHA-256；旧 `S$50/SGD` 只留历史，
`DEC-0007` 锁定 `USD 50`，`DEC-0008` 记录官方写入边界。
