import {
  sha256Json,
  WORKFLOW_REQUEST_SCHEMA_VERSION,
} from './catalog.mjs';

const SHA256 = /^[0-9a-f]{64}$/;
const SHOP_CODE = /^[A-Z0-9_-]{3,64}$/;
const ITEM_INDEX = /^\d{1,6}$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedText(value, maximum, code) {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > maximum
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)
  ) {
    throw new Error(code);
  }
  return value;
}

function imageNames(value) {
  const names = String(value ?? '')
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .filter(Boolean);
  if (names.length === 0 || names.length > 20) {
    throw new Error('LISTING_INTAKE_IMAGES_INVALID');
  }
  return names;
}

function copyManifestMap(copyManifest) {
  if (
    !plainObject(copyManifest)
    || copyManifest.schema_version !== 'workflow-listing-copy-manifest.v1'
    || !Array.isArray(copyManifest.items)
  ) {
    throw new Error('LISTING_INTAKE_COPY_MANIFEST_INVALID');
  }
  const map = new Map();
  for (const item of copyManifest.items) {
    const index = Number(item?.index);
    if (
      !Number.isSafeInteger(index)
      || index < 0
      || map.has(index)
      || typeof item?.category_id !== 'string'
      || !/^\d{1,30}$/.test(item.category_id)
      || !plainObject(item.copy)
    ) {
      throw new Error('LISTING_INTAKE_COPY_ITEM_INVALID');
    }
    map.set(index, {
      categoryId: item.category_id,
      title: checkedText(
        item.copy.title,
        255,
        'LISTING_INTAKE_COPY_TITLE_INVALID',
      ),
      description: checkedText(
        item.copy.description,
        10_000,
        'LISTING_INTAKE_COPY_DESCRIPTION_INVALID',
      ),
    });
  }
  return map;
}

function artifactMap(resultDocument) {
  if (!Array.isArray(resultDocument.image_artifacts)) {
    throw new Error('LISTING_INTAKE_ARTIFACTS_INVALID');
  }
  const byName = new Map();
  resultDocument.image_artifacts.forEach((artifact) => {
    if (
      !plainObject(artifact)
      || typeof artifact.name !== 'string'
      || !artifact.name
      || typeof artifact.path !== 'string'
      || !artifact.path
      || artifact.path.includes('..')
      || artifact.path.includes('\\')
      || typeof artifact.sha256 !== 'string'
      || !SHA256.test(artifact.sha256)
      || !Number.isSafeInteger(artifact.bytes)
      || artifact.bytes < 1
      || byName.has(artifact.name)
    ) {
      throw new Error('LISTING_INTAKE_ARTIFACT_INVALID');
    }
    byName.set(artifact.name, artifact);
  });
  return byName;
}

