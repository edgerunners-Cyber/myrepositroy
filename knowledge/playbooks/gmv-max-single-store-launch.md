---
id: KB-PLAY-001
title: SG 单店 Product GMV Max 受控投放
type: playbook
version: 1.0
created_at: 2026-12-28
verified_at: 2026-12-28
review_by: 2027-01-27
scope: single-store controlled validation
status: active
---

# 目标

用 SG 单店现有平台数据，跑通一个受控、可监控、可停止、可复盘的最小广告闭环。先验证，再复制。任何金额都来自本次计划，不使用全局默认预算。

## 不可越过的边界

- 创建、上传、启用、调参、停投或加热前，必须有精确计划和明确审批。
- `USD 50` 只是历史案例。新计划单独设置日预算和累计现金门禁。
- 默认关闭自动扩预算与促销日加价。
- 普通停投用 `DISABLE`，不用 `DELETE`。
- 报表 `cost` 不等于已核验现金。
- 缺少真实成本时，保本线和净利润保持空值，不编造。
- 真实写入前重读实时官方工具 schema。

# 阶段 0：先查知识库与实时能力

1. 读 [index.md](../index.md)，检索 Campaign、预算、报表、错误和 Creative Boost。
2. 对本次要用的官方工具调用 `tool_get`，核对必填字段、枚举、金额单位、错误和幂等说明。
3. 只读核验：
   - Advertiser 元数据、币种、时区、状态。
   - Shop、Store、Authorized BC 与 Advertiser 精确绑定。
   - GMV Max 可用性、支付前置和权限。
   - 现有 VSA、PSA、GMV Max 占用。
   - 视频授权和可交付状态。
   - Campaign 与 Creative Boost/Max Delivery Session 冲突。
4. 实时官方响应与知识条目不一致时，先用官方证据纠偏，再更新知识库。

官方实时信息优先于本文。本文负责顺序和门禁，不替代 schema。

# 阶段 1：冻结 S5 候选输入

每个候选至少保存：

- Shop、Store、Product ID、Seller SKU。
- 最近可核验销售、退款、价格和贡献数据。
- 可计算时：保本 ROAS、目标 ROAS 的依据。
- 成本缺失字段清单。
- 库存、可购买、广告资格、授权视频的已知状态。
- 选择或排除原因。

若保本线依赖缺失的真实成本，保留 `NULL`。可以准备技术验证，但真实开投审批必须明确知道该缺口并接受风险，或补齐后再投。

建议本阶段只选 3 至 5 个候选。最终投放数量由计划和预算决定，不自动沿用历史数量。

# 阶段 2：建立本次计划

## 2.1 绑定

以下字段必须来自同一官方店铺记录：

```text
advertiser_id
store_id
store_authorized_bc_id
```

同时核对账户币种和账户时区。新加坡店不等于广告账户必然以 SGD 扣费；当前 SG Advertiser 已核验币种为 USD。实际写入以实时 Advertiser 元数据为准。

## 2.2 金额

本次计划显式填写：

```text
daily_budget_minor          # 账户币种最小单位
planned_days
cash_cap_minor             # 本次内部累计现金门禁
```

创建前不变量：

```text
daily_budget_minor × planned_days <= cash_cap_minor
```

后续官方目标是 `roas_bid`。填写顺序：

1. 可计算时，先看 SKU 保本 ROAS。
2. 再结合本次经营目标和风险确定目标 ROI。
3. 官方推荐 ROI 仅作参考。
4. 若目标值不是整数或超过 schema 精度，按官方 schema 舍入规则重新确认，不静默改动。

官方预算建议可参考：

```text
2 × 历史 non-LIVE GMV ÷ ROI target
```

它不是默认值，也不能覆盖本次预算。

## 2.3 自动扩预算与创建字段

- 显式关闭 `auto_budget`。
- 显式关闭 `promotion_days`。
- `request_id` 使用有符号 64 位十进制整数字符串。
- 官方创建幂等缓存只有 10 秒，不能作为长期重试保护。
- `store_id`/BC 不得从不同记录拼接。
- `request_id`、`campaign_name` 与本地计划应一一对应。

## 2.4 身份与视频

官方实时 schema 对 Product GMV Max `AUTO_SELECTION` 下 `identity_list` 是否必填存在描述冲突。真实创建前：

1. 重读 `campaign_gmv_max_create` 与相关身份工具 schema。
2. 读取官方只读推荐和资格。
3. 记录最终使用的视频选择、身份参数和返回依据。
4. 不凭旧帖子、帮助页摘要或本地推测选边。

# 阶段 3：准入门禁

逐项确认：

- [ ] Shop、Store、Authorized BC、Advertiser、币种、时区一致。
- [ ] 店铺已连 BC，广告账户取得对应 GMV Max 授权。
- [ ] 操作人具备所需角色。
- [ ] 支付方式已就绪。
- [ ] 商品未被 VSA、PSA 或其他 GMV Max 冲突占用。
- [ ] 商品可购买、库存和履约风险可接受。
- [ ] 获授权视频满足本次 Campaign 需求；Creative Boost 另核对 Session 条件。
- [ ] Ads Manager 政策、SG 合规、限售和素材授权已检查。
- [ ] 已保存开投前基线：non-LIVE GMV、订单、退款、素材与参数。
- [ ] 明确本次日预算、预计天数、内部现金上限和止损条件。
- [ ] 已关闭自动扩预算与促销日加价。
- [ ] 自动预算关闭若因实时规则受限，计划未绕过该限制。

任一项未通过：列出整改项，暂缓开投。

# 阶段 4：审批与发送

