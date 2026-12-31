import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildListingBatchManifest,
  buildListingPayloadInput,
  createListingDraftRequests,
  createListingImageUploadRequests,
} from '../workflow-platform/listing-intake.mjs';

const RUN = {
  workflowCode: 'auto_listing',
  runId: '00000000-0000-4000-8000-000000000555',
  runDirectory: 'D:/runtime/run-555',
  inputSha256: 'a'.repeat(64),
  resultSha256: 'b'.repeat(64),
  ruleVersion: 'legacy-listing-20261217',
  ruleSha256: 'c'.repeat(64),
};

function document() {
  return {
    command: 'listing.plan',
    workflow_code: 'auto_listing',
    external_writes: 0,
    execution_authority: 'none',
    products: [{
      'Shop Code': 'CNSGCBCPLLCV',
      商品名称: 'Listing Intake Product',
      图片: 'main.png',
      'SKU与价格': 'SKU-INTAKE-001:19.90',
      库存: '8',
      品牌ID: '0',
      备注: '',
    }],
    image_artifacts: [{
      path: 'input/images/main.png',
      name: 'main.png',
      bytes: 128,
      sha256: 'd'.repeat(64),
    }],
  };
}

function copies() {
  return {
    schema_version: 'workflow-listing-copy-manifest.v1',
    items: [{
      index: 0,
      category_id: '601611',
      copy: {
        title: 'Listing Intake Product',
        description: '<p>Generated copy supplied separately.</p>',
      },
    }],
  };
}

function manifest() {
  return buildListingBatchManifest({
    batchId: '00000000-0000-4000-8000-000000000556',
    planRun: RUN,
    resultDocument: document(),
    copyManifest: copies(),
    shopProfiles: {
      CNSGCBCPLLCV: {
        currency: 'SGD',
        warehouse_id: '7307509393498326785',
      },
    },
  });
}

test('listing intake freezes exact image, payload and draft requests without external writes', () => {
  const batch = manifest();
  assert.equal(batch.products.length, 1);
  assert.equal(batch.products[0].images[0].relativePath, `${RUN.runId}/input/images/main.png`);
  const imageRequests = createListingImageUploadRequests(batch);
  assert.equal(imageRequests.length, 1);
  assert.equal(
    imageRequests[0].request.node_code,
    'listing.image.upload',
  );
  assert.equal(
    imageRequests[0].plan.toolName,
    'tiktok.product.image.upload',
  );
  assert.equal(
    imageRequests[0].plan.toolPlan.imageUpload.sha256,
    'd'.repeat(64),
  );

  const payloadInput = buildListingPayloadInput(
    batch,
    new Map([[
      '0:0',
      {
        uri: 'tos://workflow/main.png',
        url: 'https://cdn.example.invalid/main.png',
        name: 'main.png',
      },
    ]]),
  );
  assert.equal(payloadInput.products[0].shop_code, 'CNSGCBCPLLCV');
  assert.equal(payloadInput.products[0].copy.title, 'Listing Intake Product');
  assert.equal(payloadInput.products[0].uploaded_images[0].uri, 'tos://workflow/main.png');
  assert.deepEqual(payloadInput.shop_profiles, {
    CNSGCBCPLLCV: {
      currency: 'SGD',
      warehouse_id: '7307509393498326785',
    },
  });

  const drafts = createListingDraftRequests({
    manifest: batch,
    plans: [{
      index: 0,
      plan: {
        toolName: 'tiktok.product.create',
        toolPlan: {
          storeCode: 'CNSGCBCPLLCV',
          body: {},
        },
        reservationOwner: `sku-reservation:${batch.batchId}:0`,
      },
    }],
    ruleVersion: 'legacy-listing-20261217',
  });
  assert.equal(drafts.length, 1);
  assert.equal(
    drafts[0].request.node_code,
    'listing.product.draft.create',
  );
  assert.equal(drafts[0].request.shop_code, 'CNSGCBCPLLCV');
});

test('listing intake fails closed when generated copy or uploaded image is missing', () => {
  assert.throws(
    () => buildListingBatchManifest({
      batchId: '00000000-0000-4000-8000-000000000556',
      planRun: RUN,
      resultDocument: document(),
      copyManifest: {
        schema_version: 'workflow-listing-copy-manifest.v1',
        items: [],
      },
      shopProfiles: {
        CNSGCBCPLLCV: {
          currency: 'SGD',
          warehouse_id: '7307509393498326785',
        },
      },
    }),
    /LISTING_INTAKE_COPY_MISSING/u,
  );
  assert.throws(
    () => buildListingPayloadInput(manifest(), new Map()),
    /LISTING_INTAKE_UPLOAD_MISSING/u,
  );
});
