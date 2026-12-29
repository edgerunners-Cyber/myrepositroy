# 项目工作规则

本文件是项目入口规则。继续遵守 `D:\codex\AGENTS.md` 及用户规定的
PowerShell 7、凭据、隐私和存储规则。

## 开始任务前

1. 先运行 `npm run context:recover`。它只读取并验证
   `context/recovery/current.json`；验证通过后按输出中的 `next_action` 继续，
   不重复扫描整个仓库或上下文。
2. 只有检查点缺失、损坏、完整性哈希不符、Git SHA 冲突或验证失败时，才读取
   与该失败对应的证据。
3. 需要重新建立上下文时，按顺序读取：

   - `D:\codex\AGENTS.md`
   - 本文件
   - 广告操作、配置、错误、指标口径或排障任务先读 `knowledge/index.md`，用
     `rg` 查 `knowledge/` 相关条目
   - `context/index.md`
   - `context/current-state.md`
   - 当前任务文件引用的决策和交接
   - 仅在需要验证时读取报告中对应的小节

不要默认读取全部聊天、全部报告或全部数据库行。

## 知识库优先

出现广告操作、配置、错误、指标或能力边界问题，固定按以下顺序：

1. 先查 `knowledge/index.md` 和 `knowledge/` 的原子条目。
2. 知识缺失、冲突、过期，或与实时响应不一致时，查官方 MCP 工具 schema 和
   TikTok 官方文档。
3. 官方仍无答案时才查外部资料。外部资料只作低置信度补充。
4. 验证后的结论回写知识库，记录来源、证据、验证时间和复核日期。

知识库冲突不得静默覆盖。可并行、可验证任务优先用专职 agent/worker（`DEC-0010`）。

## 事实优先级

1. 已验证实时数据
2. 当前官方工具 schema 与官方文档
3. 已批准决策、知识库稳定结论和指标定义
4. 已验证本地实现
5. 当前任务记录与最近交接
6. 外部资料
7. 历史聊天

冲突不得静默覆盖。新范围或新口径必须新增决策。

## 上下文规则

- `context/` 是导航和稳定结论，不是原始数据仓库。
- 大报告、SQL、原始响应和日志留在底层；上下文只存短摘要和证据引用。
- 每项可复用结论必须绑定证据 ID、路径、SHA-256、生成时间和数据水位。
- 报告哈希变化后，旧结论必须视为过期并重新核验。
- 已批准决策只追加，不改写历史。
- 临时想法只进 `context/inbox/`，默认 7 天过期，不得视为批准事实。

## 项目边界

- 当前只验证 SG 单店平台经营闭环。
- 只用现有 TikTok 平台数据。
- 采购成本、人工、仓储、实际广告净消耗、银行到账、净利润保持 `NULL`。
- 平台结算贡献不是利润。
- 多行订单费用不得摊到 SKU。
- 无 `quantity`，订单行数量不能称为销量件数。
- 已完成售后退款只认
  `RETURN_OR_REFUND_REQUEST_COMPLETE`。

## 更新规则

- 已验证结果更新 `current-state.md`、任务和交接。
- 新决策写入 `decisions/`。
- 新报告先登记到 `context/evidence-index.json`。
- 上下文不写入 Token、授权码、Cookie、密码、买家 PII、银行账号或原始载荷。
- `context/recovery/current.json` 是压缩或重启后的固定恢复入口，最大 12 KiB。
  它只保存紧凑状态和下一步，不保存聊天全文、长报告、代码、原始数据或凭据。
- 任务结束前用安全草稿运行
  `npm run context:checkpoint -- --file=<draft>` 更新检查点，确保
  `latest_commit`、`updated_at` 和完整性哈希与新状态一致。

## 快速命令

```text
rg -n "错误原文|工具名|指标名" knowledge
npm run context:recover
npm run context:checkpoint -- --file=<draft>
npm run context:audit
npm run p1a:closure
npm run context:pack -- --task=TASK-P1A-005
```

启动包上限 32 KiB。超限时先缩减摘要，不跳过审计。
