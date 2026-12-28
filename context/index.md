# 上下文地图

## 先读

1. `project.md`：目标、范围、不做事项。
2. `../knowledge/index.md`：广告操作、配置、错误和指标问题先查这里。
3. `current-state.md`：当前阶段、完成项、阻塞、下一步。
4. `architecture.md`：数据和上下文流向。
5. `data-sources.md`：事实源及优先级。
6. `metrics.md`：公式、单位和禁止解释。
7. `glossary.md`：统一术语。

## 按需读取

- 长期规则：`decisions/`
- 活动工作：`tasks/`
- 最近交接：`handoffs/`
- 追加事件：`history/`
- 临时输入：`inbox/`
- 证据热层（默认）：`evidence-hot.json`
- 证据冷层（完整兼容索引）：`evidence-index.json`

## 事实优先级

实时验证数据 > 已批准决策和指标 > 任务记录 > 交接 > 历史聊天。

报告全文不进入默认上下文。上下文保存结论和证据引用。

## 预算

- 启动层不超过 16 KiB。
- 单任务附加内容不超过 16 KiB。
- 完整任务包不超过 32 KiB。

## 操作

- `rg -n "主题|错误原文|工具名" knowledge`：先查项目知识库。
- `npm run context:evidence -- --id=<evidence-id> --detail`：按需查证据详情。
- `npm run context:evidence -- --id=<evidence-id> --content`：按需读证据原文。
- `npm run context:evidence -- --source=report --status=active`：筛选证据摘要。
- `npm run context:heat`：从冷层重建热层。
- `npm run context:audit`：检查链接、预算、秘密、证据哈希。
- `npm run context:pack -- --task=TASK-P1B-AD-001`：输出当前准备任务的
  上下文包。

常规读取止于本页列出的短文件。只有审计失败或需要解释结论时读取全文证据。
