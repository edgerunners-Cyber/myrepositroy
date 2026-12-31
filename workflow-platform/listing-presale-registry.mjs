import crypto from 'node:crypto';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STORE_CODE = /^[A-Z0-9_-]{3,64}$/;
const PRODUCT_ID = /^\d{1,30}$/;
const ACTOR = /^[A-Za-z0-9_.:-]{3,120}$/;
const DAY_MS = 86_400_000;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedText(value, maximum, code) {
  if (
    typeof value !== 'string'
    || value.trim().length < 3
    || value.length > maximum
  ) {
    throw new Error(code);
  }
  return value.trim();
}

function presaleConfiguration(plan) {
  const skus = plan?.body?.skus;
  if (!Array.isArray(skus) || skus.length < 1) {
    throw new Error('LISTING_PRESALE_PLAN_INVALID');
  }
  const presales = skus.map((sku) => sku?.pre_sale ?? null);
  if (presales.every((value) => value === null)) {
    return null;
  }
  if (presales.some((value) => !plainObject(value))) {
    throw new Error('LISTING_PRESALE_MIXED_SKUS');
  }
  const types = new Set(presales.map((value) => value.type));
  const durations = new Set(presales.map(
    (value) => value?.fulfillment_type?.handling_duration_days,
  ));
  if (
    types.size !== 1
    || !types.has('PRE_ORDER')
    || durations.size !== 1
  ) {
    throw new Error('LISTING_PRESALE_CONFIGURATION_INVALID');
  }
  const [durationDays] = durations;
  if (
    !Number.isSafeInteger(durationDays)
    || durationDays < 3
    || durationDays > 30
  ) {
    throw new Error('LISTING_PRESALE_DURATION_INVALID');
  }
  return {
    durationDays,
    skuCount: skus.length,
  };
}

async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original presale registry failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

function renewalResult(row, duplicate = false) {
  return {
    renewalId: row.renewal_id,
    storeCode: row.store_code,
    productId: row.product_id,
    requestId: row.request_id,
    durationDays: row.duration_days,
    skuCount: row.sku_count,
    state: row.state,
    cycleStartedAt: new Date(row.cycle_started_at).toISOString(),
    nextDueAt: new Date(row.next_due_at).toISOString(),
    duplicate,
    externalWrites: 0,
  };
}

