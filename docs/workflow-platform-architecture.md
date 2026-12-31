# 双入口店铺工作流平台

更新时间：2026-12-30

面向多人的登录、工作台、上传批次和维护状态入口见
[`docs/workbench-portal.md`](workbench-portal.md)。该门户只消费现有标准请求和审批
服务，不改变上架、TAP 和执行规则。

## 目标

自动上架与 TAP 链接工具同时支持：

- 用户明确提交的 Excel 需求表。
- 飞书多维表中间层。

入口不同，但后续业务规则、标准请求、精确计划、审批、工厂执行和官方回读完全
相同。现有迁移包中的业务规则不重写。

## 数据流

```text
Excel 需求表 ── 外部规则规划器 ──┐
                                  ├─→ 标准任务请求
飞书多维表 ── 服务端 Open API ───┘
                                      ↓
                                精确执行包与 SHA-256
                                      ↓
                               任意活跃成员一人批准
                                      ↓
                                工具工厂单次执行
                                      ↓
                                官方只读回读
                                      ↓
                    结果 outbox → 飞书 / 文件 / 查询界面
```

## 规则不可变边界

旧迁移包继续负责原有业务决策和 payload 生成：

| 规则域 | 保持不变的规则 |
|---|---|
| 上架表格 | 合并单元格、表头别名、商品/SKU 行处理、库存对位 |
| 商品字段 | 标题、描述、类目、品牌、属性、币种、价格、SKU |
| 图片 | 附件抽取、预处理、包装复核、组合装图片、图片顺序 |
| TAP | pid 解析、已知合作、地区、佣金率、候选顺序和 blocked 语义 |
| 飞书 | 原业务列含义和 tap 回填目标 |

平台只改变执行外壳：

- 凭据集中保存和刷新。
- 一人批准绑定计划。
- 外部写最多一次。
- 官方回读。
- `outcome_unknown` 禁止自动重发。
- 请求、计划、审批、执行和结果审计。
- 飞书按 record 幂等回写，不清空整表。

## 统一请求

两种入口先转换为版本化标准请求：

```json
{
  "schema_version": "workflow-request.v1",
  "request_id": "uuid",
  "idempotency_key": "sha256",
  "workflow_code": "auto_listing",
  "source": {
    "kind": "excel",
    "source_ref": "content-sha256-or-feishu-record-id",
    "row_sha256": "sha256",
    "mapping_version": "listing-input-20261230.1"
  },
  "shop_code": "CNSGCBCPLLCV",
  "payload": {},
  "rule_version": "legacy-listing-20261217",
  "execution_authority": "none"
}
```

标准请求保存原始行哈希和映射版本。任何转换都不覆盖原始输入。

## 字段映射

飞书列名和 Excel 列名分别映射到标准字段：

```text
列别名表 + 字段类型 + 必填规则 + 版本号
                ↓
          canonical field
```

- 同一个标准字段只允许一种类型。
- 金额保持十进制字符串。
- 佣金率保持 0.01% 单位整数。
- 图片转换为 `sha256 + object_key + use_case + order`。
- 飞书附件临时 URL 不进入业务表。
- 未知、重复、类型冲突或带凭据含义的字段进入 blocked。
- 映射发布后不可变，修改映射必须升版本。

## Shop Code

Shop Code 始终是显式业务字段，上架与 TAP 都是多店队列：

- 飞书模式：每条上架/TAP 记录读取 `Shop Code` 列。
- Excel 上架模式：逐行 `Shop Code`，或用 `--shop-code` 指定单店批次；一批仍可
  包含多个不同店铺记录。TAP JSON 每行必须显式给出 `shop_code`。
- 两者冲突时阻断。
- 对照 DEC-0020 的 26 店执行范围和内部店铺档案。
- 缺运行档案时进入 `runtime_store_profile_pending`，不能猜测 cipher、币种或仓库。
- 一个批次可跨多店；一个标准请求和一个精确计划只能绑定一行店铺，不得串店。

## 飞书连接器

生产连接器使用飞书服务端 Open API，不使用个人 `lark-cli`：

- 应用凭据只存在控制面密钥库。
- 使用租户 Token 读取配置表。
- 分页读取后保存 `record_id`、字段和修改时间。
- `record_id + row_sha256 + workflow_version` 幂等。
- 只处理明确标注 `待执行` 的行。
- 写回只允许状态、审批人、计划哈希、商品 ID、tap、错误码和完成时间。
- 写请求不自动重试；结果未知进入 `FEISHU_WRITE_OUTCOME_UNKNOWN`，先读取确认。

