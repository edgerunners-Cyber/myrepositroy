import { WORKFLOW_NODE_CATALOG } from '../workflow-platform/catalog.mjs';
import {
  DOMAIN_LABELS,
  listFeatureCatalog,
} from './tool-catalog.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOMAIN_ORDER = Object.freeze({
  ads: 10,
  tap: 20,
  listing: 30,
  reporting: 40,
  data: 50,
  wms: 60,
  maintenance: 70,
  platform: 80,
});
const KIND_ORDER = Object.freeze({
  business_feature: 10,
  tool: 20,
  workflow_node: 30,
});

const TOOL_REGISTRY_META = Object.freeze({
  'tiktok.affiliate_partner.campaign_product_link.generate': {
    name: 'TAP 官方链接生成器',
    description: '单店、单 Campaign、单商品、单 Cipher、单佣金率的官方受控链接生成工具。',
    domain: 'tap',
  },
  'tiktok.product.create': {
    name: '创建商品草稿',
    description: '固定官方商品创建端点，只允许 AS_DRAFT，单次发送并官方回读。',
    domain: 'listing',
  },
  'tiktok.product.image.upload': {
    name: '上传商品图片',
    description: '固定 multipart 图片上传，批准制品 SHA-256 和大小校验，官方 URI 同步响应加密保存。',
    domain: 'listing',
  },
  'tiktok.product.partial_edit': {
    name: '局部编辑商品',
    description: '固定单商品局部编辑与字段白名单，只允许 AS_DRAFT，并官方回读。',
    domain: 'listing',
  },
  'tiktok.product.price.update': {
    name: '更新商品价格',
    description: '固定单商品 SKU、币种和价格校验，单次发送并官方回读。',
    domain: 'listing',
  },
  'tiktok.product.inventory.update': {
    name: '更新商品库存',
    description: '固定单商品 SKU、仓库和数量校验，单次发送并官方回读。',
    domain: 'listing',
  },
  'tiktok.product.activate': {
    name: '激活商品',
    description: '固定单商品激活动作，审批后单次发送并官方回读。',
    domain: 'listing',
  },
  'tiktok.product.deactivate': {
    name: '停用商品',
    description: '固定单商品停用动作，审批后单次发送并官方回读。',
    domain: 'listing',
  },
  'tiktok.product.delete': {
    name: '删除商品',
    description: '固定单商品删除动作，审批后单次发送，以官方不存在确认终态。',
    domain: 'listing',
  },
});

