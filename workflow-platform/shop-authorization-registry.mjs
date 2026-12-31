import crypto from 'node:crypto';

import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  configuredTokenIdentities,
  getValidToken,
} from '../scripts/token-manager.mjs';
import {
  legacyStoreRuntimeProfile,
} from '../tool-factory/legacy-store-runtime-profiles.mjs';
import { sha256Json } from './catalog.mjs';

const PRIMARY_SG_SHOP_ID = '8647084055408379024';
const SHOP_ID = /^\d{6,30}$/;
const SHOP_CODE = /^[A-Z0-9]{8,32}$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function tokenSecretName(region, shopId) {
  const normalized = String(region).toLowerCase();
  return shopId === null
    ? `shop-token-${normalized}`
    : `shop-token-${normalized}-${shopId}`;
}

function safeScopes(token) {
  return Array.isArray(token?.granted_scopes)
    ? token.granted_scopes.filter(
      (scope) => typeof scope === 'string'
        && /^[a-z][a-z0-9._-]{2,120}$/.test(scope),
    )
    : [];
}

async function loadSalesWarehouseCandidates({
  client,
  shopCipher,
}) {
  const candidates = [];
  let pageToken = null;
  for (let page = 0; page < 20; page += 1) {
    const query = {
      shop_cipher: shopCipher,
      page_size: 100,
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const result = await client.request({
      source: 'logistics.warehouses',
      endpoint: '/logistics/202309/warehouses',
      method: 'GET',
      query,
      runId: crypto.randomUUID(),
    });
    const data = result.payload.data ?? {};
    for (const warehouse of data.warehouses ?? []) {
      if (
        warehouse.type !== 'SALES_WAREHOUSE'
        || warehouse.effect_status !== 'ENABLED'
        || !/^\d{1,30}$/.test(String(warehouse.id ?? ''))
      ) {
        continue;
      }
      candidates.push({
        id: String(warehouse.id),
        name: String(warehouse.name ?? '').slice(0, 200),
        status: 'ENABLED',
        type: 'SALES_WAREHOUSE',
        isDefault: warehouse.is_default === true,
        subType: typeof warehouse.sub_type === 'string'
          ? warehouse.sub_type.slice(0, 80)
          : null,
      });
    }
    pageToken = typeof data.next_page_token === 'string'
      && data.next_page_token
      ? data.next_page_token
      : null;
    if (!pageToken) break;
  }
  return candidates.sort((left, right) => (
    Number(right.isDefault) - Number(left.isDefault)
    || left.name.localeCompare(right.name)
    || left.id.localeCompare(right.id)
  ));
}

function normalizedShop(shop, region, identity, token) {
  const id = String(shop.id ?? shop.shop_id ?? '');
  const code = String(shop.code ?? shop.shop_code ?? '');
  const name = String(shop.name ?? shop.shop_name ?? '').trim();
  const shopRegion = String(shop.region ?? shop.shop_region ?? '')
    .toUpperCase();
  const cipher = String(shop.cipher ?? shop.shop_cipher ?? '');
  if (
    !SHOP_ID.test(id)
    || !SHOP_CODE.test(code)
    || name.length < 1
    || name.length > 200
    || shopRegion !== region
    || cipher.length < 8
    || cipher.length > 512
    || /[\u0000-\u001f\u007f]/.test(cipher)
  ) {
    throw new Error(`Authorized shop identity invalid: ${id || 'unknown'}`);
  }
  if (identity.shopId !== null && identity.shopId !== id) {
    throw new Error(`Authorized shop token scope mismatch: ${identity.shopId}`);
  }
  const runtimeProfile = legacyStoreRuntimeProfile(code);
  const currency = runtimeProfile?.currency ?? null;
  const warehouseId = runtimeProfile?.warehouseId ?? null;
  const runtimeProfileStatus = currency !== null && warehouseId !== null
    ? 'ready'
    : (currency !== null ? 'profile_pending' : 'identity_verified');
  return {
    shopId: id,
    shopCode: code,
    shopName: name,
    region,
    shopCipher: cipher,
    tokenSecretName: tokenSecretName(region, identity.shopId),
    tokenSource: identity.shopId === null ? 'region' : 'shop',
    credentialStatus: 'authorized',
    grantedScopes: safeScopes(token),
    runtimeProfileStatus,
    currency,
    warehouseId,
    warehouseCandidates: [],
    warehouseSelectionSource: warehouseId === null ? null : 'legacy_rule',
    isPrimaryShop: id === PRIMARY_SG_SHOP_ID,
    authorizationSource: 'beebird_oauth',
    verifiedAt: new Date().toISOString(),
  };
}

export async function verifyConfiguredShopAuthorizations({
  identities = configuredTokenIdentities(),
  clientFactory = (options) => new TikTokShopClient(options),
  tokenProvider = getValidToken,
} = {}) {
  const verified = new Map();
  const failures = [];
  for (const identity of identities) {
    const region = String(identity.region).toUpperCase();
    const tokenResult = await tokenProvider(
      region,
      identity.shopId === null ? {} : { shopId: identity.shopId },
    );
    let result;
    try {
      const client = clientFactory({ region, shopId: identity.shopId });
      result = await client.request({
        source: 'authorization.shops',
        endpoint: '/authorization/202309/shops',
        method: 'GET',
        version: undefined,
        runId: crypto.randomUUID(),
      });
      const data = result.payload.data ?? {};
      const shops = data.shops ?? data.shop_list ?? data.shops_list ?? [];
      if (!Array.isArray(shops)) {
        throw new Error('Authorized shop list invalid');
      }
      const matching = shops.filter(
        (shop) => String(shop.region ?? shop.shop_region ?? '')
          .toUpperCase() === region,
      );
      if (matching.length === 0) {
        throw new Error(`No authorized shop matched ${region}`);
      }
      for (const shop of matching) {
        const profile = normalizedShop(
          shop,
          region,
          identity,
          tokenResult.token,
        );
        const warehouseCandidates = await loadSalesWarehouseCandidates({
          client,
          shopCipher: profile.shopCipher,
        });
        profile.warehouseCandidates = warehouseCandidates;
        if (
          profile.warehouseId !== null
          && !warehouseCandidates.some(
            (warehouse) => warehouse.id === profile.warehouseId,
          )
        ) {
          profile.warehouseId = null;
          profile.warehouseSelectionSource = null;
          profile.runtimeProfileStatus = 'profile_pending';
        }
        const previous = verified.get(profile.shopId);
        if (
          previous?.tokenSource === 'shop'
          && profile.tokenSource !== 'shop'
        ) {
          continue;
        }
        verified.set(profile.shopId, profile);
      }
    } catch (error) {
      failures.push({
        region,
        shopId: identity.shopId,
        errorCode: typeof error?.code === 'string'
          && /^[A-Z0-9_.:-]{3,120}$/.test(error.code)
          ? error.code
          : 'AUTHORIZED_SHOP_VERIFY_FAILED',
      });
    }
  }
  return {
    profiles: [...verified.values()].sort((left, right) => (
      left.region.localeCompare(right.region)
      || Number(right.isPrimaryShop) - Number(left.isPrimaryShop)
      || left.shopName.localeCompare(right.shopName)
    )),
    failures,
    inspectedIdentities: identities.length,
    allIdentitiesSucceeded: failures.length === 0,
    externalWrites: 0,
  };
}

export async function upsertShopAuthorizationProfiles({
  pool,
  profiles,
  revokeMissing = false,
  runStartedAt = new Date(),
}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const profile of profiles) {
      await client.query(
        `INSERT INTO workflow_platform.shop_authorization_profile (
             shop_id, shop_code, shop_name, region, shop_cipher,
             token_secret_name, token_source, credential_status,
             granted_scopes, runtime_profile_status, currency,
             warehouse_id, warehouse_candidates, warehouse_selection_source,
             is_primary_shop, authorization_source, verified_at
         )
         VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9::jsonb, $10, $11,
             $12, $13::jsonb, $14, $15, $16,
             $17
         )
         ON CONFLICT (shop_id) DO UPDATE
            SET shop_code = EXCLUDED.shop_code,
                shop_name = EXCLUDED.shop_name,
                shop_cipher = EXCLUDED.shop_cipher,
                token_secret_name = EXCLUDED.token_secret_name,
                token_source = EXCLUDED.token_source,
                credential_status = EXCLUDED.credential_status,
                granted_scopes = EXCLUDED.granted_scopes,
                runtime_profile_status = CASE
                    WHEN COALESCE(
                        shop_authorization_profile.currency,
                        EXCLUDED.currency
                    ) IS NOT NULL
                     AND COALESCE(
                        shop_authorization_profile.warehouse_id,
                        EXCLUDED.warehouse_id
                    ) IS NOT NULL
                        THEN 'ready'
                    ELSE EXCLUDED.runtime_profile_status
                END,
                currency = COALESCE(
                    shop_authorization_profile.currency,
                    EXCLUDED.currency
                ),
                warehouse_id = COALESCE(
                    shop_authorization_profile.warehouse_id,
                    EXCLUDED.warehouse_id
                ),
                warehouse_candidates = EXCLUDED.warehouse_candidates,
                warehouse_selection_source = CASE
                    WHEN COALESCE(
                        shop_authorization_profile.warehouse_id,
                        EXCLUDED.warehouse_id
                    ) IS NOT NULL
                        THEN COALESCE(
                            shop_authorization_profile.warehouse_selection_source,
                            EXCLUDED.warehouse_selection_source
                        )
                    ELSE NULL
                END,
                is_primary_shop = (
                    shop_authorization_profile.is_primary_shop
                    OR EXCLUDED.is_primary_shop
                ),
                verified_at = EXCLUDED.verified_at`,
        [
          profile.shopId,
          profile.shopCode,
          profile.shopName,
          profile.region,
          profile.shopCipher,
          profile.tokenSecretName,
          profile.tokenSource,
          profile.credentialStatus,
          JSON.stringify(profile.grantedScopes),
          profile.runtimeProfileStatus,
          profile.currency,
          profile.warehouseId,
          JSON.stringify(profile.warehouseCandidates),
          profile.warehouseSelectionSource,
          profile.isPrimaryShop,
          profile.authorizationSource,
          profile.verifiedAt,
        ],
      );
    }
    if (revokeMissing) {
      await client.query(
        `UPDATE workflow_platform.shop_authorization_profile
            SET credential_status = 'revoked'
          WHERE credential_status = 'authorized'
            AND verified_at < $1`,
        [runStartedAt],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original persistence failure.
    }
    throw error;
  } finally {
    client.release();
  }
  return {
    upserted: profiles.length,
    revokedMissing: revokeMissing ? true : false,
    externalWrites: 0,
  };
}

