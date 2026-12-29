# 当前状态

更新时间：2026-12-29T04:05:00Z

## 阶段与门禁

- 只推进 SG 单店验证；采集只读，广告控制只经受控 CLI 官方工具。
- 官方字段、时区、币种和日期为准；原始响应不可变，派生层另建。
- 未获明确确认，不创建、上传、启用、修改预算、暂停或停止广告。
- 真实采购成本、人工、仓储、到账、现金净消耗和利润保持 `NULL`。
- S6/S7 未批准；绑定通过不等于开投批准。日预算、天数和累计现金门禁
  按计划显式审批，`USD 50` 仅历史测试。

## 运行态

- 双 Worker 每分钟运行：`TikTokControlPlaneWorker1m` 跑快速控制面，
  `TikTokSchedulingRuntime1m` 跑租约调度；最近控制面运行成功。
- 控制面、调度、自动发布和审批 API 四个计划任务通过
  `scripts/run-hidden.vbs` 隐藏运行；验收无 `WindowsTerminal` 弹窗，
  Worker `LastResult=0`，审批 API 仍正常监听。
- `TikTokSystemAutoPublish15m` 仅在全量验证、无重叠、无 `outcome_unknown`、
  外部写入 0 且推送完成后恢复 `Ready`。旧 `TikTokWmsMaintain15m` 保持
  `Disabled`，WMS 只有统一运行时一个所有者。
- 本地审批 API 由 `TikTokControlPlaneOperatorApi` 启动，仅监听
  `127.0.0.1:3210`；2026-12-29 已恢复为 `Running`，根页返回 200、`no-store`
  且带 CSP。审批页不是外部写授权。
- 来源目录 `2026-12-29.3`：50 个能力、32 个启用只读能力、2 个权限阻塞。
  调度目录 36 项：13 个 enabled、2 个 blocked、21 个 planned；13 个启用
  任务按租约运行，商品情报、类目策略与运营采集均由调度运行时真实成功，
  0 外部写入。客服 2 项目录阻塞，其余 planned 为派生或未开放能力。
- Ads 客户端提供官方 MCP URL、DoH 地址解析和项目内 CONNECT 代理，绕过污染
  DNS 且不修改 Codex config；OAuth 已重新授权。真实只读报表 6/6 推进，调度
  Worker 运行 `19cb6f3b-a76c-44bb-a5d7-0f93a36d0fba` 成功，尝试数归零。
- 运维当前 22 条流 `fresh`、0 `late`、2 条 `never`、0 `failed`；完整性
  findings 0。仅剩 1 个客服 scope `waiting_decision` P2 工单，Ads 和本轮
  商品接入问题均已验证关闭。

## 数据与发布

- Parquet 经 staging、严格校验、不可变目录、注册和原子 `latest.json` 切换；
  失败不得推进权威指针。保留仅删除已注册、过期、非当前且满足最小版本数的
  目录。
- 权威 Parquet 已扩展至商品经营指标、商品诊断和商品运营辅助快照；本轮发布
  `current-20261229T055455493Z`：15 表、190,780 行、75,037,447 字节，
  `fresh`。A1 Parquet 明确排除财务域。
- 维护按固定顺序取得两个 PostgreSQL advisory lock；锁竞争记录后跳过，解锁
  异常销毁连接。完整快照才对账删除；partial、身份不完整或空快照 fail-closed。
- 数据库连接正常，开放质量异常 0；本次复核订单 24,555、商品 1,726、SKU
  4,632，均有版本历史。
- 参考快照：类目 1,975、品牌 10,000、促销 465。当前 25 个商品叶子类目已有
  v2 属性和规则，共 347 个属性定义、225 个规则组。
- 经营投影已接入商品/SKU/视频表现、诊断、机会、Coupon 和发布前置检查；
  媒体 URL、创作者身份、诊断文案和 Coupon 码不入普通投影。
- 订单价格明细覆盖最近 80 单并按缺失队列回填至 420 单；6 仓配送范围已采集，
  WAREHOUSE 选项 5、PRODUCT 选项 0；运费模板与可合并包裹当前均为 0。
- 供应链只读总览：1,724 SKU × 1 仓，在库 8,399、可售 8,216、占用 13、
  隔离 170；成本与利润仍为 `NULL`。

## SG 单店 Ads