export class ListingPresaleRegistry {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    clock = () => new Date(),
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Listing presale registry requires PostgreSQL pool');
    }
    this.pool = pool;
    this.id = id;
    this.clock = clock;
  }

  async registerCreated({
    requestId,
    productId,
    storeCode,
    plan,
  }) {
    if (typeof requestId !== 'string' || !UUID.test(requestId)) {
      throw new Error('LISTING_PRESALE_REQUEST_INVALID');
    }
    if (typeof productId !== 'string' || !PRODUCT_ID.test(productId)) {
      throw new Error('LISTING_PRESALE_PRODUCT_INVALID');
    }
    if (typeof storeCode !== 'string' || !STORE_CODE.test(storeCode)) {
      throw new Error('LISTING_PRESALE_STORE_INVALID');
    }
    const configuration = presaleConfiguration(plan);
    if (!configuration) {
      return {
        registered: false,
        reason: 'NOT_PRE_SALE_PRODUCT',
        externalWrites: 0,
      };
    }
    const now = new Date(this.clock());
    if (!Number.isFinite(now.getTime())) {
      throw new Error('LISTING_PRESALE_TIME_INVALID');
    }
    const nextDue = new Date(
      now.getTime() + configuration.durationDays * DAY_MS,
    );
    const renewalId = this.id();
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT *
           FROM workflow_platform.listing_presale_renewal
          WHERE store_code = $1 AND product_id = $2`,
        [storeCode, productId],
      )).rows[0];
      if (existing) {
        if (
          existing.request_id !== requestId
          || existing.duration_days !== configuration.durationDays
          || existing.sku_count !== configuration.skuCount
        ) {
          throw new Error('LISTING_PRESALE_REGISTRATION_CONFLICT');
        }
        return {
          registered: true,
          ...renewalResult(existing, true),
        };
      }
      const row = (await client.query(
        `INSERT INTO workflow_platform.listing_presale_renewal (
             renewal_id, store_code, product_id, request_id,
             duration_days, sku_count, state,
             cycle_started_at, next_due_at, created_at, updated_at
         ) VALUES (
             $1, $2, $3, $4, $5, $6, 'active',
             $7, $8, $7, $7
         )
         RETURNING *`,
        [
          renewalId,
          storeCode,
          productId,
          requestId,
          configuration.durationDays,
          configuration.skuCount,
          now,
          nextDue,
        ],
      )).rows[0];
      await client.query(
        `INSERT INTO workflow_platform.listing_presale_renewal_event (
             renewal_id, event_code, previous_due_at, next_due_at,
             actor, reason, created_at
         ) VALUES ($1, 'created', NULL, $2, $3, $4, $5)`,
        [
          renewalId,
          nextDue,
          'listing-workflow-worker',
          'Product created through listing workflow with 30-day presale default',
          now,
        ],
      );
      return {
        registered: true,
        ...renewalResult(row),
      };
    });
  }

  async list({ includeStopped = false } = {}) {
    const now = new Date(this.clock());
    const rows = (await this.pool.query(
      `SELECT *
         FROM workflow_platform.listing_presale_renewal
        WHERE ($1::boolean = true OR state = 'active')
        ORDER BY next_due_at, renewal_id`,
      [includeStopped],
    )).rows;
    const renewals = rows.map((row) => {
      const dueAt = new Date(row.next_due_at);
      const overdueDays = dueAt <= now
        ? Math.floor((now.getTime() - dueAt.getTime()) / DAY_MS)
        : 0;
      return {
        ...renewalResult(row),
        due: dueAt <= now,
        overdueDays,
      };
    });
    return {
      ok: true,
      checkedAt: now.toISOString(),
      active: renewals.filter((row) => row.state === 'active').length,
      due: renewals.filter((row) => row.state === 'active' && row.due).length,
      upcoming: renewals.filter((row) => row.state === 'active' && !row.due)
        .length,
      renewals,
      externalWrites: 0,
    };
  }

  async confirmManualRenewal({
    renewalId,
    actor,
    reason,
  }) {
    if (typeof renewalId !== 'string' || !UUID.test(renewalId)) {
      throw new Error('LISTING_PRESALE_RENEWAL_ID_INVALID');
    }
    if (typeof actor !== 'string' || !ACTOR.test(actor)) {
      throw new Error('LISTING_PRESALE_ACTOR_INVALID');
    }
    const checkedReason = checkedText(
      reason,
      500,
      'LISTING_PRESALE_REASON_INVALID',
    );
    const now = new Date(this.clock());
    return transaction(this.pool, async (client) => {
      const current = (await client.query(
        `SELECT *
           FROM workflow_platform.listing_presale_renewal
          WHERE renewal_id = $1
          FOR UPDATE`,
        [renewalId],
      )).rows[0];
      if (!current || current.state !== 'active') {
        throw new Error('LISTING_PRESALE_RENEWAL_NOT_ACTIVE');
      }
      const duration = current.duration_days;
      const nextDue = new Date(now.getTime() + duration * DAY_MS);
      const row = (await client.query(
        `UPDATE workflow_platform.listing_presale_renewal
            SET cycle_started_at = $2,
                next_due_at = $3,
                last_confirmed_at = $2,
                updated_at = $2
          WHERE renewal_id = $1
          RETURNING *`,
        [renewalId, now, nextDue],
      )).rows[0];
      await client.query(
        `INSERT INTO workflow_platform.listing_presale_renewal_event (
             renewal_id, event_code, previous_due_at, next_due_at,
             actor, reason, created_at
         ) VALUES (
             $1, 'manual_renewal_confirmed', $2, $3, $4, $5, $6
         )`,
        [
          renewalId,
          current.next_due_at,
          nextDue,
          actor,
          checkedReason,
          now,
        ],
      );
      return {
        ok: true,
        ...renewalResult(row),
      };
    });
  }
}