export async function listShopAuthorizationProfiles(pool) {
  return (await pool.query(
    `SELECT shop_id, shop_code, shop_name, region,
            token_secret_name, token_source, credential_status,
            jsonb_array_length(granted_scopes)::int AS scope_count,
            runtime_profile_status, currency, warehouse_id,
            warehouse_candidates, warehouse_selection_source,
            is_primary_shop, verified_at
       FROM workflow_platform.shop_authorization_profile
      ORDER BY region, is_primary_shop DESC, shop_name, shop_id`,
  )).rows.map((row) => ({
    shopId: row.shop_id,
    shopCode: row.shop_code,
    shopName: row.shop_name,
    region: row.region,
    tokenSecretName: row.token_secret_name,
    tokenSource: row.token_source,
    credentialStatus: row.credential_status,
    scopeCount: Number(row.scope_count),
    runtimeProfileStatus: row.runtime_profile_status,
    currency: row.currency,
    warehouseId: row.warehouse_id,
    warehouseCandidates: row.warehouse_candidates,
    warehouseSelectionSource: row.warehouse_selection_source,
    isPrimaryShop: row.is_primary_shop === true,
    verifiedAt: new Date(row.verified_at).toISOString(),
  }));
}

export async function authorizedStoreRuntimeProfiles(pool) {
  const rows = (await pool.query(
    `SELECT shop_code, currency, warehouse_id
       FROM workflow_platform.shop_authorization_profile
      WHERE credential_status = 'authorized'
        AND runtime_profile_status = 'ready'
        AND currency IS NOT NULL
        AND warehouse_id IS NOT NULL
      ORDER BY shop_code`,
  )).rows;
  return Object.fromEntries(rows.map((row) => [
    row.shop_code,
    {
      currency: row.currency,
      warehouse_id: row.warehouse_id,
    },
  ]));
}

