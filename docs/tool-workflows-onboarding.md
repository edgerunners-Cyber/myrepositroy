# 店铺工作流接入工具工厂

更新时间：2026-12-31

## 已收到的迁移包

两个 ZIP 已隔离解压到：

```text
D:\codex\projects\tiktok-shop-workflow-imports
```

原始 ZIP SHA-256：

- 上架包：`ef79e1d28e95629e7e10f172282c37fcbd3023f39d815acd2ab1934e41150a29`
- TAP 包：`ceb62c720c9e949930ddd348527c6bdb673a05a11ea007fe64fa133c0e6a634c`

包内明文 TikTok、DeepSeek、TAP 凭据已转入本机 DPAPI 隐藏凭据库，并从隔离解压
副本中清除。Downloads 中原始 ZIP 保留不动，因此仍应按敏感文件管理。

接入状态：

- 自动上架：代码来源已绑定，8 个原子动作全部 `bound_verified` 并完成显式
  review，注册状态为 `ready`。图片上传证据类型为 `official_write_response`。
- TAP 链接导出：独立凭据 Provider、固定发送器、加密响应和队列 Worker 已接入；
  1 个原子 `bound_verified`、注册状态 `ready`，证据类型为 `official_write_response`。
- 可执行原子：`0`。
- 外部写入：`0`。
- 26 店是最大许可范围，不是必须接入清单。当前工具实际需要 15 店，授权与运行
  档案均为 15/15；其余 11 店为未使用的可选店铺。

## 自动上架

### 正确入口

上架输入是上传的 Excel/CSV 表格，不是飞书人工录入：

```text
上传输入表
-> 文件哈希、表头、图片和行版本校验
-> 合并商品/SKU 行
-> 业务规则和精确计划
-> 一次批准
-> 工具工厂逐动作执行
-> 官方回读
```

旧包中的 `feishu-bitable-自动同步.py` 只复用纯表格解析、图片抽取和商品合并逻辑。
禁止调用其中的飞书写入和“先清空整表”函数。

当前外部桥接支持 `.xlsx/.xlsm`。`Shop Code` 有两种来源：

- 多店表：每行必须有 `Shop Code`。
- 单店表：通过 `--shop-code=<code>` 给整张表指定店铺代码。

两者同时存在时必须一致。店铺代码必须属于 DEC-0020 的 26 店范围；源码中没有
运行档案的店铺会进入 blocked，不猜测 Shop Cipher、币种或仓库。

飞书若用于状态看板，只能是可选的单向展示投影：

- 不作为计划来源或审批事实源。
- 不清空整表。
- 按外部记录键做幂等 upsert。
- 工具工厂适配器不调用飞书。

### 工厂原子

| 动作 | 官方接口 | 当前状态 |
|---|---|---|
| `tiktok.product.image.upload` | `POST /product/202309/images/upload` | ready、bound_verified；multipart 哈希校验、单次发送、官方 URI 响应证明和加密保存 |
| `tiktok.product.create` | `POST /product/202309/products` | ready、bound_verified；强制 `AS_DRAFT`，官方回读 |
| `tiktok.product.partial_edit` | `POST /product/202509/products/{product_id}/partial_edit` | ready、bound_verified；草稿字段白名单和回读 |
| `tiktok.product.price.update` | `POST /product/202309/products/{product_id}/prices/update` | ready、bound_verified；金额/币种白名单和回读 |
| `tiktok.product.inventory.update` | `POST /product/202309/products/{product_id}/inventory/update` | ready、bound_verified；仓库/数量白名单和回读 |
| `tiktok.product.activate` | `POST /product/202309/products/activate` | ready、bound_verified；单商品计划和状态回读 |
| `tiktok.product.deactivate` | `POST /product/202309/products/deactivate` | ready、bound_verified；单商品计划和状态回读 |
| `tiktok.product.delete` | `DELETE /product/202309/products` | ready、bound_verified；单商品计划和官方不存在回读 |

`Check Product Listing` 保留在业务中台的精确计划预检，不作为工厂外部写工具。
DeepSeek 文案、图片分类、包装复核和生成图均属于业务内容生产，不能藏在工厂适配
器中；进入创建计划的是已确定字段和文件哈希。

旧包存在以下禁止沿用的行为：

- 通用 `api()` 对网络异常自动重试 3 次，包含 POST 和 DELETE。
- `--listing` 可与创建动作组合成一次脚本流程；工厂必须把创建、提交、激活拆开。
- DEC-0020 已批准旧包 26 店执行许可：SG 14、MY 8、PH 4。
- 旧脚本运行档案目前只配置 SG 1 店、MY 2 店；其余 23 店权限已开，但补齐
  Shop Cipher、币种和仓库档案前不得发送。
- 图片上传没有独立官方回读绑定；`outcome_unknown` 不得重新上传或重建商品。

### 26 店执行范围

机器可读范围在 `tool-factory/legacy-listing-store-scope.mjs`。每个精确计划必须
绑定 `store_code`、`shop_cipher`、币种、仓库档案、输入表行号和行哈希。

