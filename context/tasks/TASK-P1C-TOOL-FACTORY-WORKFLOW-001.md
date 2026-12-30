---
id: TASK-P1C-TOOL-FACTORY-WORKFLOW-001
title: 自动上架与 TAP 链接工作流接入工具工厂
status: blocked-source-binding
started_at: 2026-12-30T07:36:00Z
priority: P1C-engineering
---

# 目标

把其他会话已完成的自动上架、TAP 链接导出工作流拆成可审批、单次发送、官方回读
的工具工厂原子动作，不让工厂执行整段业务流程或任意脚本。

# 已完成

- 建立 `tool-workflow-onboarding.v1` 目录、严格 manifest 校验和稳定哈希。
- 登记自动上架 3 个候选原子：上传商品图片、创建商品、激活商品。
- 登记 TAP 1 个候选原子：生成 Affiliate Partner Campaign Product Link。
- `Check Product Listing` 留在业务中台精确计划预检；本地 CSV/XLSX 导出留在
  本地制品工具。
- 新增不可变 manifest/工具绑定表、proposed 注册守卫、零可执行和零写入约束。
- 真实库完成新增迁移和登记：2 条工作流、4 个原子；全部
  `handler_status=not_bound`、`registration_status=proposed`、可执行数 0。
- 专项测试 7/7；全量 `verify:release` 624 项，623 通过、1 跳过、0 失败。

# 当前阻塞

用户所述其他会话缺少可读取的源码路径或导出文件。当前仓库、其他本机项目和可访问
会话产物中没有这些工作流的实际适配器源码。不得把官方接口文档当成已完成源码。

全量 `postgres:migrate` 当前会在已应用的历史 `027_wms_runtime_support.sql`
重建唯一索引时，被现有重复记录阻断；本轮未修改或删除这些数据，只单独应用了新增
`007_workflow_onboarding.sql`。后续需要单独修复迁移器或历史数据，不与本任务混做。

# 下一步

取得旧工作流目录或导出文件后，逐个拆分 HTTP 写入客户端并补齐字段白名单、计划
哈希、预检查、幂等键、单次发送、官方回读、失败映射和加密输出。适配器及测试通过
前，4 个原子工具继续保持 proposed。

# 证据

- `docs/tool-workflows-onboarding.md`
- `tool-factory/workflow-catalog.mjs`
- `tool-factory/workflow-onboarding-service.mjs`
- `tool-factory/migrations/007_workflow_onboarding.sql`
- `tests/tool-workflow-onboarding.test.mjs`
