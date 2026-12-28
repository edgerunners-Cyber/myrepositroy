# 2026-12-25 官方 Ads MCP 只读补洞交接

## 状态

官方 Ads MCP 只读采集与补洞完成一轮。原始响应全部不可变归档；索引、
分页、哈希和凭证审计通过。未执行任何广告写操作。

## 运行

- 离线补索引：`ce0bee1d-4000-4644-9b23-eef2dfb80d9b`。
- 定向补洞首轮：`f1c6a1b2-7250-4e51-88a0-c57cda3577cb`。
- 创意报表被拒重试：
  `5159b269-f735-45d5-a737-275969a99d4d`、
  `898c360b-43e8-4ad6-b507-8b04c92a924d`。
- 创意报表成功：
  `94b289d3-44df-4bb3-8578-2dd2e52c3a40`。

## 官方账户口径

- Advertiser：`7504950952621948935`。
- 币种：`USD`。
- 时区：`Asia/Ho_Chi_Minh`。
- `create_time=1747382691`，换算出起始日 `2025-05-16`。
- 报表规则：`lifetime=false` 时使用闭区间 `start_date` 至 `end_date`，
  日期按广告账户时区。

## 本轮结果

- `creative_portfolio_list_get` 第 2 页：`6` 行。
- `file_music_get` 第 2–8 页：`6407` 行。
- `creative_report_get`：20 个 30 天窗口，覆盖 `2025-05-16` 至
  `2026-12-25`，成功 `226` 行。
- `page_get`：官方成功、`list` 为空、无分页缺口。
- `identity_video_get`：目标身份重试一次，仍为官方
  `51041 Internal service error.Please try in sometime.`。

## 创意报表字段纠偏

官方实际接受：

`spend`, `impressions`, `clicks`, `ctr`, `cpc`, `cpm`, `conversion`,
`cost_per_conversion`, `real_time_conversion`,
`real_time_cost_per_conversion`, `video_play_actions`,
`video_watched_2s`, `video_watched_6s`, `average_video_play`,
`video_views_p25`, `video_views_p50`, `video_views_p75`,
`video_views_p100`.

官方明确拒绝：

`conversion_rate`, `real_time_conversion_rate`, `app_install`,
`cost_per_app_install`, `registration`, `cost_per_registration`,
`purchase`, `cost_per_purchase`.

拒绝响应已作为官方 `40002` 原样归档；最终成功响应只使用官方实际接受
的指标。不得把 schema 文本中出现但接口拒绝的指标继续发送。

## 审计

- `record_versions=88826`
- `official_responses=2299`
- `official_objects=2299`
- `distinct_tools=51`
- `recordHashMismatches=0`
- `orphanRecordObjects=0`
- `recordsWithoutSameRunManifest=0`
- `responseCountMismatches=0`
- `objectHashMismatches=0`
- `objectSizeMismatches=0`
- `credentialIndicators=[]`
- 分页：`pageInfoGroups=162`，`incompleteGroups=0`

## 限制

- 官方 Ads MCP 授权只用于只读能力；授权“都可以用”不等于写权限。
- 未调用 Marketing API，未调用任意透传 `tool_execute`。
- 未创建、修改、启停广告，未改预算或出价，未上传或支付。
- 未证明 Ads 账户 `7504950952621948935` 属于 SG Shop
  `8647084055408379024`。
- 广告消耗不等于真实成本流水；报表 ROI 不等于正式保本 ROAS。
- 身份视频 `51041` 仍缺数据，不能把失败或空响应解释为无视频。

## 下一步

进入清洗层建设：从不可变官方对象生成规范化索引和分析视图，保留来源
SHA、run、请求参数、官方币种/时区和缺失规则；不回写原始层。