26 店都已标记 `execution_permission=approved`，但“有执行许可”不等于“运行就绪”。
26 店是最大许可范围。当前官方授权目录中需要执行上架/TAP 工具的 15 店实时
对账为：

- 15/15 已完成授权并拥有完整币种与仓库档案；
- Global Edit Lab、JOYRUQO、Polaris Jewelry 已按用户决定临时选择官方
  `Boostware SG` 候选，原候选集合、选择人、原因快照和选择时间均有追加式审计；
- 其余 11 店不标记为“未授权失败”，状态为 `outside_required_scope`，
  不影响当前工具。

`npm run shops:listing-readiness` 只读输出每一店的 `nextAction`、候选仓数量和
默认候选 ID，同时输出每个工具的授权完成度与运行就绪度，不自动选定或写入。
显式改仓必须使用 `shops:select-warehouse`，计划不会自动改仓。

本决定只扩大旧上架工作流。其他采集、广告、WMS、财务和日报不会自动扩成 26 店。

## TAP 链接导出

飞书协同表在 TAP 流程中承担输入 pid 和展示 tap 链接的界面职责，不是工具工厂的
执行器。建议字段映射：

```text
飞书 record_id -> 外部行身份
pid 列        -> product_id
sku 列        -> 辅助核对字段
批次配置      -> campaign_id、region、category_asset_cipher、佣金率
tap 列        -> 官方 product_promotion_link
状态列        -> queued / awaiting_approval / succeeded / blocked / outcome_unknown
```

生产链路：

```text
飞书只读输入连接器
-> 保存 record_id、行哈希和数据版本到 PostgreSQL
-> 预检查 Campaign 在线且商品属于该合作
-> 生成单个精确计划
-> 一人批准
-> 工具工厂调用一次 generate
-> 加密保存 product_promotion_link
-> 界面 outbox 按 record_id 幂等回填 tap 列
```

工厂动作：

```text
tiktok.affiliate_partner.campaign_product_link.generate
POST /affiliate_partner/202405/campaigns/{campaign_id}/products/{product_id}/promotion_link/generate
```

旧脚本不能直接执行，原因：

- `generate_one()` 会对一个商品遍历多个 cipher，可能形成多次外部写尝试。
- `ThreadPoolExecutor(max_workers=8)` 绕过按商品精确计划和一次批准。
- 旧 Token 注册表放在飞书多维表，由个人 `lark-cli --as user` 同步。
- `tap-回填飞书.py` 按整表位置寻找 pid，缺少 record_id 版本和幂等更新记录。
- 旧脚本没有成功后的官方只读回读；需要补官方回读契约。

图片上传没有 URI 级只读接口，已按 DEC-0029 使用严格校验的官方同步响应作为
终态证明；`TikTokListingWorkflowWorker1m` 只领取精确计划队列。

2026-12-31 复核补充：TAP 已使用独立应用凭据 Provider，不能借用 TikTok Shop
店铺 Token。Provider 从控制机 DPAPI 隐藏库读取密钥和 Token，在到期前 2 天或
401 时自动 refresh。官方目录没有按 campaign/product 查询已生成链接的只读接口，
因此通过完整校验的官方同步 generate 响应作为终态证据，不重复 generate。

TAP manifest 现为 `bound_verified`，证据类型为 `official_write_response`；
`TikTokTapLinkWorker1m` 每分钟领取 `tap.link.generate` 队列。响应原文进入
工具工厂加密载荷库，普通请求结果只保留链接 SHA-256 和加密载荷引用。工具仍为
`ready`，但仍不会自行创建需求或扫描输入。Worker 只领取注册状态为 `ready` 且
启用的工具，`proposed` 请求保持不执行。

正确做法是一次计划只包含一个 `campaign_id`、一个 `product_id`、一个
`category_asset_cipher` 和一个 `creator_commission_rate`。网络超时记
`outcome_unknown`，禁止换 cipher 或重发。

`product_promotion_link` 在控制面数据库、日志和审计中保持加密；回填飞书是明确
的界面输出，应限制该表的访问成员，且连接器不保存 TikTok Token。

批量入口：

```powershell
npm run tap:intake -- `
  --input=C:\path\to\pids.json `
  --rate=2000 `
  --actor=local-owner-27896 `
  --execute
```

省略 `--execute` 为只读预览。执行模式会重新运行固定规划桥、只保留已授权店铺、
为每商品创建幂等精确请求并提交到队列；`TikTokTapLinkWorker1m` 随后处理。

## Token 与飞书连接器

生产 Token 只存一台控制机的 DPAPI 或正式部署的 KMS：

- TikTok Shop 上架应用 Token 与 TAP 应用 Token 分开。
- 后续接入应用密钥时，用独立 provider、账号和权限范围隔离。
- 只允许一个控制进程刷新和写入 Token。
- 禁止飞书自动 pull/push Token，禁止个人电脑旧脚本刷新 Token。
- 飞书只保存业务行和输出链接，不保存 access/refresh token、app secret 或 API Key。