const WORKFLOW_NODE_META = Object.freeze({
  'internal.daily-brief.read': {
    name: '读取经营日报',
    description: '只读读取全店经营日报与文件引用。',
    domain: 'reporting',
  },
  'internal.analysis.read': {
    name: '经营分析读取',
    description: '只读执行经营分析查询。',
    domain: 'reporting',
  },
  'internal.diagnosis.read': {
    name: '经营诊断读取',
    description: '只读执行诊断查询。',
    domain: 'reporting',
  },
  'internal.export.local': {
    name: '本地文件导出',
    description: '生成受控本地导出制品，不调用外部写接口。',
    domain: 'reporting',
  },
  'internal.tool.run': {
    name: '内部工具执行',
    description: '内部登记工具执行节点；当前目录只展示，不作为浏览器任意命令入口。',
    domain: 'platform',
    workbenchActionable: false,
  },
  'listing.table.normalize': {
    name: '规范上架需求表',
    description: '按固定字段映射规范 Excel 行，不改原规则。',
    domain: 'listing',
  },
  'listing.image.prepare': {
    name: '准备商品图片',
    description: '抽取、预处理和复核上架图片制品。',
    domain: 'listing',
  },
  'listing.image.upload': {
    name: '上传商品图片',
    description: '固定图片上传器，同步响应中的官方 URI 加密保存。',
    domain: 'listing',
  },
  'listing.product.draft.create': {
    name: '创建上架草稿',
    description: '固定 AS_DRAFT 商品创建节点，正常流程无需额外审批。',
    domain: 'listing',
  },
  'listing.product.attributes.set': {
    name: '设置商品属性',
    description: '固定单商品属性和类目规则校验。',
    domain: 'listing',
  },
  'listing.product.price.set': {
    name: '设置商品价格',
    description: '固定 SKU、币种和价格校验。',
    domain: 'listing',
  },
  'listing.product.inventory.set': {
    name: '设置商品库存',
    description: '固定 SKU、仓库和库存数量校验。',
    domain: 'listing',
  },
  'listing.optimization.diagnose': {
    name: '链接优化诊断',
    description: '只读官方建议、SEO、诊断和外部同类爆款结构。',
    domain: 'listing',
  },
  'listing.optimization.candidates.generate': {
    name: '生成优化候选',
    description: '生成待审核的标题和描述候选，不直接发布。',
    domain: 'listing',
  },
  'listing.optimization.publish': {
    name: '发布链接优化',
    description: '一人审批后仅提交标题/描述白名单字段并官方回读。',
    domain: 'listing',
  },
  'tap.campaign.preview': {
    name: '预览 TAP Campaign',
    description: '只读预览 TAP Campaign、候选顺序和阻断语义。',
    domain: 'tap',
  },
  'tap.link.generate': {
    name: '生成 TAP 链接',
    description: '固定单店、单 Campaign、单商品、单佣金率的 TAP 链接节点。',
    domain: 'tap',
  },
  'tap.result.writeback': {
    name: 'TAP 结果回写',
    description: '按记录幂等写回白名单状态字段，不清空整表。',
    domain: 'tap',
  },
  'listing.product.submit': {
    name: '提交商品',
    description: '关键节点，审批后单次提交并回读。',
    domain: 'listing',
  },
  'listing.product.activate': {
    name: '激活商品',
    description: '关键节点，审批后单次激活并回读。',
    domain: 'listing',
  },
  'listing.product.deactivate': {
    name: '停用商品',
    description: '关键节点，审批后单次停用并回读。',
    domain: 'listing',
  },
  'listing.product.delete': {
    name: '删除商品',
    description: '关键节点，审批后单次删除并以官方不存在确认终态。',
    domain: 'listing',
  },
  'listing.batch.override': {
    name: '上架批次覆盖',
    description: '关键节点，必须一人审批计划后才能覆盖。',
    domain: 'listing',
  },
  'tap.rate.override': {
    name: '覆盖 TAP 佣金率',
    description: '关键节点，必须一人审批精确费率后才能执行。',
    domain: 'tap',
  },
  'listing.exception.remediate': {
    name: '上架异常补救',
    description: '异常节点，按精确计划一人审批后执行。',
    domain: 'listing',
  },
  'tap.exception.remediate': {
    name: 'TAP 异常补救',
    description: '异常节点，按精确计划一人审批后执行。',
    domain: 'tap',
  },
  'internal.exception.remediate': {
    name: '内部异常补救',
    description: '异常节点，必须审批后执行；未知结果禁止自动重试。',
    domain: 'platform',
  },
});

export class WorkbenchFeatureError extends Error {
  constructor(message, code, httpStatus = 400) {
    super(message);
    this.name = 'WorkbenchFeatureError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function memberIdentity(member) {
  const memberId = member?.memberId ?? member?.member_id;
  const role = member?.memberRole ?? member?.role ?? member?.member_role;
  const active = member?.active;
  if (
    typeof memberId !== 'string'
    || !UUID.test(memberId)
    || !['owner', 'member'].includes(role)
    || active !== true
  ) {
    throw new WorkbenchFeatureError(
      'Active workbench member is required',
      'WORKBENCH_MEMBER_REQUIRED',
      401,
    );
  }
  return {
    memberId: memberId.toLowerCase(),
    role,
  };
}

function safeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0;
}

function safeIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function registryDomain(toolName, rawDomain) {
  const meta = TOOL_REGISTRY_META[toolName];
  if (meta?.domain) return meta.domain;
  if (rawDomain === 'boostware' || rawDomain === 'miaoshou_erp') return 'wms';
  if (rawDomain === 'tiktok') return 'listing';
  return 'platform';
}

function registryFeature(row, index) {
  const meta = TOOL_REGISTRY_META[row.tool_name] ?? {};
  const externalWrite = row.capability_class === 'external_write';
  return {
    code: row.tool_name,
    name: meta.name ?? row.tool_name,
    domain: registryDomain(row.tool_name, row.domain),
    category: '工具工厂',
    kind: 'tool',
    entryMode: externalWrite ? 'approval' : 'readonly',
    status: 'enabled',
    access: externalWrite ? 'write' : 'read',
    requiresApproval: row.requires_approval === true,
    riskLevel: externalWrite ? 'controlled_write' : 'standard',
    irreversible: false,
    visibleTo: 'all_active_members',
    workbenchActionable: true,
    uploadEnabled: false,
    executionEnabled: true,
    description: meta.description
      ?? `工具工厂已就绪，${externalWrite ? '受控外部写' : '只读能力'}，最多尝试 ${safeNumber(row.maximum_attempts)} 次。`,
    accepts: [],
    fields: [],
    parameters: [],
    source: 'tool_registry',
    registrationStatus: row.registration_status,
    maximumAttempts: safeNumber(row.maximum_attempts),
    sortOrder: 2000 + index,
  };
}

function workflowNodeAccess(nodeCode, approvalPolicy) {
  if (
    nodeCode.startsWith('internal.')
    && !nodeCode.endsWith('.remediate')
  ) {
    return {
      entryMode: nodeCode === 'internal.export.local' ? 'status' : 'readonly',
      access: nodeCode === 'internal.export.local' ? 'local' : 'read',
    };
  }
  if (approvalPolicy === 'one_active_member') {
    return {
      entryMode: 'approval',
      access: nodeCode.startsWith('internal.') ? 'local' : 'write',
    };
  }
  if (
    nodeCode === 'listing.optimization.diagnose'
    || nodeCode === 'tap.campaign.preview'
    || nodeCode === 'listing.optimization.candidates.generate'
  ) {
    return {
      entryMode: nodeCode.endsWith('.generate') ? 'plan' : 'readonly',
      access: nodeCode.endsWith('.generate') ? 'local' : 'read',
    };
  }
  return {
    entryMode: 'plan',
    access: nodeCode === 'tap.result.writeback' ? 'local' : 'write',
  };
}

function workflowFeature(nodeCode, node, index) {
  const meta = WORKFLOW_NODE_META[nodeCode] ?? {};
  const mapped = workflowNodeAccess(nodeCode, node.approvalPolicy);
  return {
    code: nodeCode,
    name: meta.name ?? nodeCode,
    domain: meta.domain ?? nodeCode.split('.')[0],
    category: '工作流节点',
    kind: 'workflow_node',
    entryMode: mapped.entryMode,
    status: 'enabled',
    access: mapped.access,
    requiresApproval: node.approvalPolicy === 'one_active_member',
    riskKind: node.riskKind,
    approvalPolicy: node.approvalPolicy,
    riskLevel:
      node.approvalPolicy === 'one_active_member' ? 'approval_required' : 'standard',
    irreversible: false,
    visibleTo: 'all_active_members',
    workbenchActionable:
      meta.workbenchActionable !== undefined
        ? meta.workbenchActionable
        : nodeCode !== 'internal.tool.run',
    uploadEnabled: false,
    executionEnabled: true,
    description:
      meta.description
      ?? `${node.riskKind === 'internal' ? '内部' : '店铺'}工作流节点，审批策略：${node.approvalPolicy}。`,
    accepts: [],
    fields: [],
    parameters: [],
    source: 'workflow_catalog',
    sortOrder: 3000 + index,
  };
}

