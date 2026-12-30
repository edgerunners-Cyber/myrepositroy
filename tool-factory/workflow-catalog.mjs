import crypto from 'node:crypto';
import {
  LEGACY_LISTING_STORE_SCOPE,
  LEGACY_TAP_STORE_SCOPE,
  validateLegacyListingStoreScope,
  validateLegacyTapStoreScope,
} from './legacy-listing-store-scope.mjs';

export const WORKFLOW_CATALOG_SCHEMA_VERSION =
  'tool-workflow-catalog.v1';
export const WORKFLOW_CATALOG_VERSION = '2026-12-30.5';

const CODE = /^[a-z][a-z0-9_.-]{2,79}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,6}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_TEXT = /^(?!.*(?:token|secret|password|authorization|credential|bearer|cookie|https?:\/\/|mailto:|@)).{1,500}$/i;

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Json(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value))
    .digest('hex');
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeText(value) {
  return typeof value === 'string' && SAFE_TEXT.test(value);
}

function validateOfficialBinding(document, atom, errors, label) {
  if (!plainObject(document)) {
    errors.push(`${label}: official binding must be an object`);
    return;
  }
  if (
    typeof document.document_id !== 'string'
    || !/^[0-9a-f]{24}$/i.test(document.document_id)
    || !safeText(document.document_path)
  ) {
    errors.push(`${label}: official document identity invalid`);
  }
  if (
    typeof document.document_file !== 'string'
    || !document.document_file.startsWith('references/api-docs-v2/by-id/')
    || !document.document_file.endsWith('.json')
    || document.document_file.includes('..')
  ) {
    errors.push(`${label}: official document file invalid`);
  }
  if (
    !Number.isSafeInteger(document.catalog_content_bytes)
    || document.catalog_content_bytes < 0
  ) {
    errors.push(`${label}: official document size invalid`);
  }
  if (atom.contract_status === 'official_document_present') {
    if (
      document.catalog_content_bytes < 1
      || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(atom.official_method)
      || typeof atom.official_path_template !== 'string'
      || !atom.official_path_template.startsWith('/')
      || atom.official_path_template.includes('?')
      || atom.official_path_template.includes('://')
    ) {
      errors.push(`${label}: present official contract cannot be executable`);
    }
  }
  if (
    atom.contract_status === 'official_catalog_stub'
    && document.catalog_content_bytes !== 0
  ) {
    errors.push(`${label}: catalog stub must have zero cached content bytes`);
  }
}

function validateAtom(atom, index, workflow, errors) {
  const label = `${workflow.workflow_code}.atoms[${index}]`;
  if (!plainObject(atom)) {
    errors.push(`${label}: atom must be an object`);
    return;
  }
  if (
    typeof atom.tool_name !== 'string'
    || !TOOL_NAME.test(atom.tool_name)
    || !safeText(atom.display_name)
    || !['tiktok', 'boostware'].includes(atom.domain)
    || !['read', 'external_write'].includes(atom.capability_class)
    || !['proposed', 'blocked'].includes(atom.factory_registration)
    || ![
      'official_document_present',
      'official_catalog_stub',
      'handler_unverified',
    ].includes(atom.contract_status)
    || !['not_bound', 'bound_unverified', 'bound_verified'].includes(
      atom.handler_status,
    )
  ) {
    errors.push(`${label}: binding invalid`);
  }
  if (
    atom.capability_class === 'external_write'
    && (
      atom.requires_approval !== true
      || atom.maximum_attempts !== 1
    )
  ) {
    errors.push(`${label}: external write requires approval and one attempt`);
  }
  if (
    atom.capability_class === 'read'
    && (
      atom.requires_approval !== false
      || atom.maximum_attempts !== 1
    )
  ) {
    errors.push(`${label}: read atom boundary invalid`);
  }
  if (
    !Array.isArray(atom.depends_on)
    || atom.depends_on.some(
      (dependency) => (
        typeof dependency !== 'string'
        || !TOOL_NAME.test(dependency)
      ),
    )
  ) {
    errors.push(`${label}: dependencies invalid`);
  }
  if (
    atom.handler_status === 'not_bound'
    && atom.handler_ref !== null
  ) {
    errors.push(`${label}: unbound handler cannot have a reference`);
  }
  if (
    atom.handler_status !== 'not_bound'
    && !safeText(atom.handler_ref)
  ) {
    errors.push(`${label}: bound handler reference invalid`);
  }
  if (
    !Array.isArray(atom.integration_blockers)
    || atom.integration_blockers.some(
      (blocker) => (
        typeof blocker !== 'string'
        || !CODE.test(blocker)
      ),
    )
  ) {
    errors.push(`${label}: integration blockers invalid`);
  }
  if (
    atom.handler_status === 'bound_verified'
    && atom.contract_status !== 'official_document_present'
  ) {
    errors.push(`${label}: verified handler requires present official contract`);
  }
  if (
    atom.factory_registration === 'proposed'
    && atom.contract_status !== 'official_document_present'
  ) {
    errors.push(`${label}: proposed atom requires present official contract`);
  }
  if (
    atom.handler_status === 'bound_verified'
    && atom.factory_registration !== 'proposed'
  ) {
    errors.push(`${label}: verified binding must remain proposed until promotion`);
  }
  validateOfficialBinding(atom.official, atom, errors, label);
  if (
    !plainObject(atom.readback)
    || !['not_bound', 'verified'].includes(atom.readback.status)
  ) {
    errors.push(`${label}: readback state invalid`);
  }
  if (
    !Array.isArray(atom.sensitive_outputs)
    || atom.sensitive_outputs.some((field) => typeof field !== 'string')
  ) {
    errors.push(`${label}: sensitive outputs invalid`);
  }
}

