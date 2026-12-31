import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildListingRuntimeReadiness,
} from '../tool-factory/listing-runtime-readiness.mjs';

const SCOPE = {
  scope_id: 'scope-1',
  decision_id: 'DEC-0020',
  stores: [
    { store_code: 'READY0001', region: 'SG' },
    { store_code: 'PENDING001', region: 'SG' },
    { store_code: 'MISSING01', region: 'MY' },
    { store_code: 'REVOKED01', region: 'PH' },
  ],
};

test('listing readiness separates ready, warehouse decision, missing and revoked stores', () => {
  const result = buildListingRuntimeReadiness({
    storeScope: SCOPE,
    profiles: [
      {
        shopId: '100000000000000001',
        shopCode: 'READY0001',
        shopName: 'Ready Shop',
        region: 'SG',
        credentialStatus: 'authorized',
        runtimeProfileStatus: 'ready',
        currency: 'SGD',
        warehouseId: '200000000000000001',
        warehouseCandidates: [],
      },
      {
        shopId: '100000000000000002',
        shopCode: 'PENDING001',
        shopName: 'Pending Shop',
        region: 'SG',
        credentialStatus: 'authorized',
        runtimeProfileStatus: 'profile_pending',
        currency: 'SGD',
        warehouseId: null,
        warehouseCandidates: [
          {
            id: '200000000000000002',
            isDefault: true,
          },
          {
            id: '200000000000000003',
            isDefault: false,
          },
        ],
      },
      {
        shopId: '100000000000000003',
        shopCode: 'REVOKED01',
        shopName: 'Revoked Shop',
        region: 'PH',
        credentialStatus: 'revoked',
        runtimeProfileStatus: 'profile_pending',
        currency: 'PHP',
        warehouseId: null,
        warehouseCandidates: [],
      },
      {
        shopId: '100000000000000004',
        shopCode: 'OUTSIDE001',
        shopName: 'Outside Shop',
        region: 'SG',
        credentialStatus: 'authorized',
        runtimeProfileStatus: 'ready',
        currency: 'SGD',
        warehouseId: '200000000000000004',
        warehouseCandidates: [],
      },
    ],
  });
  const byCode = Object.fromEntries(
    result.rows.map((row) => [row.storeCode, row]),
  );
  assert.equal(result.totalStores, 4);
  assert.equal(result.authorizedInScope, 2);
  assert.equal(result.requiredStores, 3);
  assert.equal(result.requiredAuthorizedStores, 2);
  assert.equal(result.authorizationComplete, false);
  assert.equal(result.operationalReady, false);
  assert.equal(result.optionalUnconfiguredStores, 1);
  assert.equal(result.readyStores, 1);
  assert.equal(result.pendingStores, 2);
  assert.equal(byCode.READY0001.status, 'ready');
  assert.equal(byCode.PENDING001.status, 'warehouse_decision_required');
  assert.equal(byCode.PENDING001.candidateWarehouseCount, 2);
  assert.equal(
    byCode.PENDING001.defaultCandidateWarehouseId,
    '200000000000000002',
  );
  assert.equal(byCode.PENDING001.warehouseId, null);
  assert.equal(byCode.MISSING01.status, 'outside_required_scope');
  assert.equal(byCode.MISSING01.nextAction, 'not_required');
  assert.equal(byCode.REVOKED01.status, 'credential_unavailable');
  const imageTool = result.tools.find(
    (tool) => tool.toolName === 'tiktok.product.image.upload',
  );
  const createTool = result.tools.find(
    (tool) => tool.toolName === 'tiktok.product.create',
  );
  assert.equal(imageTool.readyStores, 2);
  assert.equal(imageTool.warehouseDependent, false);
  assert.equal(createTool.readyStores, 1);
  assert.equal(createTool.warehouseDependent, true);
  assert.equal(result.outOfScopeAuthorizedCount, 1);
  assert.equal(result.outOfScope[0].storeCode, 'OUTSIDE001');
  assert.equal(result.externalWrites, 0);
});

test('listing readiness rejects duplicate shop codes', () => {
  const profile = {
    shopId: '100000000000000001',
    shopCode: 'READY0001',
    region: 'SG',
    credentialStatus: 'authorized',
    runtimeProfileStatus: 'ready',
  };
  assert.throws(
    () => buildListingRuntimeReadiness({
      storeScope: SCOPE,
      profiles: [profile, profile],
    }),
    /duplicate shop code/u,
  );
});
