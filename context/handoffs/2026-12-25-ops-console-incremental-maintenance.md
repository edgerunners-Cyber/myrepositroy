# 2026-12-25 官方 Ads 自动增量与只读运维审批台交接

时间：2026-12-25T06:53:33Z

## 已完成

- 官方 Ads 只读增量采集按 profile 记录运行命令，支持 `reports`、
  `metadata`、`entities`、`identity`。
- Ops 数据流从 15 个扩到 18 个；新增
  `ads.account.advertiser`、`ads.account.stores`、
  `ads.account.gmv_max_stores`。
- 已注册并启用 4 个 Windows 计划任务：
  - `TikTokAdsOfficialIncrementalReports30m`：每 30 分钟。
  - `TikTokAdsOfficialIncrementalMetadataDaily`：每日。
  - `TikTokAdsOfficialIncrementalEntitiesDaily`：每日。
  - `TikTokAdsOfficialIncrementalIdentityWeekly`：每周。
- 原有 `TikTokAdsOfficialRecovery30m` 保留；恢复探针只复验失败工具，
  不算新数据采集。
- 报表计划任务已手动触发并验证调度链路：`LastTaskResult=0`。最新
  `meta.ingestion_run` 为 `d891a41e-0aa2-41f2-9198-a985bda9f397`，命令为
  `node scripts/collect-tiktok-ads-official-incremental.mjs --profile=reports`，
  状态 `succeeded`。
- 维护 run `f7a6c700-5568-45da-90a6-f5b381805092`：18 个流全部
  `fresh`，开放工单 `0`，P0/P1/P2/P3 均为 `0`，完整性问题 `0`。
- 本地静态只读运维审批台已生成：
  `reports/ops-console/index.html`。由 `TikTokShopMaintenance15m` 每 15 分钟
  刷新；人工刷新命令为 `node scripts/ops-maintenance.mjs --console`。
- 运维台不开放端口、不常驻、无表单或按钮、无写操作，不展示 Token、
  Cookie、授权码、签名 URL、PII 或原始响应。

## 审批与安全边界

- `pilot/SG-AD-PILOT-001/approval-record.json` 仍为 `pending`。
- `pilot/SG-AD-PILOT-001/creation-approval-record.json` 仍为 `pending`。
- 两份审批记录均未绑定参数卡哈希，页面显式显示“未绑定”。
- 官方 Ads 账户币种为 `USD`；审批记录币种为 `SGD`、上限 `5000 minor`
  （页面显示 `50.00`）。系统不自动改币种、不自动换算、不自动批准。
- 本轮没有创建、上传、启用、暂停或修改广告实体，没有改预算或出价，
  没有产生广告支出。

## 复核

- `node --test tests`：43/43 通过。
- 官方 Ads 归档审计：96463 条记录哈希不匹配 `0`、孤儿引用 `0`、manifest
  缺失 `0`；响应数量、对象哈希、对象大小均无不匹配；凭据指标为空。
- 静态运维台已检查：显示 18 个流、开放工单 `0`、两项待确认审批及
  `USD`/`SGD` 冲突；未检出公司名、ticket、授权码、Bearer、Cookie 或 email。

## 下一步

- 等待用户明确决定是否继续授权广告动作；当前书面材料仍有 `USD`/`SGD`
  冲突，不能据此放行。
- 后续只扩展官方只读数据源；Marketing API 继续留空，仓库和财务暂缓。
- 运维台保持静态只读。若未来要审批写入广告，应另建最小权限的受控执行
  入口、明确审批对象与参数卡哈希，并保留人工确认。
