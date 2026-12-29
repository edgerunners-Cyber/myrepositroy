import assert from 'node:assert/strict';
import test from 'node:test';

import {
  commerceRecordHash,
  sanitizePublicTree,
  transformCategoryAttributes,
  transformCategoryRules,
  transformCombinablePackage,
  transformOrderPriceDetail,
  transformShippingTemplates,
  transformWarehouseDeliveryOptions,
} from '../lib/commerce-operations.mjs';

test('order price detail keeps exact amounts and drops unknown buyer fields', () => {
  const result = transformOrderPriceDetail('576461413038785752', {
    currency: 'SGD',
    total: '12.50',
    payment: '10.00',
    buyer_email: 'buyer@example.test',
    tracking_number: 'TRACK-SECRET',
    unknown_note: 'private text',
    line_items: [{
      id: 'line-1',
      currency: 'SGD',
      subtotal: '12.50',
      buyer_name: 'Private Buyer',
      seller_funded_product_promotions: [{
        activity_id: 'activity-1',
        discount_amount: '1.00',
        discount_type: 'SELLER_FUNDED',
      }],
    }],
  });
  assert.equal(result.entity_id, '576461413038785752');
  assert.equal(result.payload.total, '12.50');
  assert.equal(result.payload.line_items[0].subtotal, '12.50');
  assert.equal(result.payload.line_items[0].currency, 'SGD');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('buyer@example.test'), false);
  assert.equal(serialized.includes('TRACK-SECRET'), false);
  assert.equal(serialized.includes('Private Buyer'), false);
  assert.equal(serialized.includes('unknown_note'), false);
});

test('logistics projections retain public option and template metadata only', () => {
  const options = transformWarehouseDeliveryOptions('6966568648651605766', 'WAREHOUSE', {
    delivery_options: [{
      id: 'option-1',
      name: 'Standard delivery',
      type: 'STANDARD',
      description: 'Public delivery description',
      platform: ['TIKTOK_SHOP'],
      dimension_limit: {
        max_length: '60',
        max_width: '40',
        max_height: '30',
        unit: 'CENTIMETER',
      },
      weight_limit: { min_weight: '0', max_weight: '20', unit: 'KILOGRAM' },
      token: 'do-not-store',
    }],
  });
  assert.equal(options.payload.delivery_options.length, 1);
  assert.equal(options.payload.delivery_options[0].name, 'Standard delivery');
  assert.deepEqual(options.payload.delivery_options[0].platform, ['TIKTOK_SHOP']);
  assert.equal(JSON.stringify(options).includes('do-not-store'), false);

  const templates = transformShippingTemplates({
    templates: [{
      template_is_available: true,
      template: {
        template_name: 'SG Standard',
        template_id: 'template-1',
        is_default: true,
      },
      sample_image_url: 'https://example.test/image.jpg',
    }],
  });
  assert.equal(templates.payload.template_count, 1);
  assert.equal(
    templates.payload.templates[0].template.template_name,
    'SG Standard',
  );
  assert.equal(JSON.stringify(templates).includes('https://'), false);
});

test('category attributes and rules keep listing identifiers and counts safely', () => {
  const attributes = transformCategoryAttributes('855824', {
    attributes: [{
      id: '100392',
      name: 'Occasion',
      type: 'PRODUCT_PROPERTY',
      is_requried: false,
      is_multiple_selection: true,
      values: [{
        id: '1001533',
        name: 'Birthday',
        icon_url: 'https://example.test/icon.jpg',
      }],
      requirement_conditions: [{
        condition_type: 'VALUE_ID_MATCH',
        attribute_id: '101610',
        attribute_value_id: '1024358',
        cascade_type: 'CascadeType_REQUIRED',
      }],
    }],
  });
  assert.equal(attributes.payload.attribute_count, 1);
  assert.deepEqual(attributes.payload.attributes[0].values, [{
    id: '1001533',
    name: 'Birthday',
  }]);
  assert.equal(attributes.payload.attributes[0].is_required, false);
  assert.equal(JSON.stringify(attributes).includes('https://'), false);

  const rules = transformCategoryRules('855824', {
    product_certifications: [{
      id: 'cert-1',
      name: 'Safety certificate',
      is_required: true,
      document_details: 'Upload a private document from seller@example.test',
      sample_image_url: 'https://example.test/cert.jpg',
      expiration_date: { is_required: true },
    }],
    size_chart: {
      is_supported: true,
      is_required: false,
      size_systems: ['size_chart_size_system_sg'],
    },
    cod: { is_supported: true },
    seller_sku: { is_required: false },
  });
  assert.equal(rules.payload.product_certifications[0].id, 'cert-1');
  assert.equal(rules.payload.size_chart.is_required, false);
  const serialized = JSON.stringify(rules);
  assert.equal(serialized.includes('Upload a private'), false);
  assert.equal(serialized.includes('https://'), false);
});

test('combinable packages and public tree sanitation stay deterministic', () => {
  const row = transformCombinablePackage({
    id: 'package-1',
    order_ids: ['100', '101'],
    buyer_email: 'buyer@example.test',
  });
  assert.deepEqual(row.payload, {
    id: 'package-1',
    order_ids: ['100', '101'],
  });
  assert.equal(
    commerceRecordHash(row),
    commerceRecordHash(structuredClone(row)),
  );
  assert.equal(
    JSON.stringify(sanitizePublicTree({
      label: 'Safe',
      url: 'https://example.test',
    })).includes('https://'),
    false,
  );
});
