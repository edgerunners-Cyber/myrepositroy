# 当前状态

更新时间：2026-12-30T10:01:00Z

## 阶段与门禁

- 经营数据仍验证 SG 单店；上架按 DEC-0020 开放 26 店。
- 官方字段、时区、币种和日期为准；原始响应不可变，派生层另建。
- 未获明确确认，不创建、上传、启用、修改预算、暂停或停止广告。
- 真实采购成本、人工、仓储、到账、现金净消耗和利润保持 `NULL`。
- S6/S7 未批准；绑定通过不等于开投批准。日预算、天数和累计现金门禁
  按计划显式审批，`USD 50` 仅历史测试。

## 运行态

- 双 Worker 每分钟运行：`TikTokControlPlaneWorker1m` 跑快速控制面，
  `TikTokSchedulingRuntime1m` 跑租约调度；最近控制面运行成功。
- 控制面、调度、审批 API 等任务由稳定 Node 入口运行；5 个 PowerShell 任务经
  `scripts/run-pwsh-task.mjs` 动态解析 pwsh，22 个 TikTok 任务失效路径 0。
- `TikTokSystemAutoPublish15m` 仅在全量验证、无重叠、无 `outcome_unknown`、
  外部写入 0 且推送完成后恢复 `Ready`。旧 `TikTokWmsMaintain15m` 保持
  `Disabled`，WMS 只有统一运行时一个所有者。
- 本地审批 API 由 `TikTokControlPlaneOperatorApi` 启动，仅监听
  `127.0.0.1:3210`；2026-12-29 已恢复为 `Running`，根页返回 200、`no-store`
  且带 CSP。审批页不是外部写授权。
- 来源目录 `2026-12-29.4`：55 个能力、36 个启用只读、12 个受控写、2 个阻塞、
  3 个禁用。调度目录 40 项：14 enabled、2 blocked、24 planned；运行任务按租约
  执行，0 外部写入。
- Ads 官方 MCP、DoH、CONNECT 代理和 OAuth 已恢复；真实只读报表 6/6 推进，
  最近调度运行 `d841734d-71a8-410c-b395-dc6ee319f2e1` 于 07:17:45Z 成功，
  `attempt=0`、外部写入 0；同轮官方目录实测 48 个工具。
- 订单流 `fresh`；覆盖到 `2026-12-30T02:15:16Z`，最新新建订单仍为 12-28。
- 运维当前 22 条流 `fresh`、0 `late`、2 条 `never`、0 `failed`；完整性
  findings 0。仅剩 1 个客服 scope `waiting_decision` P2 工单，Ads 和本轮
  商品接入问题均已验证关闭。

## 数据与发布

- Parquet 经 staging、严格校验、不可变目录、注册和原子 `latest.json` 切换；
  失败不得推进权威指针。保留仅删除已注册、过期、非当前且满足最小版本数的
  目录。
- 权威 Parquet：`current-20261230T015057663Z`，43 表、283,026 行、
  113,432,457 字节，`fresh`，Provider/账号隔离与禁止列回读通过。
- 维护按固定顺序取得两个 PostgreSQL advisory lock；锁竞争记录后跳过，解锁
  异常销毁连接。完整快照才对账删除；partial、身份不完整或空快照 fail-closed。
- 数据库连接正常，开放质量异常 0；本次复核订单 24,555、商品 1,729、SKU
  4,643，均有版本历史。
- 参考快照：类目 1,975、品牌 10,000、促销 465。当前 25 个商品叶子类目已有
  v2 属性和规则，共 347 个属性定义、225 个规则组。
- 经营投影已接入商品/SKU/视频表现、诊断、机会、Coupon 和发布前置检查；
  媒体 URL、创作者身份、诊断文案和 Coupon 码不入普通投影。
- 订单价格明细 3,830 个订单实体并持续回补；6 仓配送范围已采集，
  WAREHOUSE 选项 5、PRODUCT 选项 0；运费模板 1、可合并包裹 1。
- 供应链只读总览：1,724 SKU × 1 仓，在库 8,399、可售 8,216、占用 13、
  隔离 170；成本与利润仍为 `NULL`。

## SG 单店 Ads

- 授权账户：`7528350747533623314`，`Beauty with you-新加坡-自营`，
  `STATUS_ENABLE`、`Asia/Singapore`、`USD`；绑定商店
  `8647084055408379024`，`is_gmv_max_available=true`。旧 Ads 账户只留历史。
- Identity item-time 游标只恢复已处理 item 页；官方契约异常与
  `identity_unavailable` 分列证据。
- 受控工作流覆盖 Campaign、Creative Boost 和 Max Delivery 生命周期，以及
  预算/ROAS 调整。真实发送仍须精确计划、独立审批、计划哈希、现金门禁、单次
  发送和官方回读；当前真实写入 0。
