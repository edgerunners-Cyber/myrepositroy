const SHOP_ID = /^\d{1,30}$/;
const PROVIDER_CODE = /^[a-z][a-z0-9_]{1,63}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PURPOSES = new Set(['sales', 'return']);
const STATUSES = new Set(['proposed', 'approved', 'rejected', 'retired']);
const MAX_EVIDENCE_BYTES = 32 * 1024;

export const KNOWN_SG_SCOPE_CANDIDATES = Object.freeze([
  Object.freeze({
    externalWarehouseId: '6e47c251-3fa2-44aa-8e4d-9eac581585ea',
    purpose: 'sales',
    expectedNativeType: 'SALES_WAREHOUSE',
  }),
  Object.freeze({
    externalWarehouseId: '0e74f2c5-4bc3-406c-abd0-9a2cfe8af8f7',
    purpose: 'return',
    expectedNativeType: 'RETURN_WAREHOUSE',
  }),
]);

const SAFE_COLUMNS = `
    scope_id::text AS scope_id,
    shop_id,
    provider_code,
    source_account_id::text AS source_account_id,
    external_warehouse_id,
    purpose,
    approval_status,
    valid_from,
    valid_to,
    evidence <> '{}'::jsonb AS evidence_present,
    proposed_by,
    reviewed_by,
    reviewed_at,
    created_at,
    updated_at`;

function isoOrNull(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error('WMS shop warehouse scope timestamp invalid');
  }
  return date.toISOString();
}

function checkedShopId(value) {
  if (typeof value !== 'string' || !SHOP_ID.test(value)) {
    throw new Error('WMS shop warehouse scope shopId invalid');
  }
  return value;
}

function checkedProviderCode(value) {
  if (typeof value !== 'string' || !PROVIDER_CODE.test(value)) {
    throw new Error('WMS shop warehouse scope providerCode invalid');
  }
  return value;
}

function checkedSourceAccountId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error('WMS shop warehouse scope sourceAccountId invalid');
  }
  return value.toLowerCase();
}

function checkedScopeId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error('WMS shop warehouse scope scopeId invalid');
  }
  return value.toLowerCase();
}

function checkedExternalWarehouseId(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (
    normalized.length < 1 ||
    normalized.length > 200 ||
    /[\u0000-\u001f]/.test(normalized)
  ) {
    throw new Error('WMS shop warehouse scope externalWarehouseId invalid');
  }
  return normalized;
}

function checkedPurpose(value) {
  if (!PURPOSES.has(value)) {
    throw new Error('WMS shop warehouse scope purpose invalid');
  }
  return value;
}

function checkedStatus(value) {
  if (!STATUSES.has(value)) {
    throw new Error('WMS shop warehouse scope status invalid');
  }
  return value;
}

function checkedActor(value, label) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (
    normalized.length < 1 ||
    normalized.length > 200 ||
    /[\u0000-\u001f]/.test(normalized)
  ) {
    throw new Error(`WMS shop warehouse scope ${label} invalid`);
  }
  return normalized;
}

function checkedTime(value, label) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`WMS shop warehouse scope ${label} invalid`);
  }
  return date.toISOString();
}

function checkedEvidence(value, { required = false } = {}) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    throw new Error('WMS shop warehouse scope evidence must be an object');
  }
  if (required && Object.keys(value).length === 0) {
    throw new Error('WMS shop warehouse scope evidence is required');
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error('WMS shop warehouse scope evidence is not serializable');
  }
  if (
    !serialized ||
    Buffer.byteLength(serialized, 'utf8') > MAX_EVIDENCE_BYTES
  ) {
    throw new Error('WMS shop warehouse scope evidence is too large');
  }
  return { value, serialized };
}

function checkedLimit(value) {
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('WMS shop warehouse scope limit must be 1-500');
  }
  return limit;
}

function mapScope(row, extra = {}) {
  return {
    scopeId: String(row.scope_id),
    shopId: row.shop_id,
    providerCode: row.provider_code,
    sourceAccountId: String(row.source_account_id),
    externalWarehouseId: row.external_warehouse_id,
    purpose: row.purpose,
    approvalStatus: row.approval_status,
    validFrom: isoOrNull(row.valid_from),
    validTo: isoOrNull(row.valid_to),
    evidencePresent: row.evidence_present === true,
    proposedBy: row.proposed_by,
    reviewedBy: row.reviewed_by ?? null,
    reviewedAt: isoOrNull(row.reviewed_at),
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
    ...extra,
  };
}

