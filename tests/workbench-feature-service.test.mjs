import assert from 'node:assert/strict';
import test from 'node:test';

import {
  WorkbenchFeatureError,
  WorkbenchFeatureService,
} from '../workbench/feature-service.mjs';
import {
  DOMAIN_LABELS,
  listBusinessFeatureCatalog,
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

test('feature catalog exposes consolidated Ads business workflows, not internal primitives', async () => {
  const catalog = await service().listFeatures({ member: MEMBER });
  const byCode = new Map(catalog.features.map((item) => [item.code, item]));
  assert.deepEqual(
    catalog.features.filter((item) => item.domain === 'ads').map((item) => item.code),
    ['ads.new_campaign', 'ads.adjust_campaign', 'ads.stop_campaign'],
  );
  assert.equal(byCode.get('ads.new_campaign').approvalContinuation, 'approve_execute_monitor');
  assert.equal(byCode.get('ads.adjust_campaign').requiresApproval, true);
  assert.equal(byCode.get('ads.stop_campaign').requiresApproval, true);
  assert.equal(byCode.has('ads.campaign.create.plan'), false);
  assert.equal(byCode.has('ads.plan.approval'), false);
});

test('service keeps technical registry and workflow nodes behind business features', async () => {
  const catalog = await service().listFeatures({ member: MEMBER });
  const byCode = new Map(catalog.features.map((item) => [item.code, item]));

  assert.equal(byCode.has('tiktok.product.create'), false);
  assert.equal(byCode.has('listing.optimization.publish'), false);
  assert.equal(byCode.has('ads.campaign.create.plan'), false);
  assert.equal(byCode.get('ads.new_campaign').runtime.draftPlans, 2);
  assert.equal(catalog.adsRuntime.draftPlans, 2);
  assert.equal(catalog.sources.toolRegistry.readyEnabledCount, 1);
  assert.equal(catalog.sources.toolRegistry.visibleAsSeparateFeature, false);
  assert.ok(catalog.sources.workflowCatalog.nodeCount > 20);
  assert.equal(catalog.sources.workflowCatalog.visibleAsSeparateFeature, false);
});

test('catalog stats and DTO fields cover every domain for all active members', async () => {
  const catalog = await service().listFeatures({ member: MEMBER });
  assert.equal(catalog.member.memberId, MEMBER_ID);
  assert.equal(catalog.generatedAt, '2026-12-31T08:00:00.000Z');
  assert.equal(catalog.stats.total, 10);
  assert.equal(catalog.stats.enabled, 10);
  assert.equal(catalog.stats.validationOnly, 0);
  assert.equal(catalog.stats.planned, 0);
  assert.equal(catalog.stats.requiresApproval, 4);
  for (const domain of Object.keys(DOMAIN_LABELS)) {
    assert.ok(catalog.stats.byDomain[domain], `missing stats for ${domain}`);
  }
  assert.equal(catalog.stats.byDomain.ads.total, 3);
  assert.ok(catalog.stats.byAccess.write > 0);
  assert.ok(catalog.stats.byAccess.read > 0);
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
  assert.ok(degraded.features.some((item) => item.code === 'ads.new_campaign'));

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
  const first = listBusinessFeatureCatalog();
  const tap = first.find((item) => item.code === 'tap_link_export');
  tap.accepts.push('.exe');
  tap.fields[0].label = 'tampered';
  const second = listBusinessFeatureCatalog();
  const freshTap = second.find((item) => item.code === 'tap_link_export');
  assert.deepEqual(freshTap.accepts, ['.csv', '.xlsx', '.xlsm', '.json']);
  assert.match(freshTap.fields[0].label, /佣金率/u);
});