export function validateWorkflowCatalog(catalog) {
  const errors = [];
  if (!plainObject(catalog)) return ['catalog must be an object'];
  if (catalog.schema_version !== WORKFLOW_CATALOG_SCHEMA_VERSION) {
    errors.push('schema_version invalid');
  }
  if (
    typeof catalog.catalog_version !== 'string'
    || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(catalog.catalog_version)
  ) {
    errors.push('catalog_version invalid');
  }
  if (
    !plainObject(catalog.boundaries)
    || catalog.boundaries.factoryExecutesWorkflow !== false
    || catalog.boundaries.workflowOrchestrationAllowed !== false
    || catalog.boundaries.externalWritesByInspector !== 0
    || catalog.boundaries.legacyCodeCopied !== false
  ) {
    errors.push('catalog boundaries invalid');
  }
  if (!Array.isArray(catalog.workflows) || catalog.workflows.length === 0) {
    errors.push('workflows invalid');
    return errors;
  }
  const workflowCodes = new Set();
  for (const workflow of catalog.workflows) {
    const label = workflow?.workflow_code ?? 'workflow';
    if (
      !plainObject(workflow)
      || typeof workflow.workflow_code !== 'string'
      || !CODE.test(workflow.workflow_code)
      || workflowCodes.has(workflow.workflow_code)
      || !safeText(workflow.display_name)
      || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(
        workflow.manifest_version,
      )
      || !['not_bound', 'bound_unverified', 'bound_verified'].includes(
        workflow.source_binding_status,
      )
      || typeof workflow.source_project_ref !== 'string'
      || !safeText(workflow.source_project_ref)
      || !Array.isArray(workflow.atoms)
      || workflow.atoms.length === 0
      || !Array.isArray(workflow.non_factory_steps)
    ) {
      errors.push(`${label}: workflow invalid`);
      continue;
    }
    workflowCodes.add(workflow.workflow_code);
    const atomNames = new Set();
    workflow.atoms.forEach((atom, index) => {
      validateAtom(atom, index, workflow, errors);
      if (atomNames.has(atom?.tool_name)) {
        errors.push(`${label}: duplicate atom ${atom?.tool_name}`);
      }
      atomNames.add(atom?.tool_name);
    });
    for (const atom of workflow.atoms) {
      if (
        workflow.source_binding_status === 'not_bound'
        && atom.handler_status !== 'not_bound'
      ) {
        errors.push(`${label}: unbound workflow cannot claim handler binding`);
      }
      if (
        workflow.source_binding_status !== 'not_bound'
        && workflow.source_project_ref === 'unavailable-in-current-workspace'
      ) {
        errors.push(`${label}: bound workflow requires a source project reference`);
      }
      for (const dependency of atom.depends_on ?? []) {
        if (!atomNames.has(dependency) || dependency === atom.tool_name) {
          errors.push(`${label}: invalid dependency ${dependency}`);
        }
      }
    }
    if (
      workflow.workflow_code === 'auto_listing'
      && (
        !workflow.store_scope
        || validateLegacyListingStoreScope(workflow.store_scope).length > 0
      )
    ) {
      errors.push(`${label}: approved listing store scope invalid`);
    }
    if (
      workflow.workflow_code === 'tap_link_export'
      && (
        !workflow.store_scope
        || validateLegacyTapStoreScope(workflow.store_scope).length > 0
      )
    ) {
      errors.push(`${label}: approved TAP store scope invalid`);
    }
  }
  return errors;
}