export function buildListingBatchManifest({
  batchId,
  planRun,
  resultDocument,
  copyManifest,
  shopProfiles,
}) {
  if (
    !plainObject(planRun)
    || planRun.workflowCode !== 'auto_listing'
    || typeof planRun.runId !== 'string'
    || typeof planRun.runDirectory !== 'string'
    || typeof planRun.inputSha256 !== 'string'
    || !SHA256.test(planRun.inputSha256)
  ) {
    throw new Error('LISTING_INTAKE_PLAN_RUN_INVALID');
  }
  if (
    !plainObject(resultDocument)
    || resultDocument.command !== 'listing.plan'
    || resultDocument.workflow_code !== 'auto_listing'
    || resultDocument.external_writes !== 0
    || resultDocument.execution_authority !== 'none'
    || !Array.isArray(resultDocument.products)
    || resultDocument.products.length === 0
    || !plainObject(shopProfiles)
  ) {
    throw new Error('LISTING_INTAKE_PLAN_RESULT_INVALID');
  }
  const copies = copyManifestMap(copyManifest);
  const artifacts = artifactMap(resultDocument);
  const products = resultDocument.products.map((record, index) => {
    if (!plainObject(record)) {
      throw new Error('LISTING_INTAKE_PRODUCT_INVALID');
    }
    const shopCode = String(record['Shop Code'] ?? '');
    const profile = shopProfiles[shopCode];
    const copy = copies.get(index);
    if (
      !SHOP_CODE.test(shopCode)
      || !plainObject(profile)
      || typeof profile.currency !== 'string'
      || !/^[A-Z]{3}$/.test(profile.currency)
      || typeof profile.warehouse_id !== 'string'
      || !/^\d{1,30}$/.test(profile.warehouse_id)
    ) {
      throw new Error('LISTING_INTAKE_SHOP_PROFILE_INVALID');
    }
    if (!copy) throw new Error(`LISTING_INTAKE_COPY_MISSING:${index}`);
    const productName = checkedText(
      record['商品名称'],
      255,
      'LISTING_INTAKE_PRODUCT_NAME_INVALID',
    );
    const skuLines = checkedText(
      record['SKU与价格'],
      10_000,
      'LISTING_INTAKE_SKU_LINES_INVALID',
    );
    const stockLines = String(record['库存'] ?? '');
    if (stockLines.length > 10_000) {
      throw new Error('LISTING_INTAKE_STOCK_LINES_INVALID');
    }
    const requestedImageNames = imageNames(record['图片']);
    const usableImageNames = [...new Set(requestedImageNames.filter(
      (name) => artifacts.has(name),
    ))];
    if (usableImageNames.length === 0) {
      throw new Error(`LISTING_INTAKE_IMAGE_MISSING:${index}:0`);
    }
    const images = usableImageNames.map((name, imageIndex) => {
      const artifact = artifacts.get(name);
      return {
        imageIndex,
        name,
        relativePath: `${planRun.runId}/${artifact.path}`,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
        useCase: 'MAIN_IMAGE',
      };
    });
    return {
      index,
      shopCode,
      productName,
      skuPriceLines: skuLines,
      stockLines,
      remark: typeof record['备注'] === 'string' ? record['备注'] : '',
      brandId: String(record['品牌ID'] ?? '0') || '0',
      categoryId: copy.categoryId,
      copy: {
        title: copy.title,
        description: copy.description,
      },
      images,
    };
  });
  const manifestCore = {
    schemaVersion: 'listing-intake-batch.v1',
    batchId,
    inputSha256: planRun.inputSha256,
    planRunId: planRun.runId,
    planRunDirectory: planRun.runDirectory,
    planResultSha256: planRun.resultSha256,
    ruleVersion: planRun.ruleVersion,
    ruleSha256: planRun.ruleSha256,
    shopProfiles: Object.fromEntries(products.map((item) => [
      item.shopCode,
      {
        currency: shopProfiles[item.shopCode].currency,
        warehouse_id: shopProfiles[item.shopCode].warehouse_id,
      },
    ])),
    products,
  };
  return {
    ...manifestCore,
    manifestSha256: sha256Json(manifestCore),
  };
}

