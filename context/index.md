# 上下文地图

## 先读

1. 聊天压缩恢复来自绑定实际 `SessionCwd` 的
   `D:\codex\agents\context-bridge` 检查点，不能绑定项目根。先读 hook 注入的
   checkpoint，再手动读取 `AGENTS.md`、`TIMEOFF.md`、`README.md` 并核对 Git。
2. `recovery/current.json` 是项目状态辅助检查点；`npm run context:recover`
   只验证仓库状态，不代替聊天恢复。
3. 重建项目上下文时依次读取：
   - `project.md`：目标、范围、不做事项。
   - `../knowledge/index.md`：广告操作、配置、错误和指标问题先查这里。
   - `current-state.md`：当前阶段、完成项、阻塞、下一步。
   - `architecture.md`：数据和上下文流向。
   - `data-sources.md`：事实源及优先级。
   - `metrics.md`：公式、单位和禁止解释。
   - `glossary.md`：统一术语。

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

- `npm run context:recover`：只读取并验证 `recovery/current.json`，校验大小、
  schema、隐私、完整性哈希和 Git 历史关系，然后输出紧凑状态与 `next_action`。
- `npm run context:checkpoint -- --file=<draft>`：从紧凑 JSON 草稿生成检查点。
  命令自动写入 `updated_at`、当前 `latest_commit` 和 `integrity_sha256`，验证
  失败时不覆盖旧检查点。后续线性提交保持有效，分叉历史判定为冲突。
- `rg -n "主题|错误原文|工具名" knowledge`：先查项目知识库。
- `npm run context:evidence -- --id=<evidence-id> --detail`：按需查证据详情。
- `npm run context:evidence -- --id=<evidence-id> --content`：按需读证据原文。
- `npm run context:evidence -- --source=report --status=active`：筛选证据摘要。
- `npm run context:heat`：从冷层重建热层。
- `npm run context:audit`：检查链接、预算、秘密、证据哈希。
- `npm run context:pack -- --task=TASK-P1B-AD-002`：输出当前控制任务的
  上下文包。

常规读取止于本页列出的短文件。只有审计失败或需要解释结论时读取全文证据。