export function validateWorkflowManifest(manifest) {
  return validateWorkflowCatalog({
    schema_version: WORKFLOW_CATALOG_SCHEMA_VERSION,
    catalog_version: WORKFLOW_CATALOG_VERSION,
    boundaries: {
      factoryExecutesWorkflow: false,
      workflowOrchestrationAllowed: false,
      externalWritesByInspector: 0,
      legacyCodeCopied: false,
    },
    workflows: [manifest],
  });
}

function official(
  documentId,
  title,
  method,
  pathTemplate,
  contentBytes,
) {
  return {
    document_id: documentId,
    title,
    document_path: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/g, ''),
    document_file: `references/api-docs-v2/by-id/${documentId}.json`,
    method,
    path_template: pathTemplate,
    catalog_content_bytes: contentBytes,
  };
}

function atom({
  toolName,
  displayName,
  capabilityClass,
  registration,
  contractStatus,
  officialDocument,
  method,
  pathTemplate,
  dependsOn = [],
  sensitiveOutputs = [],
  handlerStatus = 'not_bound',
  handlerRef = null,
  integrationBlockers = [],
}) {
  return {
    tool_name: toolName,
    display_name: displayName,
    domain: 'tiktok',
    capability_class: capabilityClass,
    requires_approval: capabilityClass === 'external_write',
    maximum_attempts: 1,
    factory_registration: registration,
    contract_status: contractStatus,
    handler_status: handlerStatus,
    handler_ref: handlerRef,
    integration_blockers: integrationBlockers,
    official_method: method,
    official_path_template: pathTemplate,
    official: officialDocument,
    depends_on: dependsOn,
    readback: { status: 'not_bound' },
    sensitive_outputs: sensitiveOutputs,
  };
}

