---
id: DEC-0018
status: approved
decision_date: 2026-12-29
decided_by: user
---

# 保留妙手现有 MCP 密钥

## 决定

用户于 2026-12-29 明确指示“没事，直接用现有密钥隐藏即可”。因此不轮换妙手
现有 MCP key，继续使用仅保存在 provider 独立 DPAPI 目录中的密钥。

## 保管边界

- 现有密钥保持 `.secrets/wms/miaoshou_erp/mcp-key.dpapi`，不读取明文、不写入
  项目文件、命令行参数、环境变量、日志或聊天。
- `npm run wms:miaoshou:rotate-key` 作为未来可选的安全入口保留，本次不执行。
- 密钥曾出现在用户截图的暴露风险由用户明确接受；该风险仍被记录，不表述为
  已轮换或已消除。
- 现有密钥的真实只读探针和集成验证继续通过；外部写入仍须精确动作授权和独立
  审批。