function emptyAdsRuntime() {
  return {
    available: false,
    errorCode: 'ADS_RUNTIME_UNAVAILABLE',
    draftPlans: 0,
    approvedPlans: 0,
    completedPlans: 0,
    attentionPlans: 0,
    approvalRecords: 0,
    latestPlanAt: null,
    latestMonitorAt: null,
    latestDailyReportAt: null,
    latestWeeklyReportAt: null,
    latestControlRequestAt: null,
    latestControlReviewAt: null,
  };
}

function normalizeAdsRuntime(row) {
  if (!row) return emptyAdsRuntime();
  return {
    available: true,
    errorCode: null,
    draftPlans: safeNumber(row.draft_plans),
    approvedPlans: safeNumber(row.approved_plans),
    completedPlans: safeNumber(row.completed_plans),
    attentionPlans: safeNumber(row.attention_plans),
    approvalRecords: safeNumber(row.approval_records),
    latestPlanAt: safeIso(row.latest_plan_at),
    latestMonitorAt: safeIso(row.latest_monitor_at),
    latestDailyReportAt: safeIso(row.latest_daily_report_at),
    latestWeeklyReportAt: safeIso(row.latest_weekly_report_at),
    latestControlRequestAt: safeIso(row.latest_control_request_at),
    latestControlReviewAt: safeIso(row.latest_control_review_at),
  };
}

function summarize(features) {
  const byDomain = {};
  const byEntryMode = {};
  const byAccess = {};
  const byStatus = {};
  for (const key of Object.keys(DOMAIN_LABELS)) {
    byDomain[key] = {
      label: DOMAIN_LABELS[key],
      total: 0,
      enabled: 0,
      validationOnly: 0,
      planned: 0,
    };
  }
  for (const item of features) {
    const domain = byDomain[item.domain] ?? {
      label: item.domain,
      total: 0,
      enabled: 0,
      validationOnly: 0,
      planned: 0,
    };
    byDomain[item.domain] = domain;
    domain.total += 1;
    if (item.status === 'enabled') domain.enabled += 1;
    if (item.status === 'validation_only') domain.validationOnly += 1;
    if (item.status === 'planned') domain.planned += 1;
    byEntryMode[item.entryMode] = (byEntryMode[item.entryMode] ?? 0) + 1;
    byAccess[item.access] = (byAccess[item.access] ?? 0) + 1;
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
  }
  return {
    total: features.length,
    enabled: features.filter((item) => item.status === 'enabled').length,
    validationOnly: features.filter(
      (item) => item.status === 'validation_only',
    ).length,
    planned: features.filter((item) => item.status === 'planned').length,
    requiresApproval: features.filter(
      (item) => item.requiresApproval === true,
    ).length,
    byDomain,
    byEntryMode,
    byAccess,
    byStatus,
  };
}

export class WorkbenchFeatureService {
  constructor({
    pool,
    clock = () => new Date(),
    staticFeatures = listFeatureCatalog(),
    workflowNodes = WORKFLOW_NODE_CATALOG.nodes,
  }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Workbench feature service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.clock = clock;
    this.staticFeatures = staticFeatures;
    this.workflowNodes = workflowNodes;
  }

  async queryToolRegistry() {
    try {
      const result = await this.pool.query(
        `SELECT tool_name, domain, capability_class, requires_approval,
                enabled, maximum_attempts, registration_status,
                registration_updated_at
           FROM tool_factory.tool_registry
          WHERE registration_status = 'ready'
            AND enabled = true
          ORDER BY domain, tool_name`,
      );
      return {
        available: true,
        errorCode: null,
        rows: (Array.isArray(result.rows) ? result.rows : []).filter(
          (row) =>
            row.registration_status === 'ready'
            && row.enabled === true,
        ),
      };
    } catch {
      return {
        available: false,
        errorCode: 'TOOL_REGISTRY_UNAVAILABLE',
        rows: [],
      };
    }
  }

