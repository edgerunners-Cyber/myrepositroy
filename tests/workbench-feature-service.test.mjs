import assert from 'node:assert/strict';
import test from 'node:test';

import {
  WorkbenchFeatureError,
  WorkbenchFeatureService,
} from '../workbench/feature-service.mjs';
import {
  DOMAIN_LABELS,
  listFeatureCatalog,
  listToolCatalog,
} from '../workbench/tool-catalog.mjs';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER = {
  memberId: MEMBER_ID,
  memberRole: 'owner',
  active: true,
};

class FakePool {
  constructor({ fail = false } = {}) {
    this.fail = fail;
    this.queries = [];
  }

  async query(sql) {
    this.queries.push(sql);
    if (this.fail) throw new Error('database unavailable');
    if (sql.includes('tool_factory.tool_registry')) {
      return {
        rows: [
          {
            tool_name: 'tiktok.product.create',
            domain: 'tiktok',
            capability_class: 'external_write',
            requires_approval: true,
            enabled: true,
            maximum_attempts: 1,
            registration_status: 'ready',
            registration_updated_at: '2026-12-31T06:00:00.000Z',
          },
          {
            tool_name: 'tiktok.customer_service.reply',
            domain: 'tiktok',
            capability_class: 'external_write',
            requires_approval: true,
            enabled: false,
            maximum_attempts: 1,
            registration_status: 'proposed',
            registration_updated_at: '2026-12-31T06:00:00.000Z',
          },
        ],
      };
    }
    if (sql.includes('FROM ad_workflow.plan')) {
      return {
        rows: [{
          draft_plans: 2,
          approved_plans: 1,
          completed_plans: 3,
          attention_plans: 1,
          approval_records: 4,
          latest_plan_at: '2026-12-31T07:00:00.000Z',
          latest_monitor_at: '2026-12-31T07:10:00.000Z',
          latest_daily_report_at: '2026-12-31T07:20:00.000Z',
          latest_weekly_report_at: '2026-12-30T07:20:00.000Z',
          latest_control_request_at: '2026-12-31T07:30:00.000Z',
          latest_control_review_at: '2026-12-31T07:35:00.000Z',
        }],
      };
    }
    return { rows: [] };
  }
}

function service(pool = new FakePool()) {
  return new WorkbenchFeatureService({
    pool,
    clock: () => new Date('2026-12-31T08:00:00.000Z'),
  });
}

test('upload tool catalog keeps only upload-capable tools and listing is gated', () => {
  const tools = listToolCatalog();
  assert.deepEqual(tools.map((tool) => tool.code), [
    'tap_link_export',
    'auto_listing',
  ]);
  assert.equal(tools[0].uploadEnabled, true);
  assert.equal(tools[0].executionEnabled, true);
  assert.equal(tools[1].status, 'validation_only');
  assert.equal(tools[1].executionEnabled, false);
  assert.deepEqual(tools[1].accepts, ['.zip']);
});

test('feature catalog includes complete Ads lifecycle with safety metadata', async () => {
  const catalog = await service().listFeatures({ member: MEMBER });
  const byCode = new Map(catalog.features.map((item) => [item.code, item]));
  const expectedAdsCodes = [
    'ads.account.eligibility',
    'ads.official.sync',
    'ads.campaign.monitor',
    'ads.daily_report',
    'ads.weekly_report',
    'ads.cash_evidence.import',
    'ads.plan.status',
    'ads.plan.preview',
    'ads.plan.readback',
    'ads.plan.approval',
    'ads.plan.execute',
    'ads.campaign.create.plan',
    'ads.campaign.update_budget_roas.plan',
    'ads.campaign.stop.plan',
    'ads.campaign.enable.plan',
    'ads.campaign.delete.plan',
    'ads.creative_boost.create.plan',
    'ads.creative_boost.update.plan',
    'ads.creative_boost.stop.plan',
    'ads.max_delivery.create.plan',
    'ads.max_delivery.update.plan',
    'ads.max_delivery.stop.plan',
    'ads.control.request.create',
    'ads.control.review',
  ];
  for (const code of expectedAdsCodes) {
    assert.ok(byCode.has(code), `Ads feature missing: ${code}`);
  }
  const deletePlan = byCode.get('ads.campaign.delete.plan');
  assert.equal(deletePlan.requiresApproval, true);
  assert.equal(deletePlan.irreversible, true);
  assert.equal(deletePlan.riskLevel, 'irreversible');
  assert.equal(byCode.get('ads.plan.execute').workbenchActionable, false);
  assert.equal(byCode.get('ads.account.eligibility').access, 'read');
  assert.equal(byCode.get('ads.campaign.monitor').requiresApproval, false);
});

