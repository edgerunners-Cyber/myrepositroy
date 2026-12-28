---
date: 2026-12-28
status: verified
---

# 控制面与自动更新

- Windows 计划任务已注册。`TikTokControlPlaneWorker1m` 每分钟运行；
  `TikTokSystemAutoPublish15m` 每 15 分钟运行；
  `TikTokControlPlaneOperatorApi` 登录后常驻并仅监听 `127.0.0.1:3210`。
- 信号路由在单事务内验证、锁行并消费 `received` 信号。重复调用返回已有业务卡。
  仅白名单来源可路由；未知来源进入 `ignored`，格式错误进入安全 `failed`。
  路由不自动审批，也不自动派发外部写入。
- 审批和安全事件按 `allowedShopIds` 隔离。跨店对象与不存在对象统一返回 HTTP
  404。校验发生在幂等记录写入和业务调用之前；显式授权的多店操作仍可用。
- 自动发布只暂存源码白名单，拒绝 `.env`、`.secrets`、`.runtime`、`data`、
  `reports` 和凭据文件。脚本扫描暂存差异，运行控制面、广告工作流和上下文测试；
  全部通过才提交并推送 `main`。运行时 Git 路径和凭据助手需在计划任务环境验证。
- 快照流可由成功采集任务推进新鲜度。`partial` 和 `failed` 不可推进；成功返回
  0 个新版本不再误判为过期。
- 真实数据库烟测通过：外部写入 `0`，失败执行和采集异常均升级为人工处理。
  控制面测试 53/53、运维测试 16/16、广告工作流测试 47/47。
- 当前 18/18 数据流为 `fresh`，`late=0`、`stale=0`、`never=0`，P0/P1 为 0。
  仅剩 1 条旧 `ads.account.identity_videos` P2 部分完成采集工单。
