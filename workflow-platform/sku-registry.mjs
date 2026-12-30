const PRODUCT_ID = /^\d{1,30}$/;
const PRODUCT_INDEX = /^\d{1,6}$/;
const SHOP_CODE = /^[A-Z0-9_-]{3,64}$/;
const RESERVATION_OWNER =
  /^sku-reservation:([A-Za-z0-9-]{8,80}):(\d{1,6})$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

export function normalizeSkuKey(value) {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > 500
  ) {
    throw new Error('SKU_IDENTITY_VALUE_INVALID');
  }
  const normalized = value.trim().normalize('NFKC').toUpperCase();
  if (!normalized || normalized.length > 200) {
    throw new Error('SKU_IDENTITY_KEY_INVALID');
  }
  return normalized;
}

export function skuReservationOwner(ownerRunId, productIndex) {
  if (
    typeof ownerRunId !== 'string'
    || !/^[A-Za-z0-9-]{8,80}$/.test(ownerRunId)
    || !Number.isSafeInteger(productIndex)
    || productIndex < 0
    || productIndex > 999_999
  ) {
    throw new Error('SKU_RESERVATION_OWNER_INVALID');
  }
  return `sku-reservation:${ownerRunId}:${productIndex}`;
}

function checkedReservationOwner(value) {
  if (typeof value !== 'string' || !RESERVATION_OWNER.test(value)) {
    throw new Error('SKU_RESERVATION_OWNER_INVALID');
  }
  return value;
}

function validatedPayloadSkus(payload) {
  if (
    !plainObject(payload)
    || payload.save_mode !== 'AS_DRAFT'
    || !Array.isArray(payload.skus)
    || payload.skus.length < 1
    || payload.skus.length > 100
  ) {
    throw new Error('SKU_IDENTITY_PAYLOAD_INVALID');
  }
  const seen = new Set();
  return payload.skus.map((sku) => {
    const displaySku = typeof sku?.seller_sku === 'string'
      ? sku.seller_sku
      : '';
    const skuKey = normalizeSkuKey(displaySku);
    if (seen.has(skuKey)) {
      throw new Error('SKU_IDENTITY_DUPLICATE_IN_PAYLOAD');
    }
    seen.add(skuKey);
    return {
      skuKey,
      displaySku,
    };
  });
}

async function rollbackQuietly(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Preserve the fixed SKU identity outcome.
  }
}

