import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commerceDateWindow,
  flattenMetrics,
  shiftDate,
  transformCoupon,
  transformDiagnosisProduct,
  transformOpportunity,
  transformPrerequisite,
  transformProductPerformanceRow,
  transformSkuPerformanceRow,
  transformVideoOverviewIntervals,
  transformVideoPerformanceRow,
} from '../lib/commerce-intelligence.mjs';

test('product and SKU performance keep metrics and drop titles and media URLs', () => {
  const product = transformProductPerformanceRow({
    id: '100',
    lifecycle: { is_new_product: true },
    private_note: 'Do not keep unknown free text',
    total_performance: {
      gmv: { amount: '12.34', currency: 'SGD' },
      orders: 3,
    },
    product_info: {
      title: 'Private listing title',
      image_url: 'https://example.test/image.jpg?signature=secret',
      listing_status: 'LIVE',
      gmv_range: 'ITEMS_AT_LEAST_1',
    },
  });
  assert.equal(product.entity_id, '100');
  assert.equal(product.metrics.total_performance.orders, 3);
  assert.deepEqual(product.context.product_info, {
    gmv_range: 'ITEMS_AT_LEAST_1',
    listing_status: 'LIVE',
  });
  assert.equal(JSON.stringify(product).includes('Private listing title'), false);
  assert.equal(JSON.stringify(product).includes('https://'), false);
  assert.equal(JSON.stringify(product).includes('unknown free text'), false);

  const sku = transformSkuPerformanceRow({
    sku_id: '200',
    product_id_string: '100',
    title: 'Private SKU title',
    image_url: 'https://example.test/sku.jpg',
    listing_status: 'LIVE',
    stock_status: 'LOW_STOCK',
    gmv: { amount: '5.50', currency: 'SGD' },
    gross_sales: { amount: '6.00', currency: 'SGD' },
    sku_orders: 2,
    units_sold: 4,
  });
  assert.equal(sku.entity_id, '200');
  assert.equal(sku.related_id, '100');
  assert.equal(sku.metrics.units_sold, 4);
  assert.equal(JSON.stringify(sku).includes('Private'), false);
  assert.equal(JSON.stringify(sku).includes('https://'), false);

  const numericOnly = transformSkuPerformanceRow({
    sku_id: '201',
    product_id: 1729548761401492624,
    gmv: { amount: '1.00', currency: 'SGD' },
  });
  assert.equal(numericOnly.entity_id, '201');
  assert.equal(numericOnly.related_id, '');
});

test('video performance keeps aggregate metrics and product IDs but no creator or title', () => {
  const row = transformVideoPerformanceRow({
    id: 'video-1',
    title: 'Do not store this title',
    hash_tags: ['#private'],
    username: 'creator_handle',
    creator: {
      author_type: 'OFFICIAL',
      creator_id: 'creator-id',
      nick_name: 'Creator Name',
      open_id: 'open-id',
    },
    products: [{ id: '100', name: 'Product name' }],
    gmv: { amount: '25.00', currency: 'SGD' },
    views: 1000,
    sku_orders: 7,
    advertisable: true,
    review_type: 'GOOD',
    duration: 21,
    video_post_time: '2026-12-01 10:00:00',
  });
  assert.equal(row.entity_id, 'video-1');
  assert.equal(row.metrics.views, 1000);
  assert.deepEqual(row.context.product_ids, ['100']);
  assert.equal(row.context.author_type, 'OFFICIAL');
  const serialized = JSON.stringify(row);
  assert.equal(serialized.includes('Do not store'), false);
  assert.equal(serialized.includes('creator-id'), false);
  assert.equal(serialized.includes('Creator Name'), false);
  assert.equal(serialized.includes('#private'), false);
});

