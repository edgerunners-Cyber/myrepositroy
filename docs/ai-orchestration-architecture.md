# AI Agent 与事件驱动运营架构

更新时间：2026-12-31

## 原则

- 数据同步、精确 API 调用、备份和官方回读是确定性工具，不交给模型猜测。
- 判断、归因、优先级、后续动作和异常处理由 AI Agent 完成。
- AI 永远不直接执行外部写。调预算、调 ROAS、停投、上架、TAP、库存调整都只能
  生成精确计划或建议，再由任意活跃成员一人审批。
- 所有 AI 输入、提示词版本、输出和动作建议保存 SHA-256 与追加式运行审计。
- 密钥只从现有隐藏 DPAPI 读取，不进入提示词、数据库、日志或返回对象。

## Agent 层

### 广告分析 Agent

- 采集官方监控快照和日报后分析 Campaign 表现。
- 只允许 8 类决策，并强制每个动作 `requires_approval=true`。
- 预算调整不能越过精确计划的现金上限。
- 受控建议自动生成新的 draft 计划，不自动投放。
- 审批页最终执行仍绑定计划 SHA-256 和单次发送约束。

### 经营日报 Agent

- 每次生成多店日报时调用模型，输入只含安全店铺指标和系统派生事实。
- 统一币种与窗口，禁止跨店相加 GMV，禁止把全历史财务/退款数量与 7 天订单比较。
- 输出综合判断、跨店发现、优先行动、风险和复盘建议，写入 Markdown、Word 和 PDF。
- 模型失败时明确写“AI 分析暂不可用”，确定性指标和日报文件仍正常生成。

### 商品优化 Agent

- 使用官方建议、SEO、诊断和外部同类爆款结构生成标题、描述候选。
- 只使用商品自身事实改写，不复制外部品牌、名称或句子。
- 审批后才发布到标题/描述白名单字段，按 7 天轮次监测。

### 通用经营与运维 Agent

事件类型与 Agent：

- `commerce.instruction.requested` → `business_analyst`
- `daily_brief.generated` → `daily_brief_analyst`
- `inventory.reconciliation.completed` → `inventory_analyst`
- `operations.exception.detected` → `maintenance_analyst`
- `workflow.result.review` → `workflow_review_analyst`

通用输出只允许总结、发现、风险、后续复盘和审批门禁动作建议。它不能任意选工具
或自动执行外部写。

## 事件驱动链路

```text
用户指令 / Webhook / 采集完成 / 工作流失败 / 健康异常
    ↓
写入 ai_platform.event + pg_notify('ai_orchestrator')
    ↓
Agent Worker 使用租约领取事件
    ↓
构造白名单输入 → DeepSeek 严格 JSON → 输出校验
    ↓
保存 ai_platform.run
    ↓
保存 ai_platform.action_proposal（必须审批）
    ↓
工作台审批 → 精确计划 → 工具执行 → 官方回读
```

生产运行使用：

```powershell
npm run ai:orchestrator:listen
```

Worker 通过 PostgreSQL `LISTEN ai_orchestrator` 直接响应事件，不做高频业务轮询。
测试阶段可使用 `npm run ai:orchestrator:run` 或测试计划任务产生事件和验证全链路；
正式上线后应切到 listener，定时器只保留低频漏事件补偿，不承担业务调度。

## 审计与失败处理

- 事件按 `dedupe_key` 幂等，多 Worker 使用 `FOR UPDATE SKIP LOCKED`。
- 处理中事件有租约，Worker 崩溃后可恢复。
- AI 失败记录 `ai_platform.run(status=failed)`，指数退避重试。
- 模型输出 unknown action、缺证据、带凭据字段或试图绕过审批时直接阻断。
- 外部执行 `unknown` 永不自动重试。
- 定时触发、手工指令、Task 完成和异常信号最终进入同一事件模型。

## 测试与压力

- DeepSeek 客户端、隐藏密钥读取和严格 JSON 使用 mock transport 测试。
- 广告 AI 决策、失败重试、同日幂等、审批门禁和草稿计划生成有完整单测。
- 日报 AI 输入脱敏、单位换算、窗口约束、动作审批和 Word/PDF 输出有完整单测。
- 通用 AI 事件真实调用验证了 DeepSeek 返回与 AI run 审计。
- PostgreSQL `LISTEN/NOTIFY` 监听模式已做真实事件冒烟。
- AI 事件压力测试：8 Worker 并发处理 1,000 事件，0 失败、无重复、无残留。
- 门户 HTTP 压力测试：25 并发、500 请求，0 失败。
- 现有极限负载、混沌长稳、Agent 长稳、多节点长稳、故障切换、HA 共识和分页
  故障注入均通过。
