# 2026-12-25 官方 Ads 工具恢复交接

时间：2026-12-25T06:30:38Z

## 已完成

- 修复官方工具轮次状态：先被官方拒绝、最后成功，整轮记为 `succeeded`；
  最后一次仍失败才记为 `error`。原始拒绝和成功响应均未修改。
- `report_integrated_get`、`gmv_max_report_get`、`creative_report_get`、
  `identity_video_get` 四个 P1 工具由独立恢复 run
  `04c8f01b-c12e-4b49-b7e1-31d9bbd9a459` 复验；4 个请求均为 `code=0`，
  返回 `1000`、`38`、`1`、`1` 行。
- 历史 `51041` 与失败轮次保留；恢复 run 单独记录。最新工具状态由成功
  复验恢复，未改写旧证据。
- `verificationOnly=true` 的恢复探针不刷新采集时效，不当作 Ads 新数据。
- 维护工单按最后官方状态分类为内部服务、权限、参数或官方 API 错误。
- 新增 `TikTokAdsOfficialRecovery30m`，每 30 分钟运行一次，仅以
  `--only-failures` 复验当前失败工具。任务已注册并试跑成功。

## 复核

- Ads 官方归档审计：`ok=true`，`official_responses=2303`，
  `official_objects=2303`，完整性问题 `0`，凭据指标 `[]`。
- 分页审计：`ok=true`，`incompleteGroups=0`。
- 恢复测试 `5/5`；项目测试合计 `35/35` 通过。
- 维护 run `92d84be1-e210-475e-a030-4009186a1f2a`：`15` 个流
  `fresh`，开放工单 `0`。

## 边界与下一步

- Ads 新数据自动增量采集仍未开放；Marketing API 继续留空。
- 本轮未调用广告写接口，未改预算、出价、素材或广告状态。
- 后续只扩展官方可返回、可审计的新数据采集；恢复探针不替代新数据任务。