const autoListingManifest = {
  workflow_code: 'auto_listing',
  display_name: '自动化上架',
  manifest_version: '2026-12-30.5',
  source_binding_status: 'bound_unverified',
  source_project_ref:
    'tiktok-shop-workflow-imports/TikTokShop-智能上架引擎-20261217/TikTokShop-上架流程包',
  orchestration_owner: 'business_platform',
  store_scope: LEGACY_LISTING_STORE_SCOPE,
  atoms: [
    atom({
      toolName: 'tiktok.product.image.upload',
      displayName: 'Upload Product Image',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '6509df95defece02be598a22',
        'Upload Product Image',
        'POST',
        '/product/202309/images/upload',
        6436,
      ),
      method: 'POST',
      pathTemplate: '/product/202309/images/upload',
      sensitiveOutputs: ['uri'],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:api_multipart_image',
      integrationBlockers: [
        'legacy_network_retry_three',
        'local_image_preprocessing_outside_factory',
        'official_readback_not_bound',
      ],
    }),
    atom({
      toolName: 'tiktok.product.create',
      displayName: 'Create Product',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '6502fc8da57708028b42b18a',
        'Create Product',
        'POST',
        '/product/202309/products',
        70674,
      ),
      method: 'POST',
      pathTemplate: '/product/202309/products',
      dependsOn: ['tiktok.product.image.upload'],
      sensitiveOutputs: ['product_id'],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:main:create_product',
      integrationBlockers: [
        'legacy_network_retry_three',
        'create_must_default_to_draft',
        'generated_content_is_separate_input',
      ],
    }),
    atom({
      toolName: 'tiktok.product.partial_edit',
      displayName: 'Partial Edit Product',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '68f597ee1e45470499ff10f0',
        'Partial Edit Product',
        'POST',
        '/product/202509/products/{product_id}/partial_edit',
        75063,
      ),
      method: 'POST',
      pathTemplate: '/product/202509/products/{product_id}/partial_edit',
      sensitiveOutputs: [],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:edit_product',
      integrationBlockers: [
        'legacy_network_retry_three',
        'partial_field_allowlist_not_bound',
        'official_readback_not_bound',
      ],
    }),
    atom({
      toolName: 'tiktok.product.price.update',
      displayName: 'Update Price',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '650307de5a12ff0294eac8b0',
        'Update Price',
        'POST',
        '/product/202309/products/{product_id}/prices/update',
        10409,
      ),
      method: 'POST',
      pathTemplate: '/product/202309/products/{product_id}/prices/update',
      sensitiveOutputs: [],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:update_price',
      integrationBlockers: [
        'legacy_network_retry_three',
        'price_currency_plan_required',
        'official_readback_not_bound',
      ],
    }),
    atom({
      toolName: 'tiktok.product.inventory.update',
      displayName: 'Update Inventory',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '6503068fc20ad60284b38858',
        'Update Inventory',
        'POST',
        '/product/202309/products/{product_id}/inventory/update',
        15295,
      ),
      method: 'POST',
      pathTemplate: '/product/202309/products/{product_id}/inventory/update',
      sensitiveOutputs: [],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:update_stock',
      integrationBlockers: [
        'legacy_network_retry_three',
        'warehouse_inventory_authority_required',
        'official_readback_not_bound',
      ],
    }),
    atom({
      toolName: 'tiktok.product.activate',
      displayName: 'Activate Products',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '650306ff5a12ff0294eab4a9',
        'Activate Products',
        'POST',
        '/product/202309/products/activate',
        6329,
      ),
      method: 'POST',
      pathTemplate: '/product/202309/products/activate',
      dependsOn: ['tiktok.product.create'],
      sensitiveOutputs: [],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:activate_products',
      integrationBlockers: [
        'legacy_network_retry_three',
        'single_product_plan_required',
        'official_readback_not_bound',
      ],
    }),
    atom({
      toolName: 'tiktok.product.deactivate',
      displayName: 'Deactivate Products',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '6509de450fcef602bf1d087c',
        'Deactivate Products',
        'POST',
        '/product/202309/products/deactivate',
        5952,
      ),
      method: 'POST',
      pathTemplate: '/product/202309/products/deactivate',
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:deactivate_products',
      integrationBlockers: [
        'legacy_network_retry_three',
        'single_product_plan_required',
        'official_readback_not_bound',
      ],
    }),
    atom({
      toolName: 'tiktok.product.delete',
      displayName: 'Delete Products',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '6503079ebb2a4d028d515acf',
        'Delete Products',
        'DELETE',
        '/product/202309/products',
        5153,
      ),
      method: 'DELETE',
      pathTemplate: '/product/202309/products',
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-自动上架.py:delete_products',
      integrationBlockers: [
        'legacy_network_retry_three',
        'single_product_plan_required',
        'deleted_product_readback_strategy_required',
      ],
    }),
  ],
  non_factory_steps: [
    {
      step: 'product_listing_check',
      owner: 'business_platform_precheck',
      official: official(
        '650a0ee8f1fd3102b91c6493',
        'Check Product Listing',
        'POST',
        '/product/202309/products/listing_check',
        54506,
      ),
      reason: 'Workflow validation belongs to exact-plan preparation; the factory does not run orchestration.',
    },
    {
      step: 'table_file_inbound',
      owner: 'file_input_connector',
      required: true,
      source_ref: 'feishu-bitable-自动同步.py:read_source,merge_by_product',
      reason: 'The listing source is an uploaded Excel/CSV table. Reuse only the pure table parsing and product merging logic; no Feishu read or write is required.',
    },
    {
      step: 'optional_status_projection',
      owner: 'projection_outbox',
      required: false,
      source_ref: 'tiktokshop-自动上架.py:write_back_bitable',
      reason: 'If a Feishu status board is enabled, product IDs and plan results project one way through an idempotent outbox. It is never the input source of truth and never clears all records.',
    },
  ],
  forbidden_legacy_patterns: [
    'clear_entire_feishu_table_before_import',
    'store_oauth_tokens_in_feishu_bitable',
    'require_feishu_bitable_as_listing_source',
    'retry_product_writes_three_times',
    'run_listing_and_activation_as_one_unapproved_script',
  ],
};