## 凭证服务

成员电脑不接收 TikTok/TAP 长期凭证：

```text
成员电脑 → 系统业务 API → 控制面 Token 服务 → Provider
```

- app secret、refresh token 只进入 DPAPI/KMS。
- access token 集中缓存，按账号隔离。
- 数据库 lease 保证同账号只有一个刷新者。
- 刷新后版本号单调递增并原子发布。
- 401 由 Token 服务统一刷新一次，Worker 不各自刷新。
- 轮换先只读验证，再原子切换；旧版本短期保留用于回滚。
- 客户端只能获得短期 access token，不能读取 refresh token。
- 控制面每分钟扫描所有已注册的可过期凭证；长寿命 Token 最多提前 24 小时续期，
  短寿命 Token 按寿命约 25% 续期，避免临近到期才刷新。
- 多店授权按 `shop-token-<region>-<shop_id>` 保存；已有区域主 Token 不因新店
  授权被覆盖，巡检同时覆盖区域 Token 和店铺 Token。
- 刷新暂时失败但旧 Token 仍有效时保留可用性并标记 degraded；真正过期才阻断外部
  动作。TikTok Shop、TAP、Feishu 和其他会过期凭证都必须注册到同一巡检机制。

控制面数据库只保存 Provider 账号哈希、版本、加密库 secret 名、回滚引用和刷新
租约，不保存 Token 或 refresh token。普通轮换和回滚都发布新版本，版本只增
不回退；回滚窗口到期后清除引用并删除旧密文。

## 统一店铺授权目录

`workflow_platform.shop_authorization_profile` 是多店运行身份的唯一目录：

- 保存官方 Shop ID、Shop Code、店名、区域、Shop Cipher、Token 密文名称和
  授权范围；不保存 access token 或 refresh token 明文。
- Token 来源区分区域主 Token 与 `shop-token-<region>-<shop_id>` 店铺 Token。
- 原新加坡单店保留 `is_primary_shop=true`，继续服务单店经营采集；新店加入同
  一目录，不修改经营指标和财务口径。
- `runtime_profile_status` 区分 `identity_verified`、`profile_pending`、`ready`。
  只有原规则已明确币种和仓库的店铺进入 `ready`；缺少仓库时保存 TikTok 官方
  候选，不自动猜测。
- 官方仓库候选来自 TikTok Shop `/logistics/202309/warehouses`，只保留启用的
  `SALES_WAREHOUSE`，并记录候选 ID、名称、类型、默认标记和子类型。
- 上架规划通过 `--registry` 或 Capability Agent 读取实时 `ready` 档案；
  缺省仓库的店铺返回 `runtime_store_profile_pending`，不会串店或套用其他店仓。
- 实际 API 调用由 `resolveAuthorizedShopProfile` 把 Shop Code 解析为对应
  Shop Cipher 和 Token 来源；401 最多强制刷新一次。

运维命令：

```text
npm run shops:sync
npm run shops:status
npm run tool-workflows -- plan-listing --input=<xlsx> --registry
```

Windows 计划任务 `TikTokShopAuthorizationSyncDaily` 每日 03:45 执行
`shops:sync`；超过 24 小时未完成官方核验时，控制面健康 v9 和高优先级运维
审查会报警。候选仓 `profile_pending` 是用户选择的等待状态，不作为故障。

## 持久化与单次写回

- `workflow_platform.request/approval/request_event` 保存不可变请求绑定、一次审批
  和追加式状态审计。
- `workflow_platform.result_outbox/result_outbox_event` 按 `record_id` 保存写回任务，
  每项最多一次外部尝试；租约丢失或传输未知进入 `outcome_unknown`。未知项只允许
  读取目标确认，不能重新投递。
- 普通输出只存白名单状态字段。Tap、Approval Link 等瞬态输出在发送时由加密结果
  引用加载，不进入普通数据库列或日志。
- `workflow_platform.credential_state/credential_version_event` 保存版本、刷新租约、
  回滚窗口和追加式版本审计；实际访问/刷新 Token 仍在 DPAPI/KMS。

## 命令入口

