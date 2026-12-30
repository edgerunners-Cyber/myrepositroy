# 店铺工作流接入工具工厂

更新时间：2026-12-30

## 当前结论

自动上架和 TAP 链接导出都是业务流程，不能把整段旧脚本注册成一个工厂工具。
工厂只接收拆分后的单请求、可审批、可回读、最多发送一次的外部动作。

当前仓库已建立工作流接入目录和 `proposed` 登记机制，共登记 2 条工作流、4 个
原子动作：

- 自动上架：上传商品图片、创建商品、激活商品。
- TAP 链接导出：生成 Affiliate Partner Campaign Product Link。

当前执行状态保持：

- `handler_status = not_bound`。
- `factory_registration = proposed`。
- `executable_atoms = 0`。
- 外部写入 `0`。

其他会话中的旧工作流源码不在当前工作区、现有项目和本机可访问的历史产物中。
因此目前登记的是官方契约和接入位置，没有把未知源码冒充成已验证适配器。

## 分类结果

### 自动上架

| 顺序 | 工厂动作 | 官方方法 | 状态 |
|---:|---|---|---|
| 1 | `tiktok.product.image.upload` | `POST /product/202309/images/upload` | proposed，待绑定旧适配器 |
| 2 | `tiktok.product.create` | `POST /product/202309/products` | proposed，待绑定旧适配器 |
| 3 | `tiktok.product.activate` | `POST /product/202309/products/activate` | proposed，待绑定旧适配器 |

`Check Product Listing` 保留为业务中台精确计划预检，不注册为工厂执行工具。
上架顺序、候选选择、字段生成、失败后的下一步判断仍由业务中台负责。

所有工厂动作必须审批、`maximum_attempts = 1`。创建商品和激活商品没有稳定对象
ID 时，超时或 5xx 只能进入 `outcome_unknown`，不得自动重发。

上传接口返回的图片 `uri` 属于受限结果，只保存在加密载荷中，不进入普通日志或
审计 metadata。

### TAP 链接导出

工厂候选：

```text
tiktok.affiliate_partner.campaign_product_link.generate
POST /affiliate_partner/202405/campaigns/{campaign_id}/products/{product_id}/promotion_link/generate
```

该接口要求 Campaign 在线且商品已关联，提交参数包含
`creator_commission_rate`。返回的 `product_promotion_link` 属于受限输出，必须
保存在加密载荷中，不能进入普通台账、上下文或日志。

本地生成 CSV、XLSX 或报表属于本地制品工具，不是外部写工具。旧工作流若先调用
官方接口再本地导出文件，接入时必须拆成：

```text
业务中台生成精确计划
-> 工具工厂单次生成官方链接
-> 本地制品工具写入导出文件
```

## 旧工作流接入步骤

1. 把旧工作流目录复制到 `D:\codex` 下的独立项目或本项目的候选目录，保留原路径
   直到验证完成。
2. 提供旧代码路径和现行官方接口证据。当前会话不能直接读取其他聊天窗口的完整
   文件状态。
3. 把旧工作流中的 HTTP 客户端拆成只读客户端和写入客户端。写入客户端禁止自动
   重试。
4. 每个单对象、单请求动作实现为固定适配器，不接受任意 URL、Shell、SQL 或未
   声明字段。
5. 为每个动作补齐计划字段白名单、预检查、请求幂等键、成功回执判定、官方回读、
   `outcome_unknown` 恢复和证据保存。
6. 将 manifest 的 `source_binding_status` 改为 `bound_unverified`，写明
   `source_project_ref` 和适配器路径；只有测试和人工复核通过后才能改为
   `bound_verified`。
7. 重新发布新 manifest 版本。注册器仍只创建 `proposed` 工具，不会自动启用。
8. 经过字段白名单、适配器单测、失败映射、回读和加密输出检查后，才由人工把
   `tool_registry.registration_status` 转为 `ready`。

## 命令

查看接入目录，不读取数据库：

```powershell
npm run tool-workflows -- catalog
```

登记为 proposed：

```powershell
npm run tool-workflows -- publish
```

查看源码绑定和执行状态：

```powershell
npm run tool-workflows -- status
```

验证迁移、不可变保护和无误启用：

```powershell
npm run tool-workflows -- verify
```

## 数据库约束

迁移 `tool-factory/migrations/007_workflow_onboarding.sql` 强制：

- 工作流 manifest 与工具绑定不可修改、不可删除。
- 工作流接入只能绑定 `tool_registry.registration_status = proposed` 的工具。
- `executable_atoms = 0`、`external_writes = 0`。
- 外部写工具必须要求审批，且 `maximum_attempts = 1`。
- 审计只记录 ID、哈希和状态，不记录凭据、URL 或业务载荷。

接入器没有升格或发送能力。`ready` 状态仍由现有工具注册生命周期单独审核。