export async function resolveAuthorizedShopProfile(pool, storeCode) {
  const profile = (await pool.query(
    `SELECT shop_id, region, shop_cipher, token_source
       FROM workflow_platform.shop_authorization_profile
      WHERE shop_code = $1
        AND credential_status = 'authorized'`,
    [storeCode],
  )).rows[0];
  if (profile) {
    return {
      provider: 'tiktok_shop',
      accountId: profile.token_source === 'shop'
        ? `${profile.region}:${profile.shop_id}`
        : profile.region,
      shopCipher: profile.shop_cipher,
    };
  }
  const legacy = (await pool.query(
    `SELECT shop_id, region, shop_cipher
       FROM meta.authorized_shop
      WHERE shop_code = $1
        AND authorized = true
        AND region IN ('MY', 'SG')`,
    [storeCode],
  )).rows[0];
  return legacy
    ? {
      provider: 'tiktok_shop',
      accountId: legacy.region,
      shopCipher: legacy.shop_cipher,
    }
    : null;
}

function normalizedWarehouseName(value) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export async function selectShopWarehouseProfile(pool, {
  shopCode,
  warehouseId = null,
  warehouseName = null,
  selectionSource = 'profile_override',
  selectedBy,
  reason,
  clock = () => new Date(),
}) {
  if (typeof shopCode !== 'string' || !SHOP_CODE.test(shopCode)) {
    throw new Error('Warehouse selection shop code invalid');
  }
  if (
    warehouseId === null
    && (typeof warehouseName !== 'string' || !warehouseName.trim())
  ) {
    throw new Error('Warehouse selection target required');
  }
  if (
    !['official_default', 'official_boostware', 'profile_override'].includes(
      selectionSource,
    )
  ) {
    throw new Error('Warehouse selection source invalid');
  }
  if (
    typeof selectedBy !== 'string'
    || !/^[A-Za-z0-9_.:-]{3,120}$/.test(selectedBy)
    || typeof reason !== 'string'
    || reason.trim().length < 3
    || reason.length > 500
  ) {
    throw new Error('Warehouse selection authorization invalid');
  }
  const now = new Date(clock());
  if (!Number.isFinite(now.getTime())) {
    throw new Error('Warehouse selection time invalid');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const profile = (await client.query(
      `SELECT shop_id, shop_code, credential_status, currency,
              warehouse_id, warehouse_selection_source, runtime_profile_status,
              warehouse_candidates
         FROM workflow_platform.shop_authorization_profile
        WHERE shop_code = $1
        FOR UPDATE`,
      [shopCode],
    )).rows[0];
    if (
      !profile
      || profile.credential_status !== 'authorized'
      || typeof profile.currency !== 'string'
      || !/^[A-Z]{3}$/.test(profile.currency)
      || !Array.isArray(profile.warehouse_candidates)
    ) {
      throw new Error('Warehouse selection shop profile unavailable');
    }
    let selected;
    if (warehouseId !== null) {
      selected = profile.warehouse_candidates.find(
        (candidate) => candidate?.id === String(warehouseId),
      );
      if (!selected) throw new Error('Warehouse selection candidate missing');
    } else {
      const wanted = normalizedWarehouseName(warehouseName);
      const matches = profile.warehouse_candidates.filter(
        (candidate) => normalizedWarehouseName(candidate?.name) === wanted,
      );
      if (matches.length !== 1) {
        throw new Error(
          matches.length === 0
            ? 'Warehouse selection candidate missing'
            : 'Warehouse selection candidate ambiguous',
        );
      }
      [selected] = matches;
    }
    if (
      selected?.status !== 'ENABLED'
      || typeof selected?.id !== 'string'
      || !/^\d{1,30}$/.test(selected.id)
      || typeof selected?.name !== 'string'
    ) {
      throw new Error('Warehouse selection candidate invalid');
    }
    if (
      selectionSource === 'official_boostware'
      && !normalizedWarehouseName(selected.name).includes('boostware')
    ) {
      throw new Error('Warehouse boostware selection mismatch');
    }
    if (
      profile.warehouse_id === selected.id
      && profile.warehouse_selection_source === selectionSource
      && profile.runtime_profile_status === 'ready'
    ) {
      await client.query('COMMIT');
      return {
        shopId: profile.shop_id,
        shopCode,
        warehouseId: selected.id,
        warehouseName: selected.name,
        selectionSource,
        runtimeProfileStatus: 'ready',
        duplicate: true,
        externalWrites: 0,
      };
    }
    const selectionId = crypto.randomUUID();
    await client.query(
      `UPDATE workflow_platform.shop_authorization_profile
          SET warehouse_id = $2,
              warehouse_selection_source = $3,
              runtime_profile_status = 'ready'
        WHERE shop_code = $1`,
      [shopCode, selected.id, selectionSource],
    );
    await client.query(
      `INSERT INTO workflow_platform.shop_warehouse_selection_event (
           selection_id, shop_id, shop_code, previous_warehouse_id,
           selected_warehouse_id, selected_warehouse_name,
           selection_source, selected_by, reason,
           candidate_snapshot_sha256, selected_at
       ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
       )`,
      [
        selectionId,
        profile.shop_id,
        shopCode,
        profile.warehouse_id ?? null,
        selected.id,
        selected.name,
        selectionSource,
        selectedBy,
        reason.trim(),
        sha256Json(profile.warehouse_candidates),
        now,
      ],
    );
    await client.query('COMMIT');
    return {
      shopId: profile.shop_id,
      shopCode,
      warehouseId: selected.id,
      warehouseName: selected.name,
      selectionSource,
      runtimeProfileStatus: 'ready',
      duplicate: false,
      selectionId,
      externalWrites: 0,
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original warehouse selection failure.
    }
    throw error;
  } finally {
    client.release();
  }
}