const tapManifest = {
  workflow_code: 'tap_link_export',
  display_name: 'TAP 链接自动导出',
  manifest_version: '2026-12-30.3',
  source_binding_status: 'bound_unverified',
  source_project_ref:
    'tiktok-shop-workflow-imports/TAP佣金链接-迁移包-20261218/TAP佣金链接-迁移包-20261218',
  orchestration_owner: 'business_platform',
  store_scope: LEGACY_TAP_STORE_SCOPE,
  atoms: [
    atom({
      toolName: 'tiktok.affiliate_partner.campaign_product_link.generate',
      displayName: 'Generate Affiliate Partner Campaign Product Link',
      capabilityClass: 'external_write',
      registration: 'proposed',
      contractStatus: 'official_document_present',
      officialDocument: official(
        '66727bd077604602e54ba210',
        'Generate Affiliate Partner Campaign Product Link',
        'POST',
        '/affiliate_partner/202405/campaigns/{campaign_id}/products/{product_id}/promotion_link/generate',
        5249,
      ),
      method: 'POST',
      pathTemplate: '/affiliate_partner/202405/campaigns/{campaign_id}/products/{product_id}/promotion_link/generate',
      sensitiveOutputs: ['product_promotion_link'],
      handlerStatus: 'bound_unverified',
      handlerRef: 'tiktokshop-佣金链接.py:generate_one',
      integrationBlockers: [
        'legacy_multi_cipher_attempts',
        'legacy_threadpool_concurrency',
        'feishu_token_registry_must_be_removed',
        'store_campaign_cipher_profiles_pending',
        'official_readback_not_bound',
      ],
    }),
  ],
  non_factory_steps: [
    {
      step: 'local_tap_link_export',
      owner: 'local_artifact_tool',
      reason: 'CSV/XLSX artifacts generated locally after the official response are local products, not external-write tools.',
    },
    {
      step: 'feishu_tap_column_readback',
      owner: 'feishu_connector',
      source_ref: 'tap-回填飞书.py:main',
      reason: 'Feishu is the internal input/output surface; pid mapping and tap-column writeback run outside the factory.',
    },
  ],
  forbidden_legacy_patterns: [
    'store_tap_tokens_in_feishu_bitable',
    'try_multiple_ciphers_for_one_generate_plan',
    'generate_one_link_in_parallel_without_per_item_plans',
    'call_lark_cli_as_personal_user_for_production_sync',
  ],
};

const content = {
  schema_version: WORKFLOW_CATALOG_SCHEMA_VERSION,
  catalog_version: WORKFLOW_CATALOG_VERSION,
  boundaries: {
    factoryExecutesWorkflow: false,
    workflowOrchestrationAllowed: false,
    externalWritesByInspector: 0,
    legacyCodeCopied: false,
  },
  workflows: [autoListingManifest, tapManifest],
};

const validationErrors = validateWorkflowCatalog(content);
if (validationErrors.length > 0) {
  throw new Error(`workflow catalog invalid: ${validationErrors.join('; ')}`);
}
if (content.workflows.some((workflow) => (
  workflow.source_binding_status !== 'bound_unverified'
  || workflow.source_project_ref === 'unavailable-in-current-workspace'
))) {
  throw new Error('built-in workflow source binding invalid');
}

export const WORKFLOW_CATALOG = deepFreeze({
  ...content,
  workflows: content.workflows.map((workflow) => ({
    ...workflow,
    manifest_sha256: sha256Json(workflow),
  })),
  catalog_sha256: sha256Json(content),
});

export function workflowCatalogSummary(catalog = WORKFLOW_CATALOG) {
  const errors = validateWorkflowCatalog(catalog);
  if (errors.length > 0) {
    throw new Error(`workflow catalog invalid: ${errors.join('; ')}`);
  }
  const atoms = catalog.workflows.flatMap((workflow) => workflow.atoms);
  return {
    catalog_version: catalog.catalog_version,
    catalog_sha256: catalog.catalog_sha256,
    workflow_count: catalog.workflows.length,
    atom_count: atoms.length,
    external_write_atoms: atoms.filter(
      (item) => item.capability_class === 'external_write',
    ).length,
    proposed_atoms: atoms.filter(
      (item) => item.factory_registration === 'proposed',
    ).length,
    blocked_atoms: atoms.filter(
      (item) => item.factory_registration === 'blocked',
    ).length,
    bound_handlers: atoms.filter(
      (item) => item.handler_status !== 'not_bound',
    ).length,
    executable_atoms: 0,
    external_writes_performed: 0,
  };
}

export function workflowManifestSha256(manifest) {
  if (!plainObject(manifest) || !SHA256.test(sha256Json(manifest))) {
    throw new Error('workflow manifest invalid');
  }
  return sha256Json(manifest);
}