  async queryAdsRuntime() {
    try {
      const result = await this.pool.query(
        `SELECT
           (SELECT count(*)::int FROM ad_workflow.plan
             WHERE state = 'draft') AS draft_plans,
           (SELECT count(*)::int FROM ad_workflow.plan
             WHERE state = 'approved') AS approved_plans,
           (SELECT count(*)::int FROM ad_workflow.plan
             WHERE state IN (
               'dispatched', 'readback_pending', 'verified', 'stopped'
             )) AS completed_plans,
           (SELECT count(*)::int FROM ad_workflow.plan
             WHERE state IN ('unknown', 'failed')) AS attention_plans,
           (SELECT count(*)::int FROM ad_workflow.approval
           ) AS approval_records,
           (SELECT max(updated_at) FROM ad_workflow.plan) AS latest_plan_at,
           (SELECT max(captured_at) FROM ad_workflow.monitor_snapshot
           ) AS latest_monitor_at,
           (SELECT max(created_at) FROM ad_workflow.daily_report
           ) AS latest_daily_report_at,
           (SELECT max(created_at) FROM ad_workflow.weekly_report
           ) AS latest_weekly_report_at,
           (SELECT max(created_at) FROM ad_workflow.control_request
           ) AS latest_control_request_at,
           (SELECT max(created_at) FROM ad_workflow.control_review
           ) AS latest_control_review_at`,
      );
      return normalizeAdsRuntime(result.rows?.[0]);
    } catch {
      return normalizeAdsRuntime(null);
    }
  }

  async listFeatures({ member }) {
    const identity = memberIdentity(member);
    const [registryResult, adsRuntime] = await Promise.all([
      this.queryToolRegistry(),
      this.queryAdsRuntime(),
    ]);

    const staticFeatures = this.staticFeatures.map((item, index) => ({
      ...item,
      accepts: [...(item.accepts ?? [])],
      fields: (item.fields ?? []).map((field) => ({ ...field })),
      parameters: (item.parameters ?? []).map((field) => ({ ...field })),
      source: item.source ?? 'static_catalog',
      sortOrder: 1000 + index,
      ...(item.domain === 'ads' ? { runtime: { ...adsRuntime } } : {}),
    }));
    const registryFeatures = registryResult.rows.map(registryFeature);
    const workflowFeatures = Object.entries(this.workflowNodes)
      .map(([nodeCode, node], index) => workflowFeature(nodeCode, node, index));
    const features = [
      ...staticFeatures,
      ...registryFeatures,
      ...workflowFeatures,
    ].sort((left, right) => {
      const leftDomain = DOMAIN_ORDER[left.domain] ?? 999;
      const rightDomain = DOMAIN_ORDER[right.domain] ?? 999;
      if (leftDomain !== rightDomain) return leftDomain - rightDomain;
      const leftKind = KIND_ORDER[left.kind] ?? 999;
      const rightKind = KIND_ORDER[right.kind] ?? 999;
      if (leftKind !== rightKind) return leftKind - rightKind;
      return left.sortOrder - right.sortOrder;
    });

    return {
      generatedAt: this.clock().toISOString(),
      member: identity,
      features,
      stats: summarize(features),
      adsRuntime,
      sources: {
        staticCatalog: {
          available: true,
          count: staticFeatures.length,
        },
        toolRegistry: {
          available: registryResult.available,
          errorCode: registryResult.errorCode,
          readyEnabledCount: registryFeatures.length,
        },
        workflowCatalog: {
          available: true,
          nodeCount: workflowFeatures.length,
        },
        adsRuntime: {
          available: adsRuntime.available,
          errorCode: adsRuntime.errorCode,
        },
      },
    };
  }

  async getFeature(code, { member }) {
    const catalog = await this.listFeatures({ member });
    return catalog.features.find((item) => item.code === code) ?? null;
  }
}

export {
  safeIso,
  summarize,
};
