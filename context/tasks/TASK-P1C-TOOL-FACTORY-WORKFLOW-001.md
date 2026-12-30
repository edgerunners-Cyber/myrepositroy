---
id: TASK-P1C-TOOL-FACTORY-WORKFLOW-001
title: 自动上架与 TAP 链接工作流接入工具工厂
status: adapter-hardening
started_at: 2026-12-30T07:36:00Z
priority: P1C-engineering
---

# 目标

把其他会话已完成的自动上架、TAP 链接导出工作流拆成可审批、单次发送、官方回读
的工具工厂原子动作，不让工厂执行整段业务流程或任意脚本。

# 已完成

- 建立 `tool-workflow-onboarding.v1` 目录、严格 manifest 校验和稳定哈希。
- 登记自动上架 8 个候选原子：上传图片、创建商品、局部编辑、改价、改库存、
  激活、停用、删除。
- 登记 TAP 1 个候选原子：生成 Affiliate Partner Campaign Product Link。
- 自动上架输入明确为 Excel/CSV 文件表；飞书不是上架入口，只允许可选单向状态投影。
- `Check Product Listing` 留在业务中台精确计划预检；本地 CSV/XLSX 导出留在
  本地制品工具。
- 新增不可变 manifest/工具绑定表、proposed 注册守卫、零可执行和零写入约束。
- 两个原始迁移包已隔离解压到 `D:\codex\projects\tiktok-shop-workflow-imports`；
  明文 TikTok、DeepSeek、TAP 凭据已转入 DPAPI 并从解压副本清除。
- 真实库完成新增迁移和最新 manifest 登记：2 条工作流、9 个原子；全部
  `handler_status=bound_unverified`、`registration_status=proposed`、可执行数 0。
- 专项测试 7/7；全量 `verify:release` 624 项，623 通过、1 跳过、0 失败。

# 当前阻塞

旧源码已找到，但不能原样执行：

- 上架通用 API 客户端对网络异常自动重试 3 次，包含 POST、DELETE 和图片上传。
- 上架旧流程把创建、提交和激活组合运行。DEC-0020 已批准旧包 26 店执行许可，
  但旧源码运行档案只有 3 套，其余 23 店需补齐 cipher、币种和仓库档案。
- TAP `generate_one` 对一个商品遍历多个 cipher，并使用 8 路并发，可能进行多次
  外部写尝试。
- 旧飞书输入同步先清空整表再创建；Token 注册表直接存飞书并使用个人 `lark-cli`。
- TAP 生成没有成功后官方只读回读绑定；返回的 `product_promotion_link` 需要加密。
- 当前主机未安装 `lark-cli`，生产飞书同步必须改用受控服务端 Open API 适配器。

全量 `postgres:migrate` 当前会在已应用的历史 `027_wms_runtime_support.sql`
重建唯一索引时，被现有重复记录阻断；本轮未修改或删除这些数据，只单独应用了新增
`007_workflow_onboarding.sql`。后续需要单独修复迁移器或历史数据，不与本任务混做。

# 下一步

逐个拆出固定写入适配器并补齐字段白名单、计划哈希、预检查、幂等键、单次发送、
官方回读、失败映射和加密输出。26 店执行许可全部开放；先建立 23 店运行档案，
所有 9 个原子在适配器验收前继续保持 proposed。

# 证据

- `docs/tool-workflows-onboarding.md`
- `tool-factory/workflow-catalog.mjs`
- `tool-factory/workflow-onboarding-service.mjs`
- `tool-factory/migrations/007_workflow_onboarding.sql`
- `tests/tool-workflow-onboarding.test.mjs`