固定命令只开放请求生命周期，不开放任意命令执行：

```text
npm run workflow-platform -- status
npm run workflow-platform -- create --request-file=<json> --actor-id=<uuid>
npm run workflow-platform -- submit --request-id=<uuid> --actor-id=<uuid>
npm run workflow-platform -- approve --request-id=<uuid> --approver-id=<uuid>
npm run workflow-platform -- sku-status
```

`status` 只返回请求身份、策略、状态和审计标识，不返回 payload/result。`create`
只能生成标准目录已登记的请求；`submit` 对无审批节点直接排队，对关键节点/异常进入
待审批；`approve` 由任意 active member 批准一次。命令不提供 `claim`、`execute`
或重试入口。

## 全局 SKU 身份

SKU 是库存与商品的一一对应键，整个系统永久唯一，不限店铺、商品、批次、供应商、
WMS 账号或历史时间：

- Unicode NFKC、去首尾空白、转大写后形成唯一 `sku_key`。
- TikTok 历史 SKU、WMS 商品外部 SKU、WMS SKU/商家编码/中心编码及渠道映射 SKU
  全部导入同一个账本。
- 新草稿在发送前先预留全部 `seller_sku`；官方回读确认后才绑定 Product ID。
- 原始编码、清洗后编码或截断后的编码碰撞都硬阻断，不静默改后缀或改名。
- 已预留、已绑定、已退役和历史出现过的键都不能再次使用。
- 历史冲突只标记 `observed_conflict`，不自动调平；当前基线有 268 个冲突键，
  必须人工裁决后才能用于库存映射或新上架。

## 固定执行器

执行请求必须绑定 `{toolName, toolPlan}` 精确计划，节点不能临时选择任意工具。
一个批次可含多个店铺的多个计划，但每个计划只含一个店铺和一个商品动作。
当前已绑定且可用注入式官方传输验证的节点：

- 草稿创建：固定 `POST /product/202309/products`，强制 `save_mode=AS_DRAFT`。
- 图片上传：固定 multipart，批准制品 SHA-256 和大小校验；官方 URI 同步响应
  作为终态，原文加密保存。
- 局部编辑：固定单商品 partial-edit 路径，强制 `AS_DRAFT` 和字段白名单。
- 链接优化：独立 `tiktok.product.listing_optimization.update`，固定
  `partial_edit` + `LISTING`，只允许标题、描述和搜索词。
- 价格、库存：固定单商品 body，SKU ID、币种、仓库与数量严格校验。
- 提交/激活、停用：固定单商品 `product_ids`，计划只能来自对应节点。
- 删除：固定单商品 `product_ids`，以官方商品不存在确认终态。
- TAP：固定单店、单 Campaign、单商品、单 Cipher、单佣金率；独立凭据 Provider，
  官方同步成功响应加密保存，5xx/超时不得重发。

发送器只接受控制面返回的已签名 query 和短期 Token header，不接收 App Secret，
不返回长期凭证。明确 401 最多刷新授权一次；5xx、429、超时发送未知均只发送一次。
成功必须由 `GET /product/202309/products/{product_id}` 确认草稿内容、价格、库存或
商品状态。上架固定节点由 `TikTokListingWorkflowWorker1m` 处理；TAP 由
`TikTokTapLinkWorker1m` 使用独立固定执行器处理，不借用店铺执行器。

## 状态

```text
draft
→ awaiting_approval
→ approved
→ queued
→ running
→ succeeded | blocked | outcome_unknown
```

任意活跃成员一人批准即可，允许本人批准。计划对象、参数或哈希变化后，旧批准失效。

审批只用于关键节点和异常处理。日报、分析、查询、诊断、内部报表和本地制品按下达
指令直接进入队列，不经过 `awaiting_approval`。这样只读任务和正常流程步骤不会增加
审批工作量。

正常指令范围内的流程步骤也自动执行。审批集中在关键节点和异常处理：

- 关键节点：最终提交上架/激活、删除、停用、范围外或大批量变更。
- 异常处理：`outcome_unknown`、映射或档案冲突、合作/Region/Cipher 不唯一、失败项
  补跑、关键价格或库存异常。
- 正常范围内的图片处理、草稿创建、字段填充和 TAP 链接生成不审批。
- 异常审批同样只需任意活跃成员一人批准，本人可以批准。

## 商品链接优化

