# Agent 平台架构

## 定位

Agent 平台是受治理的内部劳动力目录和运行记录层。它把 SG 单店的智能分析
登记为可审计 Agent，只允许读取上下文并产出证据绑定的提案。

Agent 平台不批准审批、不派发外部动作、不调用工具工厂执行器、不读取凭据，
也不直接写 TikTok、仓库或通知渠道。

## 当前角色

目录版本 `agent-workforce-catalog.v1` / `2026-12-28.1` 登记 4 个角色：

| Agent | 职责 | 提案域 |
| --- | --- | --- |
| `sg-data-steward` | 数据质量、采集缺口和日报草稿 | 数据、来源、调度 |
| `sg-business-analyst` | 业务信号、业务卡和审批材料草稿 | 业务中台 |
| `sg-operations-steward` | 事故、恢复建议和升级摘要 | 运维平台 |
| `sg-knowledge-steward` | 知识复核和更新提案 | 智能编排、知识库 |

所有角色固定绑定：

- 地区 `SG`。
- 店铺 `8647084055408379024`。
- `approvalAuthority = false`。
- `dispatchAuthority = false`。
- `externalWriteAllowed = false`。
- `credentialAccess = false`。

## 运行记录

每次 Agent 运行必须绑定：

- 输入清单 SHA-256。
- 上下文引用和版本。
- 策略版本。
- 知识快照 SHA-256。
- 目录版本与目录 SHA-256。

运行状态只允许 `running`、`succeeded`、`failed`、`abstained`。运行绑定字段
不可修改；结束态不可回退或删除。每次运行强制 `external_writes = 0`。

提案只在 `succeeded` 运行后写入，且只能写入一次。提案包含类型、目标域、
证据引用、安全 JSON 载荷和载荷 SHA-256。提案不可修改或删除。载荷禁止凭据、
URL、`@`、原始敏感响应和超限内容。

## 数据与触发边界

数据库表位于 `agent_platform`：

- `workforce_catalog_release`
- `agent_run`
- `proposal`

数据库触发器保证：

- 同时只有一个 active 目录。
- 目录版本、内容、哈希和数量不可篡改。
- 已结束运行不可修改。
- 提案必须绑定成功运行和已注册 Agent 边界。
- 已写入提案不可修改或删除。

控制面阶段顺序为：

```text
sourceRegistry
  -> scheduleRegistry
  -> agentRegistry
  -> intelligenceReview
  -> healthSnapshot
```

`agentRegistry` 只发布并幂等登记当前目录，不创建业务卡、不执行任务、不产生
外部写入。注册失败会降级控制面运行，但仍生成健康快照。

## 健康快照

`control-plane-health.v9` 增加：

- 当前 Agent 目录版本与 active 目录数量。
- 角色总数、active 角色数、外部写角色数。
- 运行中、24 小时失败、外部写 run 数。
- 24 小时提案数。
- 调度到期、运行、退避、阻塞、租约、执行器不可用、未知结果和外部写计数。
- Capability run 运行中、24 小时失败、租约过期、过期未回收、外部写入占用和
  24 小时最长耗时。

过期未回收运行或外部写入越界进入总控 critical 人工审查；已回收租约进入
高优先级人工运维审查。

同一版本还投影统一店铺授权目录：总店铺、已授权、ready、候选仓待定、撤销、
主店和超过24小时未核验数量。主店丢失或出现撤销授权进入 critical 审查；
授权目录超过24小时未核验进入高优先级人工运维审查。候选仓待定属于显式策略
状态，不当作故障。

验收必须满足：

```text
active_agent_catalogs = 1
agent_external_write_runs = 0
```

## 命令

```text
npm run agent-platform:run
npm run agent-platform:status
npm run agent-platform:verify
npm run agent-platform:soak
npm run test:agent-platform
```

## 后续演进

后续增加 Agent 执行器时，仍需经过输入清单、只读工具、证据引用和提案边界。
任何审批、派单或外部写动作仍由业务中台、工具工厂和人工审批链负责。
