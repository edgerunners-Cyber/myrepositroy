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
- 自动上架输入明确为 Excel `.xlsx/.xlsm` 文件表；`Shop Code` 可逐行提供或用
  `--shop-code` 指定单店批次。飞书不是上架入口，只允许可选单向状态投影。
- `Check Product Listing` 留在业务中台精确计划预检；本地 CSV/XLSX 导出留在
  本地制品工具。
- 新增不可变 manifest/工具绑定表、proposed 注册守卫、零可执行和零写入约束。
- 两个原始迁移包已隔离解压到 `D:\codex\projects\tiktok-shop-workflow-imports`；
  明文 TikTok、DeepSeek、TAP 凭据已转入 DPAPI 并从解压副本清除。
- 真实库完成新增迁移和最新 manifest 登记：2 条工作流、9 个原子；全部
  `handler_status=bound_unverified`、`registration_status=proposed`、可执行数 0。
- 新增固定外部工作流运行时和两个 Python 规划桥接；运行时继承最小环境、禁用代理、
  校验输入哈希和结果字段，禁止凭据和外部执行权限。
- 便携 Python 3.12、`openpyxl`、`Pillow` 已安装在平台工具目录，不修改系统 PATH。
- 真实模板验证：上架模板规范化 2 个商品；TAP pid 样例生成 25 个单体计划候选；
  外部写入和网络请求均为 0。未就绪店铺计划按 blocked 失败关闭。
- 样例验证产物已清除；运行时禁止把迁移包内模板/样例当作业务需求输入。只有用户
  提交需求表后才运行指定工作流，不自动扫描或主动生成任务。
- 外部运行时和 onboarding 专项测试 12/12 通过。

# 当前阻塞

旧源码已找到，但不能原样执行：

- 上架通用 API 客户端对网络异常自动重试 3 次，包含 POST、DELETE 和图片上传。
- 上架旧流程把创建、提交和激活组合运行。DEC-0020 已批准旧包 26 店执行许可，
  但旧源码运行档案只有 3 套，其余 23 店需补齐 cipher、币种和仓库档案。
- TAP `generate_one` 对一个商品遍历多个 cipher，并使用 8 路并发，可能进行多次
  外部写尝试。
- 旧飞书输入同步先清空整表再创建；Token 注册表直接存飞书并使用个人 `lark-cli`。
- TAP 生成没有成功后官方只读回读绑定；返回的 `product_promotion_link` 需要加密。
- 当前主机未安装 `lark-cli`，TAP 飞书输入/回填仍未接入；上架主链路不依赖飞书。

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
- `tool-factory/external-workflow-runtime.mjs`
- `tool-factory/bridges/listing_plan.py`
- `tool-factory/bridges/tap_plan.py`
- `tests/tool-workflow-onboarding.test.mjs`
- `tests/external-workflow-runtime.test.mjs`