在线商品上架后增加独立优化节点，不改变原草稿上架规则：

```text
在线商品
→ 官方标题/描述建议 + SEO 词 + 商品诊断
→ 外部相似爆款风格蓝图（结构/关键词，不保留原句）
→ 本品已确认事实 + 候选生成与合规预检
→ 冻结新旧文案与证据哈希
→ 任意活跃成员一人批准
→ Partial Edit（仅 title / description / search_terms）
→ 平台审核状态与官方回读
```

外部参考只允许操作者提供或合规导入的公开资料。系统不保存竞品原始长文本，仅保存
来源哈希、长度分布、关键词、段落/列表/卖点结构和未验证信号。复刻结构但不逐字
复制；品牌、原句、图片、虚构功效、认证和销量承诺不得继承。

只读诊断和候选生成直接执行；`listing.optimization.publish` 是 key node，需一人
批准。最终 body 强制 `save_mode=LISTING`，字段白名单只有 `title`、`description`、
`search_terms`，不得出现 SKU、库存、价格、图片、类目或仓库字段。SG 区域实测
`12052666`：不支持 `search_terms`，实际提交只允许 `title` 和 `description`。

平台返回 `AUDITING` 时，请求结果为提交成功且 `platform_review_pending=true`；
这不等于新文案已在线生效。审核通过后的页面值必须由官方商品详情回读确认。

`workflow_platform.optimization_review` 保存待审核绑定、预期文本哈希、检查次数和
租约。后台只读回读商品详情：新值完全一致才进入 `published`；未显示保持
`pending`；窗口到期进入 `expired`；平台拒绝事件可显式写 `rejected`。该任务绝不
重新发送 `partial_edit`。

### 官方市场爆款参照

全量优化使用 `/analytics/202511/products/bestselling` 获取 SG 同类一级类目的
7D 官方 GMV 热销榜。榜单只用于标题长度、结构和共享关键词蓝图；不得复制外部
商品名、品牌或图片。官方拒绝读取其他卖家的完整商品详情，因此描述只使用本品
事实、本品描述和官方建议，不把外部商品描述或未经证实卖点写入候选。

DeepSeek 候选必须通过事实词/数字校验、HTML 白名单、标题/描述规则和原有图片
标签保留检查。生成失败或无法确认时，只允许使用本品已有标题、描述、官方关键词
和榜单中已在本品事实出现的词做确定性重排。

平台受理后进入只读审核队列；即使响应没有显式 `AUDITING`，只要 HTTP/API 成功
且页面尚未显示新值，也按平台审核中跟踪，不能重复发送。

`OptimizationReviewWorker` 已接入每分钟控制面任务；无待审核记录时不访问平台。
商品审核状态 Webhook 37 由独立入口接收，先对原始字节做 HMAC-SHA256 验签，再按
`tts_notification_id` 幂等记账。`FAILED` 才标记审核拒绝；`APPROVED/PRE_APPROVED`
只提前触发官方回读，不直接认定页面新值已生效。默认仅监听
`127.0.0.1:3220/webhooks/tiktok/product-audit`，公网暴露需另配可信反向代理。

2026-12-30 已用当前 SG 授权对一个 `ACTIVATE` 商品真实只读验证：标题/描述建议、
SEO 词、批量诊断和单品候选诊断接口均返回 HTTP 200；本次建议和 SEO 返回空列表，
批量诊断未列问题，单品诊断返回 1 项 `DESCRIPTION` 诊断与建议。未执行任何商品写入。

批量模式只扩展读取与本地提案：官方证据按每片最多 20 个商品分片，默认并发 2；
本地提案批处理最多 2,000 项、并发 1–16，保持输入顺序、拒绝同店同商品重复，并将
单项失败隔离为结果项，不中断其他商品。批量层不调用 `partial_edit`，外部写入恒为 0。

## 验收

- Excel 与飞书同一业务行生成相同标准字段和计划哈希。
- 原迁移包业务规则回归测试保持一致。
- 凭据字段无法进入请求、计划、结果或飞书写回。
- 任意一人批准一次后执行。
- 单次发送，官方回读，超时进入 `outcome_unknown`。
- 飞书分页、record 快照哈希、幂等更新和结果未知不重发。
- 并发 Token 刷新只有一个赢家，其他消费者读取同一新版本。
- 样例验证输入不得进入生产请求。
