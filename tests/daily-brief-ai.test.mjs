import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyzeMultiStoreDailyBriefWithAI,
  buildDailyBriefAiInput,
  validateDailyBriefAiAnalysis,
} from '../workbench/daily-brief-ai.mjs';
import { renderMultiStoreDailyBrief } from '../workflow-platform/multistore-daily-brief.mjs';

const STORE = {
  shopCode: 'SGSGLCCVLL3U',
  shopName: 'Food SG',
  region: 'SG',
  currency: 'SGD',
  dataStatus: 'available',
  coverageStatus: '已采集',
  current: {
    createdOrders: 3,
    paidOrders: 2,
    completedOrders: 1,
    paidTotalMinor: 12000,
  },
  previous: {
    createdOrders: 2,
    paidOrders: 2,
    completedOrders: 2,
    paidTotalMinor: 10000,
  },
  activeProducts: 20,
  totalProducts: 40,
  financeRows: 10,
  refundRows: 1,
  daily: [],
  statusCounts: [],
  latestOrderAt: '2026-12-30T00:00:00.000Z',
  alerts: [],
  shopCipher: 'must-not-leave',
};

test('daily brief AI input removes credential-like fields and keeps store metrics', () => {
  const input = buildDailyBriefAiInput({
    businessDate: '2026-12-31',
    stores: [{ ...STORE, accessToken: 'secret-value' }],
  });
  assert.equal(input.business_date, '2026-12-31');
  assert.equal(input.stores[0].current_7d.paid_gmv_amount, '120.00');
  assert.equal(input.derived_facts.store_count_with_paid_orders_current, 1);
  assert.deepEqual(
    input.derived_facts.store_codes_with_paid_orders_current,
    ['SGSGLCCVLL3U'],
  );
  assert.equal(Object.hasOwn(input.stores[0], 'shopCipher'), false);
  assert.equal(Object.hasOwn(input.stores[0], 'accessToken'), false);
});

test('daily brief AI analysis is strict JSON and all actions require approval', async () => {
  const result = await analyzeMultiStoreDailyBriefWithAI({
    businessDate: '2026-12-31',
    stores: [STORE],
    requestJson: async () => ({
      model: 'deepseek-chat',
      usage: { totalTokens: 100 },
      document: {
        executive_summary: '仅 Food SG 近 7 天有支付数据，整体样本仍小。',
        cross_store_findings: ['只有一家店有成交，不能代表全公司。'],
        priority_actions: [{
          shop_code: 'SGSGLCCVLL3U',
          action: '核对商品可售状态',
          reason: '活跃商品只有一半。',
          requires_approval: false,
        }],
        risks: ['广告和成本口径缺失。'],
        follow_up: { review_in_days: 7, notes: '下一周期继续看成交集中度' },
      },
    }),
  });
  assert.equal(result.available, true);
  assert.equal(result.priorityActions[0].requiresApproval, true);
  assert.equal(result.externalWrites, 0);
  assert.equal(result.inputSha256.length, 64);
  assert.equal(result.outputSha256.length, 64);
});

test('daily brief renders AI analysis section before deterministic actions', () => {
  const markdown = renderMultiStoreDailyBrief({
    businessDate: '2026-12-31',
    generatedAt: '2026-12-31T08:00:00.000Z',
    stores: [STORE],
    aiAnalysis: validateDailyBriefAiAnalysis({
      executive_summary: 'AI综合判断',
      cross_store_findings: ['跨店发现'],
      priority_actions: [{
        shop_code: 'SGSGLCCVLL3U',
        action: '优先处理',
        reason: '原因',
      }],
      risks: ['风险'],
      follow_up: { review_in_days: 7, notes: '继续观察' },
    }),
  });
  assert.match(markdown, /## AI 经营分析/u);
  assert.match(markdown, /AI综合判断/u);
  assert.match(markdown, /优先行动（SGSGLCCVLL3U）/u);
  assert.ok(markdown.indexOf('## AI 经营分析') < markdown.indexOf('## 需要处理'));
});
