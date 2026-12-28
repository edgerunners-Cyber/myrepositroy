# Ads 官方身份素材分页交接

日期：2026-12-28

## 已完成

- `identity_video_get` 按官方 `VIDEO` 与 `CAROUSEL` 两个独立范围采集。
- `BC_AUTH_TT`、`TT_USER` 使用最后一条返回内容的时间作为 cursor；`AUTH_CODE`
  使用下一页 token。
- 明确区分 `identity_unavailable`、`empty_page_without_item_time_cursor` 与
  `official_rate_limited`；官方限流最多重试 6 次。
- `VIDEO` scope key 保持旧格式并复用 7 天缓存；`CAROUSEL` scope key 带
  `:CAROUSEL`。
- 最终采集 run `afa0efd2-970d-4ebc-8e06-f2d497021ca8`：144 个范围中 138 个成功，
  6 个失败，7 次调用，真实外部写入 0。
- 剩余 6 个范围：`7393310714767229953:AUTH_CODE` 的 `VIDEO` 与 `CAROUSEL`
  返回官方 `code=40002 message=Failed to get user info.`；4 个 `BC_AUTH_TT`
  范围返回 `code=0, rowCount=0, has_more=true` 且无 item time cursor，归类为官方
  分页契约异常。
- 工单 `8`（P2，`ads.account.identity_videos`）保持开放。必须由真实采集成功或
  官方状态恢复自动收敛，禁止手工关闭。

## 验证

- `node scripts/audit-tiktok-ads-identity-pagination.mjs`：通过，只读。
- `npm run test:ads`：23/23。
- `npm run test:ads-workflow`：47/47。
- `npm run test:control-plane`：54/54。
- `npm run test:context`：9/9。
- 运维状态：18/18 数据流 `fresh`，`late=0`、`stale=0`、`failed=0`，
  完整性发现 0，开放工单 1 条（工单 `8`）。
- 未执行真实广告创建、修改、启停或预算调整。

## 证据

- 证据 ID：`EV-SG-AD-IDENTITY-PAGINATION-001`
- 报告：`reports/tiktok-ads-identity-pagination-verification-20261228.json`
- 报告 SHA-256：
  `69900c70946c7b308d37559812e1949004cff33690dcd0e6caef599579b2768e`
- 采集汇总：
  `reports/tiktok-ads-official-incremental-afa0efd2-970d-4ebc-8e06-f2d497021ca8.json`
