# 可观测平台架构

## 定位

可观测平台只读现有平台表，生成版本化内部健康快照。它不调用网络、不访问
TikTok、仓库或财务写入口，不执行命令、派单、审批或通知。

所有指标固定为一个 SG 店铺范围：

```text
region = SG
shopId = 8647084055408379024
```

## 指标目录

当前目录版本为 `2026-12-28.1`，包含 12 个只读指标：

- 数据新鲜度与质量。
- 连接器、采集运行和外部写计数。
- 调度目录、运行和失败计数。
- 业务积压、审批和派单。
- 事故、风险和运维积压。
- 控制面 Worker 运行。
- Agent 目录、运行和提案。
- 知识复核积压。

每项指标强制 `readOnly = true`、`externalWriteAllowed = false`。目录拒绝
凭据、URL、任意 SQL、原始载荷和外部动作字段。

## 数据库边界

表位于 `observability_platform`：

- `metric_catalog_release`
- `health_snapshot`

目录只有一个活动版本，发布后不可修改或删除。健康快照只允许追加，必须绑定
活动目录版本和 SHA-256，并通过触发器校验指标数量、规范化 JSON 和摘要哈希。
快照 `external_writes` 必须为 0。

迁移版本为 `observability_platform_001_foundation`。

## 控制面

可观测阶段读取协作和知识治理本轮完成后的内部状态：

```text
intelligenceReview
  -> collaborationSync
  -> observabilityCapture
  -> healthSnapshot
```

`observabilityCapture` 每次运行追加一个健康快照。重复运行追加新快照是预期
行为，不把快照当作幂等表。阶段失败会降级本轮控制面状态，但后续健康快照
仍执行。

## 验证

```text
npm run observability-platform:run
npm run observability-platform:status
npm run observability-platform:verify
npm run test:observability-platform
```

验收必须满足：

```text
active_observability_catalogs = 1
observability external write snapshots = 0
read only metric count = 12
```