export class GlobalSkuIdentityRegistry {
  constructor({ pool, clock = () => new Date() }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Global SKU identity registry requires PostgreSQL pool');
    }
    if (typeof clock !== 'function') {
      throw new Error('Global SKU identity registry clock invalid');
    }
    this.pool = pool;
    this.clock = clock;
  }

  async reserveExactPayload({
    ownerRunId,
    productIndex,
    shopCode,
    productName,
    payload,
  }) {
    const reservationOwner = skuReservationOwner(ownerRunId, productIndex);
    if (typeof shopCode !== 'string' || !SHOP_CODE.test(shopCode)) {
      throw new Error('SKU_IDENTITY_SHOP_INVALID');
    }
    if (
      typeof productName !== 'string'
      || !productName
      || productName.length > 255
    ) {
      throw new Error('SKU_IDENTITY_PRODUCT_INVALID');
    }
    const skus = validatedPayloadSkus(payload);
    const keys = skus.map((sku) => sku.skuKey);
    const now = new Date(this.clock());
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = (await client.query(
        `SELECT sku_key, state, reservation_owner,
                reserved_shop_code, reserved_product_name
           FROM workflow_platform.sku_identity
          WHERE sku_key = ANY($1::text[])
             OR reservation_owner = $2
          FOR UPDATE`,
        [keys, reservationOwner],
      )).rows;
      if (existing.length > 0) {
        const sameReservation = existing.length === skus.length
          && existing.every((row) => (
            row.reservation_owner === reservationOwner
            && row.reserved_shop_code === shopCode
            && row.reserved_product_name === productName
          ));
        if (sameReservation) {
          await client.query('COMMIT');
          return {
            ok: true,
            duplicate: true,
            reservationOwner,
            skuCount: skus.length,
            externalWrites: 0,
          };
        }
        await rollbackQuietly(client);
        return {
          ok: false,
          reason: 'sku_identity_conflict',
          conflictingKeys: Math.min(existing.length, skus.length),
          externalWrites: 0,
        };
      }
      const observed = (await client.query(
        `SELECT count(DISTINCT sku_key)::int AS matches
           FROM workflow_platform.sku_identity_observation
          WHERE sku_key = ANY($1::text[])`,
        [keys],
      )).rows[0];
      if (Number(observed?.matches ?? 0) > 0) {
        await rollbackQuietly(client);
        return {
          ok: false,
          reason: 'sku_identity_conflict',
          conflictingKeys: Number(observed.matches),
          externalWrites: 0,
        };
      }
      for (const sku of skus) {
        const inserted = (await client.query(
          `INSERT INTO workflow_platform.sku_identity (
               sku_key, display_sku, state, owner_count,
               reservation_owner, reserved_shop_code,
               reserved_product_name, created_at, updated_at
           )
           VALUES ($1, $2, 'reserved', 0, $3, $4, $5, $6, $6)
           ON CONFLICT (sku_key) DO NOTHING`,
          [
            sku.skuKey,
            sku.displaySku,
            reservationOwner,
            shopCode,
            productName,
            now,
          ],
        )).rowCount;
        if (inserted !== 1) {
          await rollbackQuietly(client);
          return {
            ok: false,
            reason: 'sku_identity_conflict',
            conflictingKeys: 1,
            externalWrites: 0,
          };
        }
      }
      await client.query('COMMIT');
      return {
        ok: true,
        duplicate: false,
        reservationOwner,
        skuCount: skus.length,
        externalWrites: 0,
      };
    } catch {
      await rollbackQuietly(client);
      throw new Error('SKU_IDENTITY_RESERVATION_FAILED');
    } finally {
      client.release();
    }
  }

  async confirmBinding({ reservationOwner, productId }) {
    const owner = checkedReservationOwner(reservationOwner);
    if (typeof productId !== 'string' || !PRODUCT_ID.test(productId)) {
      throw new Error('SKU_IDENTITY_PRODUCT_ID_INVALID');
    }
    const now = new Date(this.clock());
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rows = (await client.query(
        `SELECT sku_key, state, bound_product_id
           FROM workflow_platform.sku_identity
          WHERE reservation_owner = $1
          FOR UPDATE`,
        [owner],
      )).rows;
      if (rows.length === 0) {
        throw new Error('SKU_IDENTITY_RESERVATION_NOT_FOUND');
      }
      if (rows.every((row) => row.state === 'bound')) {
        if (!rows.every((row) => row.bound_product_id === productId)) {
          throw new Error('SKU_IDENTITY_BINDING_CONFLICT');
        }
        await client.query('COMMIT');
        return {
          ok: true,
          duplicate: true,
          bound: rows.length,
          productId,
        };
      }
      if (!rows.every((row) => row.state === 'reserved')) {
        throw new Error('SKU_IDENTITY_BINDING_STATE_INVALID');
      }
      await client.query(
        `UPDATE workflow_platform.sku_identity
            SET state = 'bound',
                bound_product_id = $2,
                updated_at = $3
          WHERE reservation_owner = $1
            AND state = 'reserved'`,
        [owner, productId, now],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        duplicate: false,
        bound: rows.length,
        productId,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (
        typeof error?.message === 'string'
        && error.message.startsWith('SKU_IDENTITY_')
      ) {
        throw error;
      }
      throw new Error('SKU_IDENTITY_BINDING_FAILED');
    } finally {
      client.release();
    }
  }

  async status() {
    const rows = (await this.pool.query(
      `SELECT state, count(*)::int AS identities,
              COALESCE(sum(owner_count), 0)::int AS observed_owners
         FROM workflow_platform.sku_identity
        GROUP BY state
        ORDER BY state`,
    )).rows;
    return {
      states: Object.fromEntries(
        rows.map((row) => [row.state, {
          identities: Number(row.identities),
          observedOwners: Number(row.observed_owners),
        }]),
      ),
      globalReuseAllowed: false,
    };
  }
}
