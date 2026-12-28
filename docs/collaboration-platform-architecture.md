# 人工协作平台架构

## 定位

人工协作平台把业务中台、运维平台、知识治理和 Agent 平台的既有记录投影为
内部待办。它只处理内部读取、摘要和拉取路由，不是审批系统，也不是消息发送
工具。

审批权威仍在 `business_platform`。派单权威仍由业务中台和工具工厂的受控链
持有。协作平台不批准、不派单、不调用外部接口，不发送邮件、短信或 Webhook。

## 输入与投影

协作平台只读取权威记录和证据哈希，生成以下六类待办：

- 待审批事项。
- 安全事件。
- 运维升级事项。
- 知识复核事项。
- Agent 提案。
- 数据或采集事故。

待办只保存受限摘要码、优先级、状态、地区、店铺和证据 SHA-256。它不复制
原始业务载荷、买家 PII、地址、凭据、Token、URL 或外部通知地址。

路由只写内部拉取意图，目标队列限定为人工复核、运维、知识复核或数据管家
队列。交付模式固定为 `internal_pull`。路由不会主动推送。

## 数据库边界

表位于 `collaboration_platform`：

- `catalog_release`
- `todo`
- `route_intent`
- `todo_action`

固定为一个 SG 店铺范围。数据库触发器保证目录不可变、待办绑定字段不可变、
终态不可修改、路由只允许活动目录内的内部队列、动作审计只追加。目录、待办、
路由和动作的 `external_writes` 必须为 0，外部通知路由和审批/派单权限计数
也必须为 0。

迁移版本为 `collaboration_platform_001_foundation`。

## 控制面

协作阶段在知识治理之后运行，让本轮新提案可进入内部待办：

```text
intelligenceReview
  -> collaborationSync
  -> observabilityCapture
  -> healthSnapshot
```

`collaborationSync` 发布不可变目录并幂等同步待办。该阶段失败会使本轮控制面
状态降级，但不阻断后续可观测采集和健康快照。

## 验证

```text
npm run collaboration-platform:run
npm run collaboration-platform:status
npm run collaboration-platform:verify
npm run test:collaboration-platform
```

验收必须满足：

```text
active_collaboration_catalogs = 1
collaboration external writes = 0
external notification routes = 0
approval authority = 0
dispatch authority = 0
```