export function createListingImageUploadRequests(manifest) {
  if (
    !plainObject(manifest)
    || manifest.schemaVersion !== 'listing-intake-batch.v1'
  ) {
    throw new Error('LISTING_INTAKE_MANIFEST_INVALID');
  }
  const requests = [];
  for (const product of manifest.products) {
    for (const image of product.images) {
      const toolPlan = {
        storeCode: product.shopCode,
        imageUpload: {
          relativePath: image.relativePath,
          sha256: image.sha256,
          bytes: image.bytes,
          fileName: image.name,
          useCase: image.useCase,
        },
      };
      const plan = {
        toolName: 'tiktok.product.image.upload',
        toolPlan,
      };
      const payload = {
        batch_id: manifest.batchId,
        item_index: product.index,
        image_index: image.imageIndex,
        image_name: image.name,
        image_sha256: image.sha256,
        use_case: image.useCase,
      };
      const source = {
        kind: 'excel',
        source_ref: `excel:${manifest.inputSha256}:batch:${manifest.batchId}:item:${product.index}:image:${image.imageIndex}`,
        row_sha256: sha256Json({ plan, payload }),
        mapping_version: 'listing-intake-v1',
      };
      const request = {
        schema_version: WORKFLOW_REQUEST_SCHEMA_VERSION,
        workflow_code: 'auto_listing',
        node_code: 'listing.image.upload',
        source,
        rule_version: manifest.ruleVersion,
        shop_code: product.shopCode,
        payload,
        idempotency_key: sha256Json({
          workflow_code: 'auto_listing',
          node_code: 'listing.image.upload',
          shop_code: product.shopCode,
          rule_version: manifest.ruleVersion,
          payload,
        }),
      };
      requests.push({
        imageKey: `${product.index}:${image.imageIndex}`,
        request,
        plan,
      });
    }
  }
  return requests;
}

export function buildListingPayloadInput(manifest, uploadedByKey) {
  if (!(uploadedByKey instanceof Map)) {
    throw new Error('LISTING_INTAKE_UPLOAD_MAP_INVALID');
  }
  const products = manifest.products.map((product) => {
    const uploadedImages = product.images.map((image) => {
      const uploaded = uploadedByKey.get(
        `${product.index}:${image.imageIndex}`,
      );
      if (
        !plainObject(uploaded)
        || typeof uploaded.uri !== 'string'
        || !uploaded.uri
      ) {
        throw new Error(
          `LISTING_INTAKE_UPLOAD_MISSING:${product.index}:${image.imageIndex}`,
        );
      }
      return {
        uri: uploaded.uri,
        url: typeof uploaded.url === 'string' ? uploaded.url : '',
        name: typeof uploaded.name === 'string'
          ? uploaded.name
          : image.name,
      };
    });
    return {
      index: product.index,
      shop_code: product.shopCode,
      product_name: product.productName,
      sku_price_lines: product.skuPriceLines,
      stock_lines: product.stockLines,
      remark: product.remark,
      brand_id: product.brandId,
      category_id: product.categoryId,
      copy: product.copy,
      uploaded_images: uploadedImages,
    };
  });
  return {
    schema_version: 'workflow-listing-payload-request.v1',
    shop_profiles: manifest.shopProfiles,
    products,
  };
}

export function createListingDraftRequests({
  manifest,
  plans,
  ruleVersion,
}) {
  if (!Array.isArray(plans) || plans.length !== manifest.products.length) {
    throw new Error('LISTING_INTAKE_DRAFT_PLANS_INVALID');
  }
  return plans.map((item) => {
    const product = manifest.products.find(
      (candidate) => candidate.index === item.index,
    );
    if (!product) {
      throw new Error('LISTING_INTAKE_DRAFT_PLAN_PRODUCT_MISSING');
    }
    const payload = {
      batch_id: manifest.batchId,
      item_index: product.index,
      shop_code: product.shopCode,
      product_name: product.productName,
    };
    const source = {
      kind: 'excel',
      source_ref: `excel:${manifest.inputSha256}:batch:${manifest.batchId}:item:${product.index}:draft`,
      row_sha256: sha256Json({
        plan: item.plan,
        payload,
      }),
      mapping_version: 'listing-intake-v1',
    };
    return {
      index: product.index,
      request: {
        schema_version: WORKFLOW_REQUEST_SCHEMA_VERSION,
        workflow_code: 'auto_listing',
        node_code: 'listing.product.draft.create',
        source,
        rule_version: ruleVersion,
        shop_code: product.shopCode,
        payload,
        idempotency_key: sha256Json({
          workflow_code: 'auto_listing',
          node_code: 'listing.product.draft.create',
          shop_code: product.shopCode,
          rule_version: ruleVersion,
          payload,
        }),
      },
      plan: item.plan,
    };
  });
}