- Creative Boost 按 `budget * planned_days` 计现金敞口；`051`–`053` 生命周期、
  控制草稿和事务回滚冒烟已通过，批准控制请求不自动发送。
- `monitor-cycle` 仅读绑定 Campaign 的官方报表并保存哈希；官方成本不等于
  现金消耗。Direct BC 返回 `40002 Invalid Business Center type.`，现金仍需
  账单导出或财务对账。

## 仓库域（多服务商 WMS）

- Boostware/妙手使用独立 DPAPI、账号、映射、对账与维护；原始响应进
  `wms_raw.object`，业务版本化保留 `_current_v1`，PII/面单/签名 URL 不入普通表。
- 妙手：3 仓、212 SKU、201 库存、105 流水、62 周转、17 供应商、1 采购、
  3 销售、54 订单统计、4 退货。
- 第三方仓 0；包裹/取消单/新版销量分析 unsupported、第三方库存/日统计 unknown。
  20 项写入只走精确计划/审批/单次发送/回读，真实写入 0；妙手 77 映射/2 权威
  已批准；对账不误报 stale，余 41 数量/11 仓差异未自动调平。
- Provider 独立维护/工单；稳定库存、退役过滤、独占/共享锁；详情按最旧变更
  每批 96 + 最多追补 1 批（≤96），已验收 backlog 0、P2 resolved；`wms:capabilities` 只读。

## 平台边界

- 数据中台只读采集、质量、新鲜度和异常信号；业务中台只路由信号、卡片和审批。
- 工具工厂负责精确计划、单次发送、执行台账、官方回读和结果投递；外部写仍
  只走人工审批、单次发送和回读。
- 智能编排、Agent、协作和可观测层外部写入均为 0；到期审批只取消，不自动
  批准、派单或重试。
- 统一运行时采用原子 claim、租约、心跳、有限退避、依赖/重叠门禁和人工重排
  审计。`outcome_unknown` 禁自动重试。

## 双入口店铺工作流平台

- DEC-0021：Excel/飞书统一 canonical request、幂等键和旧规则字节锁。
- 日报、解析、图片、草稿和正常 TAP 生成直接排队；最终提交/激活、停用、删除、
  范围外变更、异常补跑和 `outcome_unknown` 交付任意 active member 一人审批。
- 请求、审批、单次发送、outbox 回读确认和凭证版本迁移已落地；Token 仅在
  DPAPI/KMS，数据库只存版本与租约。固定命令为
  `npm run workflow-platform -- status|create|submit|approve`，真实外部写入 0。

## 当前缺口

- `tiktok_ads` 官方端点、OAuth、真实只读采集和调度恢复均已验证；计划任务使用
  稳定 Node 入口与动态 pwsh 解析，不依赖失效 runtime 或交互 PATH。
- 客服会话与消息仍缺 `TIKTOK_API_105005` scope，必须补权限并重新授权，不能
  绕过或伪造新鲜度。
- 未开放任意工具透传、`tool_execute`、无审批自动停投，以及尚未按实时 schema
  核验的额外 Campaign 配置字段。真实广告发送前仍须重读实时 schema；本地实现
  不构成发送授权。
- 真实成本、人工、仓储、到账和完整客服系统仍不属于当前闭环。
- 商品全局类目规则接口实测返回 `36009004`；不影响普通叶子类目属性与规则。

## 上下文恢复

- 聊天检查点绑定实际 `SessionCwd`；新会话先读 hook 检查点和项目入口文档，
  再用 Git、任务与证据核对。`context/recovery/current.json` 仅辅助仓库恢复，
  限制 12 KiB，并校验 schema、隐私、时间、稳定哈希和 Git 关系。

## 最近验证

- 订单业务覆盖：官方复核 15/15 同本地一致；12-29 全天、12-30 至 10:15
  SGT 无新增订单。
- 上下文检查点 20 项通过：隐私、严格日期、篡改、超限、重命名、Git、审计和打包。
- `verify:release` 665 项：664 通过、1 跳过、0 失败；语法 379；上下文 0 错误、
  2 项预算接近提醒；上架/TAP 9 个原子工具均 proposed。
- 双入口平台专项 34/34 通过；3 个迁移在真实 PostgreSQL 写入 8 张表、11 个触发器，
  事务内审批→队列→执行→outbox 及凭证版本 1→2 演练通过后已回滚，无测试残留。
- 自托管门禁 7/7：控制面/调度 PG 集成、三 smoke、Parquet 与备份健康；临时库 0。
- 备份：PG 2.13GB 与对象 724MB 均 healthy；清理 10 份旧备份回收 505.9MB；
  对象 60,538 全哈希通过；最近恢复演练为 749MB/570 秒/67 迁移。
- 容量/长稳：extreme 2,000 任务/48 Worker，441 次/秒、p99 143ms；10 分钟 soak
  188,800 次领取 0 重复；WMS 100 万行合成分页。
