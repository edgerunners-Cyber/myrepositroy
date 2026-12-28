import { pathToFileURL } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  WmsShopWarehouseScopeService,
} from '../lib/wms/shop-warehouse-scope.mjs';

const COMMANDS = new Set([
  'list',
  'available',
  'eligible-sales',
  'propose-sg',
  'propose',
  'approve',
  'reject',
  'retire',
]);
const SHOP_ID = /^\d{1,30}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_CODE = /^[a-z][a-z0-9_]{1,63}$/;

function requiredOption(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`--${name} is required`);
  }
  return value.trim();
}

function optionalOption(options, name) {
  const value = options[name];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`--${name} must be non-empty`);
  }
  return value.trim();
}

function parseEvidenceObject(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('--evidence-json must be valid JSON');
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length === 0
  ) {
    throw new Error('--evidence-json must be a non-empty JSON object');
  }
  return parsed;
}

export function parseManageWmsOptions(argv = []) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) {
    throw new Error(
      'Command must be list, available, eligible-sales, propose-sg, propose, approve, reject or retire',
    );
  }
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!argument.startsWith('--') || argument === '--') {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const equalsIndex = argument.indexOf('=');
    const name = equalsIndex === -1
      ? argument.slice(2)
      : argument.slice(2, equalsIndex);
    if (
      !['shop-id', 'provider-code', 'source-account-id', 'purpose', 'status',
        'only-sellable', 'at', 'limit', 'external-warehouse-id', 'proposed-by',
        'valid-from', 'valid-to', 'evidence-json', 'scope-id', 'reviewed-by']
        .includes(name)
    ) {
      throw new Error(`Unsupported option: --${name}`);
    }
    if (Object.hasOwn(options, name)) {
      throw new Error(`Duplicate option: --${name}`);
    }
    let value;
    if (equalsIndex === -1) {
      value = rest[index + 1];
      index += 1;
    } else {
      value = argument.slice(equalsIndex + 1);
    }
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new Error(`Option requires a value: --${name}`);
    }
    options[name] = value;
  }
  return { command, options };
}

function checkedShopOption(options, { required = false } = {}) {
  const value = required ? requiredOption(options, 'shop-id')
    : optionalOption(options, 'shop-id');
  if (value !== null && !SHOP_ID.test(value)) {
    throw new Error('--shop-id must be a numeric platform shop ID');
  }
  return value;
}

function checkedProviderOption(options) {
  const value = optionalOption(options, 'provider-code') ?? 'boostware';
  if (!PROVIDER_CODE.test(value)) {
    throw new Error('--provider-code is invalid');
  }
  return value;
}

function checkedSourceAccountOption(options) {
  const value = optionalOption(options, 'source-account-id');
  if (value !== null && !UUID.test(value)) {
    throw new Error('--source-account-id must be a UUID');
  }
  return value?.toLowerCase() ?? null;
}

export async function resolveWmsBinding(
  pool,
  options,
  { requireShop = true, requireSource = true } = {},
) {
  const requestedShopId = checkedShopOption(options, { required: false });
  let resolvedShopId = requestedShopId;
  if (requireShop) {
    const result = await pool.query(
      `SELECT shop_id
         FROM meta.authorized_shop
        WHERE region = 'SG'
          AND selected
          AND authorized
          AND ($1::text IS NULL OR shop_id = $1)
        ORDER BY shop_id`,
      [requestedShopId],
    );
    if (result.rowCount === 0) {
      throw new Error('No matching selected authorized SG shop');
    }
    if (result.rowCount !== 1) {
      throw new Error(
        'Multiple selected authorized SG shops; pass --shop-id explicitly',
      );
    }
    resolvedShopId = result.rows[0].shop_id;
  }

  const providerCode = checkedProviderOption(options);
  const requestedSourceAccountId = checkedSourceAccountOption(options);
  let sourceAccountId = requestedSourceAccountId;
  if (requireSource) {
    const result = await pool.query(
      `SELECT source_account_id::text AS source_account_id
         FROM wms.source_account
        WHERE provider_code = $1
          AND enabled = true
          AND ($2::uuid IS NULL OR source_account_id = $2::uuid)
        ORDER BY created_at, source_account_id`,
      [providerCode, requestedSourceAccountId],
    );
    if (result.rowCount === 0) {
      throw new Error(`No matching enabled ${providerCode} source account`);
    }
    if (result.rowCount !== 1) {
      throw new Error(
        'Multiple enabled source accounts; pass --source-account-id explicitly',
      );
    }
    sourceAccountId = result.rows[0].source_account_id;
  }

  return {
    shopId: resolvedShopId,
    providerCode,
    sourceAccountId,
  };
}

