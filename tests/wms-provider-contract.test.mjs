import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../lib/runtime.mjs';
import {
  canonicalJson,
  externalRecordKey,
  isProviderRequestAllowed,
  loadProviderManifests,
  stableHash,
  validateProviderManifest,
} from '../lib/wms-provider-contract.mjs';
import { normalizeReturn } from '../lib/wms/providers/boostware/normalize.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';

const providerRoot = path.join(projectRoot, 'config', 'wms', 'providers');
const [{ manifest }] = loadProviderManifests(providerRoot);

test('Boostware manifest is valid and exposes business reads only', () => {
  assert.deepEqual(validateProviderManifest(manifest), []);
  assert.equal(manifest.providerCode, 'boostware');
  assert.equal(
    manifest.businessEndpoints.every((endpoint) => endpoint.method === 'GET'),
    true,
  );
  assert.equal(manifest.service.readOnlyOnly, true);
});

test('Boostware business reads use the extended maintenance timeout', () => {
  const runtime = createWmsRuntime({ providerCode: 'boostware' });
  assert.equal(runtime.client.timeoutMs, 30_000);
});

test('business allowlist rejects writes and shipping-label downloads', () => {
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'business',
      method: 'GET',
      path: '/product/123',
    }),
    true,
  );
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'business',
      method: 'POST',
      path: '/order/bulk-create',
    }),
    false,
  );
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'business',
      method: 'GET',
      path: '/shipment-package/123/shipping-label/download',
    }),
    false,
  );
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'business',
      method: 'GET',
      path: '/product/123?include=secret',
    }),
    false,
  );
});

test('authentication purpose allows only declared token endpoints', () => {
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'authentication',
      method: 'POST',
      path: '/token/connect',
    }),
    true,
  );
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'authentication',
      method: 'POST',
      path: '/token/connect-other',
    }),
    false,
  );
  assert.equal(
    isProviderRequestAllowed(manifest, {
      purpose: 'business',
      method: 'POST',
      path: '/token/connect',
    }),
    false,
  );
});

test('canonical hash ignores object key order', () => {
  assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
  assert.equal(
    stableHash({ b: [{ y: 2, x: 1 }], a: 1 }),
    stableHash({ a: 1, b: [{ x: 1, y: 2 }] }),
  );
  assert.throws(() => stableHash({ a: undefined }), /undefined/);
});

test('external keys are structured and do not collide by separator text', () => {
  const common = {
    providerCode: 'boostware',
    sourceAccountId: 'account-a',
    dataset: 'product',
  };
  assert.equal(
    externalRecordKey({ ...common, externalId: 'a:b' }),
    '["boostware","account-a","product","a:b"]',
  );
  assert.notEqual(
    externalRecordKey({ ...common, externalId: 'a:b' }),
    externalRecordKey({ ...common, externalId: 'a', dataset: 'product:b' }),
  );
});

test('shared return receipt lines remain scoped to their return', () => {
  const payload = (returnId) => ({
    returnId,
    returnInformation: [],
    grrInformation: [{
      grrNumber: 'GRR-SHARED',
      receivedItemInfo: [{
        productId: 'PRODUCT-1',
        sku: 'SKU-1',
        quantity: 1,
        passed: 1,
        centralCode: 'CENTRAL-1',
        uom: 'unit',
      }],
    }],
  });
  const first = normalizeReturn(payload('RETURN-1')).roots[0];
  const second = normalizeReturn(payload('RETURN-2')).roots[0];
  const receiptOf = (root) =>
    root.observations.find(
      (observation) =>
        observation.table === 'return_receipt_line_observation',
    ).columns;
  const firstReceipt = receiptOf(first);
  const secondReceipt = receiptOf(second);
  assert.equal(firstReceipt.external_grr_id, secondReceipt.external_grr_id);
  assert.equal(
    firstReceipt.external_receipt_line_id,
    secondReceipt.external_receipt_line_id,
  );
  assert.equal(firstReceipt.external_return_id, 'RETURN-1');
  assert.equal(secondReceipt.external_return_id, 'RETURN-2');
});