export class WmsShopWarehouseScopeService {
  constructor({ pool, clock = () => new Date() } = {}) {
    if (
      !pool ||
      (typeof pool.query !== 'function' && typeof pool.connect !== 'function')
    ) {
      throw new Error('WMS shop warehouse scope service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.clock = clock;
  }

  async listScopes({
    shopId = null,
    providerCode = null,
    sourceAccountId = null,
    purpose = null,
    status = null,
    onlySellable = false,
    at = null,
    limit = 100,
  } = {}) {
    const clauses = [];
    const values = [];
    const add = (sql, value) => {
      values.push(value);
      clauses.push(sql.replace('$?', `$${values.length}`));
    };
    if (shopId !== null) add('shop_id = $?', checkedShopId(shopId));
    if (providerCode !== null) {
      add('provider_code = $?', checkedProviderCode(providerCode));
    }
    if (sourceAccountId !== null) {
      add('source_account_id = $?', checkedSourceAccountId(sourceAccountId));
    }
    if (purpose !== null) {
      const checked = checkedPurpose(purpose);
      if (onlySellable && checked !== 'sales') {
        throw new Error('Sales eligibility requires purpose=sales');
      }
      add('purpose = $?', checked);
    }
    if (status !== null) {
      const checked = checkedStatus(status);
      if (onlySellable && checked !== 'approved') {
        throw new Error('Sales eligibility requires status=approved');
      }
      add('approval_status = $?', checked);
    }
    if (onlySellable) {
      const eligibleAt = checkedTime(at ?? this.clock(), 'at');
      values.push(eligibleAt);
      clauses.push(
        `approval_status = 'approved'
         AND purpose = 'sales'
         AND valid_from <= $${values.length}
         AND (valid_to IS NULL OR valid_to > $${values.length})`,
      );
    }
    values.push(checkedLimit(limit));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await this.pool.query(
      `SELECT ${SAFE_COLUMNS}
         FROM wms.shop_warehouse_scope
         ${where}
        ORDER BY shop_id, purpose, external_warehouse_id, updated_at DESC
        LIMIT $${values.length}`,
      values,
    );
    return result.rows.map((row) => mapScope(row));
  }

  async listEligibleSalesScopes({
    shopId,
    providerCode = null,
    sourceAccountId = null,
    at = null,
    limit = 100,
  }) {
    return this.listScopes({
      shopId,
      providerCode,
      sourceAccountId,
      purpose: 'sales',
      status: 'approved',
      onlySellable: true,
      at,
      limit,
    });
  }

  async proposeScope({
    shopId,
    providerCode,
    sourceAccountId,
    externalWarehouseId,
    purpose,
    proposedBy,
    evidence = {},
    validFrom = this.clock(),
    validTo = null,
  }) {
    const checkedShop = checkedShopId(shopId);
    const checkedProvider = checkedProviderCode(providerCode);
    const checkedAccount = checkedSourceAccountId(sourceAccountId);
    const checkedWarehouse = checkedExternalWarehouseId(externalWarehouseId);
    const checkedPurposeValue = checkedPurpose(purpose);
    const checkedProposer = checkedActor(proposedBy, 'proposedBy');
    const checkedEvidenceValue = checkedEvidence(evidence);
    const checkedValidFrom = checkedTime(validFrom, 'validFrom');
    const checkedValidTo = validTo === null
      ? null
      : checkedTime(validTo, 'validTo');
    if (
      checkedValidTo !== null &&
      Date.parse(checkedValidTo) <= Date.parse(checkedValidFrom)
    ) {
      throw new Error('WMS shop warehouse scope validTo must be after validFrom');
    }

    const inserted = await this.pool.query(
      `INSERT INTO wms.shop_warehouse_scope (
           shop_id, provider_code, source_account_id,
           external_warehouse_id, purpose, approval_status,
           valid_from, valid_to, evidence, proposed_by
       )
       VALUES ($1, $2, $3, $4, $5, 'proposed', $6, $7, $8::jsonb, $9)
       ON CONFLICT DO NOTHING
       RETURNING ${SAFE_COLUMNS}`,
      [
        checkedShop,
        checkedProvider,
        checkedAccount,
        checkedWarehouse,
        checkedPurposeValue,
        checkedValidFrom,
        checkedValidTo,
        checkedEvidenceValue.serialized,
        checkedProposer,
      ],
    );
    if (inserted.rowCount === 1) {
      return mapScope(inserted.rows[0], { created: true });
    }

    const existing = await this.pool.query(
      `SELECT ${SAFE_COLUMNS}
         FROM wms.shop_warehouse_scope
        WHERE shop_id = $1
          AND provider_code = $2
          AND source_account_id = $3
          AND external_warehouse_id = $4
          AND purpose = $5
          AND approval_status IN ('proposed', 'approved')
        ORDER BY CASE approval_status WHEN 'approved' THEN 0 ELSE 1 END
        LIMIT 1`,
      [
        checkedShop,
        checkedProvider,
        checkedAccount,
        checkedWarehouse,
        checkedPurposeValue,
      ],
    );
    if (existing.rowCount !== 1) {
      throw new Error('WMS shop warehouse scope proposal binding failed');
    }
    return mapScope(existing.rows[0], { created: false });
  }

  async reviewScope({
    scopeId,
    decision,
    reviewedBy,
    evidence,
  }) {
    const checkedId = checkedScopeId(scopeId);
    if (!['approved', 'rejected', 'retired'].includes(decision)) {
      throw new Error('WMS shop warehouse scope review decision invalid');
    }
    const checkedReviewer = checkedActor(reviewedBy, 'reviewedBy');
    const checkedEvidenceValue = checkedEvidence(evidence, { required: true });
    const reviewedAt = new Date(this.clock()).toISOString();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE wms.shop_warehouse_scope
            SET approval_status = $2,
                reviewed_by = $3,
                reviewed_at = $4,
                evidence = evidence || jsonb_build_object(
                    'review', $5::jsonb
                ),
                updated_at = $4
          WHERE scope_id = $1
            AND (
                (approval_status = 'proposed'
                 AND $2 IN ('approved', 'rejected'))
                OR (approval_status = 'approved' AND $2 = 'retired')
            )
          RETURNING ${SAFE_COLUMNS}`,
        [
          checkedId,
          decision,
          checkedReviewer,
          reviewedAt,
          checkedEvidenceValue.serialized,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new Error(
          'WMS shop warehouse scope not found or transition not allowed',
        );
      }
      await client.query(
        `INSERT INTO wms.shop_warehouse_scope_review_event (
             scope_id, decision, reviewed_by, evidence, reviewed_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [
          checkedId,
          decision,
          checkedReviewer,
          checkedEvidenceValue.serialized,
          reviewedAt,
        ],
      );
      await client.query('COMMIT');
      return mapScope(updated.rows[0], { created: false });
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original review error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async proposeKnownSgScopes({
    shopId,
    sourceAccountId,
    proposedBy = 'system:formal-proposal',
  }) {
    const checkedShop = checkedShopId(shopId);
    const checkedAccount = checkedSourceAccountId(sourceAccountId);
    const checkedProposer = checkedActor(proposedBy, 'proposedBy');
    const expectedIds = KNOWN_SG_SCOPE_CANDIDATES.map(
      (candidate) => candidate.externalWarehouseId,
    );
    const observed = await this.pool.query(
      `SELECT DISTINCT ON (external_warehouse_id)
              external_warehouse_id,
              native_type,
              native_status,
              record_hash,
              fetched_at
         FROM wms.warehouse_source_record
        WHERE provider_code = 'boostware'
          AND source_account_id = $1
          AND external_warehouse_id = ANY($2::text[])
        ORDER BY external_warehouse_id, fetched_at DESC, observation_id DESC`,
      [checkedAccount, expectedIds],
    );
    const latest = new Map(
      observed.rows.map((row) => [row.external_warehouse_id, row]),
    );
    const proposed = [];
    const skipped = [];
    for (const candidate of KNOWN_SG_SCOPE_CANDIDATES) {
      const row = latest.get(candidate.externalWarehouseId);
      if (
        !row ||
        row.native_type !== candidate.expectedNativeType ||
        row.native_status !== 'ACTIVE'
      ) {
        skipped.push({
          externalWarehouseId: candidate.externalWarehouseId,
          purpose: candidate.purpose,
          reason: 'latest_official_warehouse_not_active_or_type_mismatch',
        });
        continue;
      }
      proposed.push(await this.proposeScope({
        shopId: checkedShop,
        providerCode: 'boostware',
        sourceAccountId: checkedAccount,
        externalWarehouseId: candidate.externalWarehouseId,
        purpose: candidate.purpose,
        proposedBy: checkedProposer,
        evidence: {
          schemaVersion: 'shop-warehouse-scope.proposal.v1',
          rule: 'official_warehouse_type_and_status',
          expectedNativeType: candidate.expectedNativeType,
          observedNativeType: row.native_type,
          observedNativeStatus: row.native_status,
          observedRecordHash: row.record_hash,
          observedAt: isoOrNull(row.fetched_at),
        },
      }));
    }
    return { proposed, skipped };
  }
}
