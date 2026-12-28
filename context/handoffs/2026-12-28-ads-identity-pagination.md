# Ads 官方身份素材分页交接

日期：2026-12-28

## 已完成

- `identity_video_get` 按官方 `VIDEO` 与 `CAROUSEL` 两个独立范围采集。
- `BC_AUTH_TT`、`TT_USER` 使用最后一条返回内容的时间作为 cursor；`AUTH_CODE`
  使用下一页 token。
- 明确区分 `identity_unavailable`、`empty_page_without_item_time_cursor`、
  `official_rate_limited` 与采集器故障；官方限流最多重试 6 次。
- `VIDEO` scope key 保持旧格式并复用 7 天缓存；`CAROUSEL` scope key 带
  `:CAROUSEL`。
- 权威采集 run `4ff71f7b-851b-4d64-816f-f1ef3e2324aa`：144 个范围中 138 个成功，
  6 个官方源限制、`collector_failures=0`，7 次调用，真实外部写入 0。
- 剩余 6 个范围：`7393310714767229953:AUTH_CODE` 的 `VIDEO` 与 `CAROUSEL`
  返回官方 `code=40002 message=Failed to get user info.`；4 个 `BC_AUTH_TT`
  范围返回 `code=0, rowCount=0, has_more=true` 且无 item time cursor，归类为官方
  分页契约异常。
- 工单 `8`（P2，`ads.account.identity_videos`）已由 A1 正常维护生命周期自动置为
  `resolved`，未手工关闭。旧 case `e30f2c72-f9de-4a1f-87d8-ba0ecf0dd217` 已由
  标准 worker 自动收敛为 `verified_healthy`，`automatic_attempts=1`。

## 验证

- `node scripts/audit-tiktok-ads-identity-pagination.mjs`：通过，只读。
- `npm run test:ads`：25/25。
- `npm run test:ops`：18/18。
- `npm run test:ads-workflow`：47/47。
- `npm run test:control-plane`：54/54。
- `npm run test:context`：9/9。
- 运维状态：18/18 数据流 `fresh`，`late=0`、`stale=0`、`failed=0`，
  完整性发现 0，开放工单 0，开放 case 0，运行中 run 0。
- 未执行真实广告创建、修改、启停或预算调整。

## 证据

- 证据 ID：`EV-SG-AD-IDENTITY-PAGINATION-001`
- 报告：`reports/tiktok-ads-identity-pagination-verification-20261228.json`
- 报告 SHA-256：
  `69900c70946c7b308d37559812e1949004cff33690dcd0e6caef599579b2768e`
- 采集汇总：
  `reports/tiktok-ads-official-incremental-afa0efd2-970d-4ebc-8e06-f2d497021ca8.json`
- 新证据 ID：`EV-SG-AD-IDENTITY-SOURCE-LIMITATIONS-001`
- 新报告：
  `reports/tiktok-ads-identity-source-limitations-verification-20261228.json`
- 新报告 SHA-256：
  `3f31c91905a037dc8ca16ae1c8a565b7de2d41b99835d0aae8dcb819b4e08470`
- 新采集汇总：
  `reports/tiktok-ads-official-incremental-4ff71f7b-851b-4d64-816f-f1ef3e2324aa.json`