1. 冻结计划内容并保存 SHA-256。
2. 用户确认精确计划，不仅确认金额总数。
3. 审批显式填写 `approved_cap_minor`，且必须覆盖本次计划。
4. 审批绑定计划哈希、允许动作和过期边界。
5. 发送器只处理审批覆盖的白名单工具。
6. 每个计划最多发送一次对应写请求。
7. 超时、断线或未知响应只做官方回读，不重新创建。

注意：官方创建工具没有通用“先暂停创建”的开关。Campaign 按开始时间进入投放，因此不能把“创建草稿”当作未批准也可执行的动作。

# 阶段 5：创建后官方回读

回读并绑定：

- Campaign ID。
- Campaign 名称。
- 日预算。
- `roas_bid`。
- 开始时间、排期与状态。
- 竞价/优化类型。
- 自动扩预算和促销设置。
- 店铺与账户关系。

只有官方回读值匹配计划，才能进入监控。状态未知时保持待核验，不假设成功。

# 阶段 6：前三个完整日

原则：

- 官方最佳实践建议目标 ROI 至少保持三个完整日。
- 完整日按广告账户时区。
- 前三个完整日不主动调预算、不换目标 ROI、不换素材。
- 只处理明确异常：预算触线风险、余额/支付、拒审、授权失效、交付异常。
- 异常停投仍需精确 `DISABLE` 草稿和独立审批；监控不自动停投。

监控每轮至少检查：

- `cost`
- `orders`
- `cost_per_order`
- `gross_revenue`
- `roi`
- `net_cost`
- 商品、素材和视频级可用指标
- Campaign/Session 状态与异常

同时分开保存：

- 官方报表成本。
- 可见的余额或支付异常。
- 已核验现金。
- 订单和退款。

# 阶段 7：第 4 日起的调参

用核验数据决定。不要凭单小时波动。

## 7.1 诊断顺序

```text
展现 → CTR → CPC → CVR → 客单/AOV → 退款 → SKU 贡献
```

逐层判断：

- 展现少：预算、目标 ROI、资格或交付限制。
- CTR 弱：商品、卖点、首帧、视频和受众。
- CPC 高：素材和竞价竞争力。
- 点击高但订单弱：商品页、价格、信任、履约。
- 订单有但 AOV/退款弱：组合价、优惠、售后风险。
- 收入达标但现金或 SKU 贡献不达标：成本、账单或归因差额。

## 7.2 调什么

- 目标 ROI 达成且预算受限：可评估小幅提高日预算。
- 花费受目标限制：可评估调整目标 ROI，但一次只改一个变量。
- 素材或受众问题：先换素材或候选，不用加预算掩盖。
- 现金接近内部阈值：不扩预算，准备停止。

每次调整都新建控制请求和审批，发送后官方回读。前台“修改成功”不等于已生效。

# 阶段 8：Creative Boost 加热

只有用户明确要单独给创意加预算才创建 Session。

创建前检查：

- Campaign 活跃。
- 视频不是 `AUTHORIZATION_NEEDED`、`EXCLUDED`、`REJECTED` 或 `UNAVAILABLE`。
- 同商品没有 Max Delivery Session。
- 同视频不与现有 Creative Boost 重叠。
- Session 日预算达到官方最低 `USD 10`。
- Session 预算独立，不进入 Campaign ROI 保护计算。
- 新预算纳入本次内部现金门禁。

操作：

1. 创建 `CREATIVE_NO_BID` Session。
2. 官方回读 Session ID、视频、预算和状态。
3. 调预算走 Session update 和独立审批。
4. 停止加热走 `campaign_gmv_max_session_delete` 和独立审批。
5. 删除 Session 不等于停止 Campaign，继续监控 Campaign 是否仍在投放。

# 阶段 9：停止投放

触发条件应在开投前明确，例如：

- 已核验累计现金达到本次 `cash_cap_minor`。
- 官方目标与实际表现触发本次计划止损线。
- 余额、支付、拒审或授权异常。
- 发现商品、库存、合规或数据口径重大错误。

`monitor-cycle` 发现阈值时只生成待审批 `DISABLE` 草稿，不自动停投。紧急情况下也按以下链执行：

1. 准备精确 `DISABLE` 请求。
2. 独立审批。
3. 单次发送。
4. 官方回读状态。
5. 保存时间、操作人、理由和响应证据。

不得用永久 `DELETE` 代替普通停投。

# 阶段 10：复盘与回写

复盘至少输出：

- 每日官方报表与数据覆盖。
- 订单日、退款和 SKU 贡献差异。
- 已核验现金对账及缺口。
- Campaign 与 Creative Boost 变更台账。
- 官方回读证据和响应哈希。
- 风险、未解释差异和下一步。

固定区分三套账：

1. 广告互动日。
2. 店铺下单日。
3. SKU 利润/贡献日。

差异要有原因和证据，不强行抹平。

把新确认的规则、错误、字段和账户特例回写：

- 官方通则 → `knowledge/official/`。
- 本地实现与验证 → `knowledge/local/`。
- 操作顺序 → 本 Playbook。
- 批准后的项目范围变化 → `context/decisions/`。

回写必须带来源、证据、验证时间和复核日期。

# 当前未开放能力

以下能力即使官方工具存在，当前本地未开放：

- Campaign `ENABLE`。
- Campaign `DELETE`。
- Max Delivery。
- Campaign 名称、排期、商品、视频等额外字段更新。
- 任意工具透传。
- 无审批自动停投。

需要这些能力时，先补计划模型、审批、现金门禁、官方回读、烟测和决策，再开放。