- 授权账户：`7528350747533623314`，`Beauty with you-新加坡-自营`，
  `STATUS_ENABLE`、`Asia/Singapore`、`USD`；绑定商店
  `8647084055408379024`，`is_gmv_max_available=true`。旧 Ads 账户只留历史。
- Identity item-time 游标只恢复已处理至少一个 item 页的 checkpoint；空页且
  `has_more=true` 的契约异常与 `identity_unavailable` 分别保留证据。
- 受控工作流覆盖 Campaign、Creative Boost 和 Max Delivery 生命周期，以及
  预算/ROAS 调整。真实发送仍须精确计划、独立审批、计划哈希、现金门禁、单次
  发送和官方回读；当前真实写入 0。
- Creative Boost 按 `budget * planned_days` 计现金敞口；`051`–`053` 生命周期、
  控制草稿和事务回滚冒烟已通过，批准控制请求不自动发送。
- `monitor-cycle` 仅读绑定 Campaign 的官方报表并保存哈希；官方成本不等于
  现金消耗。Direct BC 返回 `40002 Invalid Business Center type.`，现金仍需
  账单导出或财务对账。

## 仓库域（多服务商 WMS）

- Boostware 是唯一启用 WMS，凭据仅在 provider 级隐藏 DPAPI；只读同步、Webhook、
  映射、对账、运维投影和新鲜度已接入。
- 原始响应进 `wms_raw.object`，业务层版本化并保留 `_current_v1`；TikTok 与 WMS
  库存分开，缺失写 `NULL`，PII、地址、面单和签名 URL 不入普通表或日志。
- 妙手 ERP 已作为独立 provider `miaoshou_erp` 激活，使用独立账户、MCP 密钥
  vault 和加密对象目录；已落 3 仓、205 SKU、201 条库存，小时调度成功。
- 妙手包裹官方深分页有缺陷，`shipment_package` 保持 unsupported；采购、出入库、
  统计和售后尚未开放，所有写工具禁止。
- 仓库写入、面单下载、批量批准禁用；库存权威仅覆盖 Boostware 销售仓。WMS 验收
  通过，无开放来源问题或 WMS 工单。

## 平台边界

- 数据中台只读采集、质量、新鲜度和异常信号；业务中台只路由信号、卡片和审批。
- 工具工厂负责精确计划、单次发送、执行台账、官方回读和结果投递；外部写仍
  只走人工审批、单次发送和回读。
- 智能编排、Agent、协作和可观测层外部写入均为 0；到期审批只取消，不自动
  批准、派单或重试。
- 统一运行时采用原子 claim、租约、心跳、有限退避、依赖/重叠门禁和人工重排
  审计。`outcome_unknown` 禁自动重试。

## 当前缺口

- `tiktok_ads` 官方端点、OAuth、真实只读采集和调度恢复均已验证；绝对
  Codex 运行时路径已缓存，计划任务不再依赖交互会话 PATH。
- 客服会话与消息仍缺 `TIKTOK_API_105005` scope，必须补权限并重新授权，不能
  绕过或伪造新鲜度。
- 未开放任意工具透传、`tool_execute`、无审批自动停投，以及尚未按实时 schema
  核验的额外 Campaign 配置字段。真实广告发送前仍须完成 OAuth 并重读
  schema；本地实现不构成发送授权。
- 真实成本、人工、仓储、到账和完整客服系统仍不属于当前闭环。
- 商品全局类目规则接口实测返回 `36009004`，当前 SG 授权不可用；不影响普通
  叶子类目属性与规则。卖家运费模板和可合并包裹当前业务结果为 0，不伪造记录。

## 上下文恢复

- 聊天检查点绑定实际 `SessionCwd`；新会话先读 hook 检查点和项目入口文档，
  再用 Git、任务与证据核对。`context/recovery/current.json` 仅辅助仓库恢复，
  限制 12 KiB，并校验 schema、隐私、时间、稳定哈希和 Git 关系。

## 最近验证

- 上下文检查点 20 项通过：隐私、严格日期、篡改、超限、重命名、Git、审计和打包。
- Ads 58 项通过；迁移 `051`–`053` 和 PostgreSQL 冒烟通过：11 计划、9 审批、
  9 模拟执行、2 控制请求/复核，外部副作用无、回滚残留 0。
- 2026-12-29 最终回归：463 项中 462 通过、1 个 PostgreSQL 集成项跳过、
  0 失败；Parquet 15 表、190,780 行，运维 22 fresh、2 客服 never、0 failed。
