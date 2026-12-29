# 新增独立仓库系统接入流程

本流程用于 Boostware 之外的 WMS、第三方仓或 ERP 仓储模块。新系统使用独立
provider、source account、凭据目录、能力声明、映射、对账和库存权威，不能
复用或覆盖 Boostware 的账户与数据。

当前只完成流程与安全门禁。具体厂商资料、官方协议和凭据到位后，才实现并启用
对应只读适配器。

## 阶段

| 阶段 | 进入条件 | 系统行为 |
|---|---|---|
| `profile` | 建立非敏感草稿 | 不读取外部系统，不创建启用账户 |
| `protocol` | 已提供厂商资料；存在有效 provider manifest、已注册且禁用的 provider、已实现只读 adapter factory | 协议完成，但仍不采集 |
| `credentials` | 已登记禁用 source account，凭据引用为 `dpapi:wms/<provider>` | 凭据只允许后续由本机隐藏输入写入独立 DPAPI 目录 |
| `ready` | adapter、manifest、禁用账户、隔离凭据引用、至少一个 supported capability 和只读验证 SHA-256 全部通过 | 等待独立激活决定 |
| `active` | ready 阶段再次满足门禁，并以相同验证证据显式激活 | provider 与 source account 同时启用 |
| `paused` | 已分配 provider 的流程或活动来源显式暂停 | source account 禁用并写审计事件 |

## 命令

项目固定 workdir：

```powershell
Set-Location 'D:\codex\projects\tiktok-shop-data-platform'
```

创建草稿：

```powershell
npm run wms:provider:onboard -- init `
  --display-name="新仓库系统（待接入）" `
  --system-category=external_wms `
  --region=SG --timezone=Asia/Singapore --default-currency=SGD `
  --actor=codex:operator
```

查看流程：

```powershell
npm run wms:provider:onboard -- list
npm run wms:provider:onboard -- show --onboarding-id=<uuid>
```

取得厂商资料后再分配独立 provider code。`boostware` 被明确禁止用作新系统代码：

```powershell
npm run wms:provider:onboard -- assign `
  --onboarding-id=<uuid> --provider-code=<new_provider> `
  --display-name="厂商正式名称" --actor=codex:operator
```

后续协议实现方负责：

1. 保存非秘密 provider manifest 到 `config/wms/providers/`。
2. 在 `lib/wms/registry.mjs` 注册只读 adapter factory。
3. 运行 `npm run wms:providers:validate` 和 `npm run wms:providers:register`；
   provider 注册后仍必须保持禁用。
4. 用 `protocol` 命令绑定 manifest。
5. 登记禁用 source account，写入支持的只读能力。
6. 在独立隐藏目录写入厂商凭据并完成真实只读验证。
7. 保存脱敏验证证据并用 `verify` 进入 ready。
8. 单独确认后再用 `activate` 激活。

```powershell
npm run wms:provider:onboard -- protocol `
  --onboarding-id=<uuid> --actor=codex:operator

npm run wms:provider:onboard -- register-account `
  --onboarding-id=<uuid> --external-tenant-id=<official-id> `
  --account-display-name="SG 仓库账户" --actor=codex:operator

npm run wms:provider:onboard -- verify `
  --onboarding-id=<uuid> --evidence-sha256=<sha256> `
  --actor=codex:operator

npm run wms:provider:onboard -- activate `
  --onboarding-id=<uuid> --evidence-sha256=<sha256> `
  --actor=codex:operator
```

暂停：

```powershell
npm run wms:provider:onboard -- pause `
  --onboarding-id=<uuid> --actor=codex:operator `
  --reason-code=OWNER_REQUESTED_PAUSE
```

恢复时重新提供原验证证据，先回到 `ready`；之后仍需再次执行 `activate`：

```powershell
npm run wms:provider:onboard -- resume `
  --onboarding-id=<uuid> --evidence-sha256=<sha256> `
  --actor=codex:operator
```

## 安全边界

- onboarding、metadata、事件和验证证据不得包含 API Key、Secret、Token、密码、
  Cookie 或连接串。
- 新系统不得使用 `.secrets/wms/boostware`；独立目录为
  `.secrets/wms/<provider_code>`。
- onboarding 只有 `active` 阶段才同时启用 provider 和 source account。
- `ready` 不等于激活授权；激活必须重复提供同一份验证证据。
- 未实现 adapter 的系统必须保持禁用；不得用通用 HTTP 透传绕过协议审查。
- Webhook、增量策略、状态字典、隐私字段和库存语义必须由厂商协议决定，不能
  直接照搬 Boostware。
- 所有外部仓库和 TikTok 写入继续禁止。

## 厂商资料到位时需要提供

- 仓库系统名称和产品类型；
- 官方 API 文档或 OpenAPI；
- 认证方式、令牌生命周期和凭据创建方式；
- 仓库、商品、库存、入库、出库、包裹、退货分别支持哪些只读能力；
- 分页、增量、限流、时区和币种规则；
- 是否包含买家 PII、面单、签名 URL 或 webhook；
- 准备接入的账户与仓库范围。

凭据只在资料和适配器确定后，通过本机隐藏输入写入，不粘贴到聊天、文件或日志。