当前主机未安装 `lark-cli`。正式飞书同步应使用受控服务端 Open API 适配器，保存
最小权限应用凭据，不能依赖个人电脑的 `lark-cli login` 状态。

## 接入完成条件

每个原子工具达到以下条件后才能从 `proposed` 转为 `ready`：

1. 去除旧网络自动重试，外部写 `maximum_attempts = 1`。
2. 计划只含一个明确对象和一个外部写请求。
3. 完整字段白名单、币种、数量、佣金率和对象身份进入计划 SHA-256。
4. 已有一人批准流程；不要求独立审批人。
5. 有只读预检查和成功后的官方回读。
6. 超时、5xx、响应不明确统一映射为 `outcome_unknown`，禁止自动重发。
7. 图片、链接和其他受限输出进入加密载荷。
8. 使用当前 DPAPI 凭据，不读取旧 `tiktokshop-secrets.json`。
9. 适配器测试、失败映射、幂等和官方契约核验通过。

## 命令

规划命令只能处理用户明确提交的业务需求表。迁移包内自带的模板、样例和验证文件
不是业务需求输入；运行时直接拒绝 `tiktok-shop-workflow-imports` 下的文件。
系统没有自动扫描输入或按样例主动执行的入口。

```powershell
npm run tool-workflows -- catalog
npm run tool-workflows -- publish
npm run tool-workflows -- status
npm run tool-workflows -- verify
npm run tool-workflows -- review --tools=all

npm run tool-workflows -- promote `
  --tools=all --reviewed `
  --reviewer=local-owner-27896 `
  --reason="Reviewed official contracts, adapters, workers and tests"
```

只生成外部规划结果，不调用外部写接口：

```powershell
npm run tool-workflows -- plan-listing `
  --input=C:\path\to\products.xlsx `
  --shop-code=CNSGCBCPLLCV

npm run listing:intake -- `
  --mode=prepare `
  --input=C:\path\to\products.xlsx `
  --copy-manifest=C:\path\to\copy.json `
  --actor=local-owner-27896 `
  --execute

npm run listing:intake -- `
  --mode=resume `
  --batch-id=<uuid> `
  --actor=local-owner-27896 `
  --execute

npm run tool-workflows -- plan-tap `
  --input=C:\path\to\pids.json `
  --rate=2000
```

单店上架表可省略 `--shop-code`，但表内每行必须填写 `Shop Code`。混合店铺表不可
使用批次级 `--shop-code` 覆盖行内不同店铺。

上架规划器会用旧包原有规则读取合并单元格、映射表头、合并同名商品、解析
`SKU与价格`、补币种/仓库并提取浮动图片。TAP 规划器复用旧包 pid 解析、已知合作
和地区 cipher 快照，每商品只生成一个候选计划，不再并发或多 cipher 重试。

`listing:intake prepare` 要求单独提供文案清单
`workflow-listing-copy-manifest.v1`，包含每商品的 `category_id`、标题和描述；
系统不猜类目或伪造文案。执行模式把批次清单加密保存并排队图片上传。图片 Worker
全部成功后，`listing:intake resume` 解密官方 URI、运行固定 payload 桥、冻结
全局唯一 SKU 计划并排队草稿创建。任一图片未成功、文案缺失或 payload/SKU blocked
时不会继续创建商品。

上架 payload 默认值按 DEC-0030：

- 库存单元格缺失或为空时，每个未填写 SKU 默认 `5`；显式值保持。
- 所有由工具工厂流程上架的商品，每个 SKU 默认
  `pre_sale.type=PRE_ORDER` 和 `handling_duration_days=30`；移除旧包无效顶层字段。

官方公开 API 目录未提供“店铺级预售活动”或“每月续开预售”的独立接口。
`Create Product` 和 `Partial Edit Product` 只有 SKU 级 `pre_sale` 字段；官方错误码
同时明确在线预售信息不能随意修改、普通商品不能转预售、预售商品不能转普通商品。
因此月度续开暂不自动化，必须先在 SG 店铺实时验证专用入口或接口。

流程上架商品创建确认后自动登记 30 天预售续开台账：

```powershell
npm run presale:renewals

npm run presale:renewals:confirm -- `
  --renewal-id=<uuid> `
  --actor=local-owner-27896 `
  --reason="Renewed manually in TikTok Shop Seller Center"
```

第一条命令只读查看到期项。人工完成 Seller Center 续开后才运行第二条，登记
下一周期；第二条不调用 TikTok API。`TikTokListingPresaleRenewalDaily` 每日
09:00 检查到期项。

外部桥接位于 `tool-factory/bridges/`，只允许固定命令。运行环境不继承项目凭据，
代理被强制指向不可用本地端口，结果会校验输入哈希、大小、凭证字段和零执行权限。
便携 Python 3.12、`openpyxl`、`Pillow` 位于平台工具目录，不修改系统 PATH。

登记器只能创建 `proposed` 工具。升格必须走独立 `review` 和显式 `--reviewed`
的 `promote` 命令；登记器和 Worker 都不能自行升格。