test('video overview intervals preserve date bounds and monetary metrics', () => {
  const rows = transformVideoOverviewIntervals({
    intervals: [{
      start_date: '2026-12-01',
      end_date: '2026-12-02',
      today: false,
      video_views: 50,
      video_attributed_gmv: { amount: '9.99', currency: 'SGD' },
    }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].window_start, '2026-12-01');
  assert.equal(rows[0].window_end, '2026-12-02');
  assert.equal(rows[0].metrics.video_views, 50);
  assert.deepEqual(rows[0].metrics.video_attributed_gmv, {
    amount: '9.99',
    currency: 'SGD',
  });
});

test('diagnosis, prerequisite, opportunity and coupon projections omit unsafe prose', () => {
  const diagnoses = transformDiagnosisProduct({
    id: '100',
    listing_quality: {
      current_tier: 'FAIR',
      remaining_recommendations: 2,
    },
    diagnoses: [{
      field: 'TITLE',
      diagnosis_results: [{
        code: 'TITLE_TOO_SHORT',
        how_to_solve: 'Write a longer title with an email or URL',
        quality_tier: 'GOOD',
      }],
      suggestion: {
        seo_words: [{ text: 'private keyword' }],
        smart_texts: [{ text: 'private rewrite' }],
        images: [{ url: 'https://example.test/image.jpg' }],
      },
    }],
  });
  assert.equal(diagnoses[0].issue_code, 'TITLE_TOO_SHORT');
  assert.deepEqual(diagnoses[0].suggestion_counts, {
    seo_words: 1,
    smart_texts: 1,
    images: 1,
  });
  assert.equal(JSON.stringify(diagnoses).includes('private'), false);
  assert.equal(JSON.stringify(diagnoses).includes('https://'), false);

  const prerequisite = transformPrerequisite({
    check_item: 'SHIPPING_TEMPLATE',
    is_failed: true,
    fail_reasons: ['Contact seller@example.test at https://example.test'],
  });
  assert.equal(prerequisite.entity_id, 'SHIPPING_TEMPLATE');
  assert.equal(prerequisite.context.reason_count, 1);
  assert.match(prerequisite.context.reason_sha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(prerequisite).includes('example.test'), false);

  const opportunity = transformOpportunity({
    id: 'opp-1',
    title: 'Portable lamp',
    reference_images: ['https://example.test/image.jpg'],
    query_words: 'lamp,light',
    tags: 'private tag prose',
    tag_codes: ['core_product'],
    opportunity_type: 'PRODUCT',
    category_id_level_1: '1',
    category_name_level_2: "Women's Shoes",
    competitor_product_count: '< 10',
    est_market_gmv: '9M+',
    video_view_pv: '7k+',
  });
  assert.equal(opportunity.entity_id, 'opp-1');
  assert.equal(opportunity.context.title, 'Portable lamp');
  assert.equal(opportunity.metrics.est_market_gmv, '9M+');
  assert.equal(opportunity.metrics.competitor_product_count, '< 10');
  assert.equal(opportunity.metrics.video_view_pv, '7k+');
  assert.equal(opportunity.context.category_name_level_2, "Women's Shoes");
  const opportunityText = JSON.stringify(opportunity);
  assert.equal(opportunityText.includes('https://'), false);
  assert.equal(opportunityText.includes('lamp,light'), false);
  assert.equal(opportunityText.includes('private tag prose'), false);

  const coupon = transformCoupon({
    id: 'coupon-1',
    title: 'Private coupon title',
    promo_code: 'SECRETCODE',
    status: 'NOT_START',
    discount: {
      type: 'AMOUNT_OFF',
      percentage: '10',
      reduction_amount: { amount: '3.50', currency: '$' },
    },
    threshold: {
      type: 'MIN_SPEND',
      min_spend: { amount: '30', currency: '$' },
    },
  });
  assert.equal(coupon.entity_id, 'coupon-1');
  assert.equal(coupon.metrics.discount.percentage, '10');
  assert.deepEqual(coupon.metrics.discount.reduction_amount, {
    amount: '3.50',
    currency_display: '$',
  });
  assert.deepEqual(coupon.metrics.threshold.min_spend, {
    amount: '30',
    currency_display: '$',
  });
  const couponText = JSON.stringify(coupon);
  assert.equal(couponText.includes('Private coupon'), false);
  assert.equal(couponText.includes('SECRETCODE'), false);

  const unsafeOpportunity = transformOpportunity({
    id: 'opp-2',
    title: 'Contact seller@example.test https://example.test',
    category_name_level_1: 'Home',
  });
  assert.equal(unsafeOpportunity.context.title, null);
});

test('metric flattening is deterministic and preserves nested paths', () => {
  assert.deepEqual(
    flattenMetrics({
      total_performance: {
        orders: 3,
        gmv: { amount: '12.34', currency: 'SGD' },
      },
      advertisable: true,
    }),
    [
      {
        metric_path: 'total_performance.orders',
        metric_value: '3',
        value_kind: 'number',
      },
      {
        metric_path: 'total_performance.gmv.amount',
        metric_value: '12.34',
        value_kind: 'number',
      },
      {
        metric_path: 'total_performance.gmv.currency',
        metric_value: 'SGD',
        value_kind: 'string',
      },
      {
        metric_path: 'advertisable',
        metric_value: 'true',
        value_kind: 'boolean',
      },
    ],
  );
});

test('commerce date windows use the shop timezone and remain within 60 days', () => {
  const window = commerceDateWindow({
    now: new Date('2026-12-29T17:30:00.000Z'),
    days: 30,
  });
  assert.deepEqual(window, {
    startDate: '2026-11-30',
    endDate: '2026-12-30',
  });
  assert.equal(shiftDate('2026-12-30', -30), '2026-11-30');
  assert.throws(
    () => commerceDateWindow({ days: 61 }),
    /between 1 and 60/,
  );
});