test('service merges ready registry tools, workflow nodes and Ads runtime only', async () => {
  const catalog = await service().listFeatures({ member: MEMBER });
  const byCode = new Map(catalog.features.map((item) => [item.code, item]));

  const productCreate = byCode.get('tiktok.product.create');
  assert.ok(productCreate);
  assert.equal(productCreate.source, 'tool_registry');
  assert.equal(productCreate.access, 'write');
  assert.equal(productCreate.requiresApproval, true);
  assert.equal(byCode.has('tiktok.customer_service.reply'), false);

  const publishOptimization = byCode.get('listing.optimization.publish');
  assert.ok(publishOptimization);
  assert.equal(publishOptimization.kind, 'workflow_node');
  assert.equal(publishOptimization.entryMode, 'approval');
  assert.equal(publishOptimization.requiresApproval, true);

  const approval = byCode.get('ads.plan.approval');
  assert.equal(approval.runtime.available, true);
  assert.equal(approval.runtime.draftPlans, 2);
  assert.equal(approval.runtime.approvalRecords, 4);
  assert.equal(
    approval.runtime.latestMonitorAt,
    '2026-12-31T07:10:00.000Z',
  );
  assert.equal(catalog.adsRuntime.draftPlans, 2);
  assert.equal(catalog.sources.toolRegistry.readyEnabledCount, 1);
  assert.ok(catalog.sources.workflowCatalog.nodeCount > 20);
});

test('catalog stats and DTO fields cover every domain for all active members', async () => {
  const catalog = await service().listFeatures({ member: MEMBER });
  assert.equal(catalog.member.memberId, MEMBER_ID);
  assert.equal(catalog.generatedAt, '2026-12-31T08:00:00.000Z');
  assert.ok(catalog.stats.total > 70);
  assert.ok(catalog.stats.enabled > 60);
  assert.equal(catalog.stats.validationOnly, 1);
  assert.ok(catalog.stats.planned >= 1);
  assert.ok(catalog.stats.requiresApproval > 10);
  for (const domain of Object.keys(DOMAIN_LABELS)) {
    assert.ok(catalog.stats.byDomain[domain], `missing stats for ${domain}`);
  }
  assert.ok(catalog.stats.byDomain.ads.total >= 24);
  assert.ok(catalog.stats.byAccess.write > 0);
  assert.ok(catalog.stats.byAccess.local > 0);
  for (const item of catalog.features) {
    for (const field of [
      'code',
      'name',
      'domain',
      'category',
      'entryMode',
      'status',
      'access',
      'requiresApproval',
      'description',
      'parameters',
      'source',
      'visibleTo',
    ]) {
      assert.ok(
        Object.hasOwn(item, field),
        `${item.code} missing field ${field}`,
      );
    }
    assert.equal(item.visibleTo, 'all_active_members');
    assert.ok(['read', 'write', 'local'].includes(item.access));
    assert.ok(Array.isArray(item.parameters));
  }
});

test('feature queries degrade safely and inactive members are rejected', async () => {
  const degraded = await service(new FakePool({ fail: true }))
    .listFeatures({ member: MEMBER });
  assert.equal(degraded.sources.toolRegistry.available, false);
  assert.equal(degraded.adsRuntime.available, false);
  assert.ok(degraded.features.some((item) => item.code === 'tap_link_export'));
  assert.ok(degraded.features.some(
    (item) => item.code === 'listing.optimization.publish',
  ));

  await assert.rejects(
    () => service().listFeatures({
      member: { ...MEMBER, active: false },
    }),
    (error) =>
      error instanceof WorkbenchFeatureError
      && error.code === 'WORKBENCH_MEMBER_REQUIRED',
  );
});

test('returned static catalog objects cannot mutate future responses', () => {
  const first = listFeatureCatalog();
  const tap = first.find((item) => item.code === 'tap_link_export');
  tap.accepts.push('.exe');
  tap.fields[0].label = 'tampered';
  const second = listFeatureCatalog();
  const freshTap = second.find((item) => item.code === 'tap_link_export');
  assert.deepEqual(freshTap.accepts, ['.csv', '.xlsx', '.xlsm', '.json']);
  assert.match(freshTap.fields[0].label, /佣金率/u);
});
