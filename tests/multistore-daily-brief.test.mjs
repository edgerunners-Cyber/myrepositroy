import assert from 'node:assert/strict';
import test from 'node:test';

import {
  renderMultiStoreDailyBrief,
} from '../workflow-platform/multistore-daily-brief.mjs';

test('multistore daily brief separates regions and never reports pending stores as zero sales', () => {
  const markdown = renderMultiStoreDailyBrief({
    businessDate: '2026-12-30',
    generatedAt: '2026-12-31T07:00:00.000Z',
    stores: [
      {
        shopCode: 'CNSGCBCPLLCV',
        shopName: 'Beauty with you',
        region: 'SG',
        currency: 'SGD',
        dataStatus: 'available',
        coverageStatus: '已采集',
        current: {
          createdOrders: 10,
          paidOrders: 8,
          completedOrders: 5,
          paidTotalMinor: 123450,
        },
        previous: {
          createdOrders: 9,
          paidOrders: 7,
          completedOrders: 5,
          paidTotalMinor: 100000,
        },
        activeProducts: 120,
        totalProducts: 130,
        financeRows: 20,
        refundRows: 3,
        daily: [
          {
            businessDate: '2026-12-24',
            createdOrders: 2,
            paidOrders: 1,
            paidTotalMinor: 5000,
          },
          {
            businessDate: '2026-12-25',
            createdOrders: 8,
            paidOrders: 7,
            paidTotalMinor: 118450,
          },
        ],
        statusCounts: [
          { status: 'AWAITING_SHIPMENT', orders: 2 },
        ],
        latestOrderAt: '2026-12-30T04:00:00.000Z',
        freshnessLabel: '2026-12-30T04:00:00.000Z',
        alerts: ['采集覆盖需要复核'],
      },
      {
        shopCode: 'CNMYNEW0001',
        shopName: 'New MY Store',
        region: 'MY',
        currency: 'MYR',
        dataStatus: 'pending_collection',
        coverageStatus: '未采集',
        current: {
          createdOrders: 0,
          paidOrders: 0,
          completedOrders: 0,
          paidTotalMinor: 0,
        },
        previous: {
          createdOrders: 0,
          paidOrders: 0,
          completedOrders: 0,
          paidTotalMinor: 0,
        },
        activeProducts: 0,
        totalProducts: 0,
        financeRows: 0,
        refundRows: 0,
        latestOrderAt: null,
        freshnessLabel: '未采集',
        alerts: [],
      },
    ],
  });
  assert.match(markdown, /TikTok Shop 多店经营日报｜2026-12-30/u);
  assert.match(markdown, /授权店铺：2 家｜有经营数据：1 家｜待接入采集：1 家/u);
  assert.match(markdown, /### SG｜1 店/u);
  assert.match(markdown, /### MY｜1 店/u);
  assert.match(markdown, /SGD 1,234\.50/u);
  assert.match(markdown, /\+23\.4%/u);
  assert.match(markdown, /成交趋势：/u);
  assert.match(markdown, /<details>/u);
  assert.match(
    markdown,
    /<summary><strong>Beauty with you<\/strong>｜SG｜CNSGCBCPLLCV｜支付 GMV \+23\.4%｜点击展开分析<\/summary>/u,
  );
  assert.equal((markdown.match(/<details>/gu) ?? []).length, 1);
  assert.match(markdown, /峰值与连续性：峰值日 2026-12-25/u);
  assert.match(markdown, /有 5 天零支付/u);
  assert.match(markdown, /订单状态：近 7 天 待发货 2/u);
  assert.match(markdown, /建议：/u);
  assert.match(markdown, /New MY Store[^\n]+待接入采集[^\n]+不应写成零销售/u);
  assert.doesNotMatch(
    markdown,
    /New MY Store[^\n]+\| 0 \| MYR 0\.00/u,
  );
});
