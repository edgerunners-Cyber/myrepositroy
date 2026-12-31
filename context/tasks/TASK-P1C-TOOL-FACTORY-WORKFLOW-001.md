---
id: TASK-P1C-TOOL-FACTORY-WORKFLOW-001
title: 自动上架与 TAP 链接工作流接入工具工厂
status: adapter-hardening
started_at: 2026-12-30T07:36:00Z
priority: P1C-engineering
decision_files:
  - context/decisions/DEC-0028-tap-independent-credentials-and-official-response-proof.md
  - context/decisions/DEC-0029-image-upload-official-response-proof.md
  - context/decisions/DEC-0030-listing-stock-and-presale-defaults.md
  - context/decisions/DEC-0031-manual-monthly-presale-renewal-ledger.md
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
- 自动上架 8 个原子均绑定固定发送器、字段白名单、单次发送和终态证据：
  image、create、partial_edit、price、inventory、activate、deactivate、delete。
- 图片上传已改为批准工作区制品：校验相对路径、大小和 SHA-256 后发送
  multipart；签名 body 为空、不带 `shop_cipher`、禁止 5xx 自动重发。官方 URI
  响应通过 `official_write_response` 校验，原文进入加密载荷库。
- DELETE 已得到控制面签名支持；删除成功以官方商品详情返回不存在确认。
- 2026-12-31.3 catalog 已登记；9 个原子全部 `bound_verified`。
- `review --tools=all` 实测 9/9 符合提升条件；owner 以
  `--reviewed --reviewer=local-owner-27896` 完成显式审查并提升为 `ready`，
  审计事件 9 条，外部写入 0。
- TAP 独立 Provider 已从隐藏 DPAPI 读取应用密钥、refresh token 并自动续期；
  access token 续期后，只读 `category_assets` 实测 HTTP 200、API code 0、3 个资产。
- TAP 固定发送器只接受单 store/Campaign/Product/Region/Cipher/佣金率精确计划。
  5xx、超时和非法成功包不重发；生成的 promotion link 只进入加密载荷库。
- `TikTokTapLinkWorker1m` 已注册并每分钟领取 `tap.link.generate`；无请求时
  实测执行 0、过期租约回收 0、外部写入 0。
- `tap:intake` 已串联 pid 文件、固定 TAP 规划桥、授权店铺过滤、幂等请求创建和
  直接排队；默认只读预览，`--execute` 才入队。临时单商品预览得到 1 个精确请求、
  0 blocked、0 外部写入，预览产物已清理。
- `listing:intake` 已补齐两阶段编排：`prepare` 校验 Excel、提取图片、要求独立
  文案清单并排队图片上传；`resume` 在所有图片成功后解密官方 URI、运行固定
  payload 桥、冻结全局唯一 SKU 计划并排队草稿创建。
- 临时 Excel+图片+文案清单只读预演通过：1 个商品、1 个图片上传计划、0 blocked、
  0 外部写入；临时工作簿、图片、文案和 workflow-run 已清理。
- 上架 payload 默认库存改为 5：网络为空时填 5，显式库存（含 0）保持。
- 所有工具工厂流程上架商品的每个 SKU 默认写入 `PRE_ORDER` + 30 天；
  移除旧包无效顶层 `pre_sale`。
- 官方目录与 `Partial Edit Product` 已复核：没有店铺级预售续开接口，只有 SKU 级
  `pre_sale`；在线预售修改存在明确限制，月度续开不得伪造为商品编辑自动执行。
- 新上架商品官方创建回读后登记 30 天预售续开台账；每天 09:00 只读检查到期项。
  人工在 Seller Center 续开后可用 `presale:renewals:confirm` 登记下一周期；
  确认命令只写内部追加式审计，平台写入 0。
- `TikTokListingWorkflowWorker1m` 已注册并每分钟领取 9 个固定上架节点；
  无请求时实测执行 0、过期租约回收 0、外部写入 0。
- 两个 Worker 执行前都会查询 `tool_registry`；只领取 `registration_status=ready`
  且 `enabled=true` 的工具，`proposed` 请求保持不执行。
- `shops:listing-readiness` 已按“每工具实际需要店铺”修正口径：26 店是最大
  许可范围；当前需要工具的 15/15 均已授权，其中 12 ready、3 个仓库依赖型
  工具待人工选仓；其余 11 店为 `outside_required_scope`。
- 用户决定 Global Edit Lab、JOYRUQO、Polaris Jewelry 临时选择官方
  `Boostware SG` 候选；新增 `shops:select-warehouse` 和不可变选择事件表。
- 三店仓库已更新为官方 Boostware SG ID，选择人 `local-owner-27896`、原因和
  候选快照哈希已写入 3 条追加式审计，外部写入 0。
- 逐工具 9/9 现均为 15/15 运行就绪。

# 当前阻塞

旧源码已找到，但不能原样执行：

- 上架通用 API 客户端对网络异常自动重试 3 次，包含 POST、DELETE 和图片上传。
- 上架旧流程把创建、提交和激活组合运行。DEC-0020 已批准旧包 26 店执行许可，
  但旧源码运行档案只有 3 套，其余 23 店需补齐 cipher、币种和仓库档案。
- TAP `generate_one` 对一个商品遍历多个 cipher，并使用 8 路并发，可能进行多次
  外部写尝试。
- 旧飞书输入同步先清空整表再创建；Token 注册表直接存飞书并使用个人 `lark-cli`。
- TAP 没有生成后的官方 GET 回读；官方同步成功响应作为终态证据，原文进入
  工具工厂加密库，普通结果只存链接哈希和加密载荷引用。
- 当前主机未安装 `lark-cli`，TAP 飞书输入/回填仍未接入；上架主链路不依赖飞书。
- 图片上传没有 URI 级官方只读接口；已按 DEC-0029 使用严格官方同步响应作为
  终态，不再次上传冒充满意回读。
- TAP 独立 Provider 已解决；不得把店铺 Token 或店铺授权器复用于 TAP。
- 3 店临时 Boostware SG 选择已完成；后续若更换仓库必须显式改仓并保留新审计。

历史迁移阻塞已修复：迁移器跳过已记录的同名版本；`065` 不删除历史，而是将
`item_source_record` 10 条、`inventory_balance_observation` 4 条较旧完全重复
观察标记 `duplicate_archived_at`，随后建立 4 个部分唯一索引。全量
`postgres:migrate` 已通过，活动重复 0、4 个索引存在。

# 下一步

9 个工具已完成 proposed-to-ready 审查并处于 ready，15/15 所需店铺运行档案
全就绪。任何真实需求表尚未提交时，不主动生成外部任务。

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