async function listAvailableWarehouses({
  pool,
  service,
  shopId,
  providerCode,
  sourceAccountId,
  at,
}) {
  const result = await pool.query(
    `SELECT DISTINCT ON (external_warehouse_id)
            external_warehouse_id,
            native_type,
            native_status,
            record_hash,
            fetched_at
       FROM wms.warehouse_source_record
      WHERE provider_code = $1
        AND source_account_id = $2::uuid
      ORDER BY external_warehouse_id, fetched_at DESC, observation_id DESC`,
    [providerCode, sourceAccountId],
  );
  const scopes = await service.listScopes({
    shopId,
    providerCode,
    sourceAccountId,
    limit: 500,
    at,
  });
  const scopesByWarehouse = new Map();
  for (const scope of scopes) {
    const existing = scopesByWarehouse.get(scope.externalWarehouseId) ?? [];
    existing.push(scope);
    scopesByWarehouse.set(scope.externalWarehouseId, existing);
  }
  return result.rows.map((row) => ({
    externalWarehouseId: row.external_warehouse_id,
    nativeType: row.native_type,
    nativeStatus: row.native_status,
    proposalEligible: row.native_status === 'ACTIVE',
    recordHash: row.record_hash,
    fetchedAt: row.fetched_at instanceof Date
      ? row.fetched_at.toISOString()
      : row.fetched_at,
    scopes: scopesByWarehouse.get(row.external_warehouse_id) ?? [],
  }));
}

function reviewInput(command, options) {
  return {
    scopeId: requiredOption(options, 'scope-id'),
    decision: command,
    reviewedBy: requiredOption(options, 'reviewed-by'),
    evidence: parseEvidenceObject(requiredOption(options, 'evidence-json')),
  };
}

export async function runManageWmsShopScope({
  argv = process.argv.slice(2),
  pool = null,
  service = null,
} = {}) {
  const { command, options } = parseManageWmsOptions(argv);
  const activePool = pool ?? getPool();
  const scopes = service ?? new WmsShopWarehouseScopeService({ pool: activePool });

  if (command === 'list') {
    const onlySellableRaw = options['only-sellable'];
    if (
      onlySellableRaw !== undefined &&
      onlySellableRaw !== 'true' &&
      onlySellableRaw !== 'false'
    ) {
      throw new Error('--only-sellable must be true or false');
    }
    const list = await scopes.listScopes({
      shopId: checkedShopOption(options),
      providerCode: options['provider-code'] === undefined
        ? null
        : checkedProviderOption(options),
      sourceAccountId: checkedSourceAccountOption(options),
      purpose: optionalOption(options, 'purpose'),
      status: optionalOption(options, 'status'),
      onlySellable: onlySellableRaw === 'true',
      at: optionalOption(options, 'at'),
      limit: options.limit ?? 100,
    });
    return { ok: true, count: list.length, scopes: list };
  }

  if (command === 'available') {
    const binding = await resolveWmsBinding(activePool, options);
    const warehouses = await listAvailableWarehouses({
      pool: activePool,
      service: scopes,
      shopId: binding.shopId,
      providerCode: binding.providerCode,
      sourceAccountId: binding.sourceAccountId,
      at: optionalOption(options, 'at'),
    });
    return { ok: true, count: warehouses.length, warehouses };
  }

  if (command === 'eligible-sales') {
    const binding = await resolveWmsBinding(activePool, options);
    const eligible = await scopes.listEligibleSalesScopes({
      shopId: binding.shopId,
      providerCode: binding.providerCode,
      sourceAccountId: binding.sourceAccountId,
      at: optionalOption(options, 'at'),
      limit: options.limit ?? 100,
    });
    return { ok: true, count: eligible.length, scopes: eligible };
  }

  if (command === 'propose-sg') {
    const binding = await resolveWmsBinding(activePool, options);
    const result = await scopes.proposeKnownSgScopes({
      shopId: binding.shopId,
      sourceAccountId: binding.sourceAccountId,
      proposedBy: optionalOption(options, 'proposed-by')
        ?? 'system:formal-proposal',
    });
    return {
      ok: true,
      proposedCount: result.proposed.length,
      skippedCount: result.skipped.length,
      ...result,
    };
  }

  if (command === 'propose') {
    const binding = await resolveWmsBinding(activePool, options);
    const evidenceRaw = options['evidence-json'];
    const result = await scopes.proposeScope({
      shopId: binding.shopId,
      providerCode: binding.providerCode,
      sourceAccountId: binding.sourceAccountId,
      externalWarehouseId: requiredOption(options, 'external-warehouse-id'),
      purpose: requiredOption(options, 'purpose'),
      proposedBy: optionalOption(options, 'proposed-by')
        ?? 'system:manual-proposal',
      evidence: evidenceRaw === undefined
        ? {}
        : parseEvidenceObject(evidenceRaw),
      validFrom: optionalOption(options, 'valid-from') ?? new Date(),
      validTo: optionalOption(options, 'valid-to'),
    });
    return { ok: true, result };
  }

  const result = await scopes.reviewScope(reviewInput(command, options));
  return { ok: true, result };
}

async function main() {
  const pool = getPool();
  try {
    const result = await runManageWmsShopScope({ pool });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await closePool();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error?.message ?? 'WMS scope command failed'}\n`);
    process.exitCode = 1;
  }
}
