import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resolveAuthorizedShopProfile,
  upsertShopAuthorizationProfiles,
  verifyConfiguredShopAuthorizations,
} from '../workflow-platform/shop-authorization-registry.mjs';

const PRIMARY = '8647084055408379024';
const NEW_SHOP = '7495767552521046569';

function tokenProvider(region, options = {}) {
  return Promise.resolve({
    token: {
      region,
      granted_scopes: options.shopId
        ? ['seller.product.write', 'seller.order.info']
        : ['seller.shop.info'],
    },
  });
}

test('shop authorization verification registers one region-scoped identity per shop', async () => {
  const identities = [
    { region: 'SG', shopId: null },
    { region: 'SG', shopId: NEW_SHOP },
  ];
  const result = await verifyConfiguredShopAuthorizations({
    identities,
    tokenProvider,
    clientFactory({ shopId }) {
      return {
        async request({ endpoint }) {
          if (endpoint === '/logistics/202309/warehouses') {
            return {
              payload: {
                data: {
                  warehouses: [{
                    id: shopId === null
                      ? '7307509393498326785'
                      : '7369937283767011080',
                    name: 'BOOSTWARE SG',
                    type: 'SALES_WAREHOUSE',
                    effect_status: 'ENABLED',
                    is_default: true,
                  }],
                },
              },
            };
          }
          const shops = shopId === null
            ? [
              {
                id: PRIMARY,
                code: 'CNSGCBCPLLCV',
                name: 'Beauty with you',
                region: 'SG',
                cipher: 'cipher-primary-1234',
              },
              {
                id: '7495350296349083792',
                code: 'CNMYCBCPLLCT',
                name: 'Beauty with you',
                region: 'MY',
                cipher: 'cipher-malaysia-1234',
              },
            ]
            : [{
              id: NEW_SHOP,
              code: 'CNSGNEWSHOP1',
              name: 'Puretune',
              region: 'SG',
              cipher: 'cipher-puretune-1234',
            }];
          return { payload: { data: { shops } } };
        },
      };
    },
  });
  assert.equal(result.allIdentitiesSucceeded, true);
  assert.equal(result.inspectedIdentities, 2);
  assert.equal(result.profiles.length, 2);
  assert.equal(result.profiles.find((item) => item.shopId === PRIMARY).isPrimaryShop, true);
  assert.equal(result.profiles.find((item) => item.shopId === PRIMARY).tokenSource, 'region');
  assert.equal(result.profiles.find((item) => item.shopId === PRIMARY).runtimeProfileStatus, 'ready');
  assert.equal(
    result.profiles.find((item) => item.shopId === NEW_SHOP)
      .warehouseCandidates[0].id,
    '7369937283767011080',
  );
  assert.equal(result.profiles.find((item) => item.shopId === NEW_SHOP).tokenSource, 'shop');
  assert.equal(
    result.profiles.find((item) => item.shopId === NEW_SHOP).tokenSecretName,
    `shop-token-sg-${NEW_SHOP}`,
  );
  assert.equal(
    result.profiles.some((item) => item.region === 'MY'),
    false,
  );
});

test('shop authorization verification preserves successful profiles when one token fails', async () => {
  const result = await verifyConfiguredShopAuthorizations({
    identities: [
      { region: 'SG', shopId: null },
      { region: 'SG', shopId: NEW_SHOP },
    ],
    tokenProvider,
    clientFactory({ shopId }) {
      if (shopId !== null) {
        return {
          async request() {
            throw new Error('token rejected');
          },
        };
      }
      return {
        async request() {
          return {
            payload: {
              data: {
                shops: [{
                  id: PRIMARY,
                  code: 'CNSGCBCPLLCV',
                  name: 'Beauty with you',
                  region: 'SG',
                  cipher: 'cipher-primary-1234',
                }],
              },
            },
          };
        },
      };
    },
  });
  assert.equal(result.allIdentitiesSucceeded, false);
  assert.equal(result.profiles.length, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].shopId, NEW_SHOP);
});

test('shop authorization upsert stores vault reference and not token material', async () => {
  const queries = [];
  const pool = {
    async connect() {
      return {
        async query(sql, parameters) {
          queries.push({ sql, parameters });
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  const result = await upsertShopAuthorizationProfiles({
    pool,
    revokeMissing: true,
    runStartedAt: new Date('2026-12-31T02:00:00.000Z'),
    profiles: [{
      shopId: NEW_SHOP,
      shopCode: 'CNSGNEWSHOP1',
      shopName: 'Puretune',
      region: 'SG',
      shopCipher: 'cipher-puretune-1234',
      tokenSecretName: `shop-token-sg-${NEW_SHOP}`,
      tokenSource: 'shop',
      credentialStatus: 'authorized',
      grantedScopes: ['seller.product.write'],
      runtimeProfileStatus: 'identity_verified',
      currency: null,
      warehouseId: null,
      warehouseCandidates: [],
      warehouseSelectionSource: null,
      isPrimaryShop: false,
      authorizationSource: 'beebird_oauth',
      verifiedAt: '2026-12-31T02:00:01.000Z',
    }],
  });
  assert.equal(result.upserted, 1);
  assert.equal(result.externalWrites, 0);
  assert.match(queries[1].sql, /ON CONFLICT \(shop_id\) DO UPDATE/);
  assert.equal(queries[1].parameters[5], `shop-token-sg-${NEW_SHOP}`);
  assert.equal(
    queries[1].parameters.some(
      (value) => typeof value === 'string' && value.includes('access_token'),
    ),
    false,
  );
  assert.match(queries[2].sql, /SET credential_status = 'revoked'/);
  assert.equal(queries.at(-1).sql, 'COMMIT');
});

test('authorizer profile resolves shop-specific token account and cipher', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('shop_authorization_profile')) {
        return {
          rows: [{
            shop_id: NEW_SHOP,
            region: 'SG',
            shop_cipher: 'cipher-puretune-1234',
            token_source: 'shop',
          }],
        };
      }
      throw new Error('legacy fallback must not run');
    },
  };
  assert.deepEqual(
    await resolveAuthorizedShopProfile(pool, 'SGLCPTLLE7'),
    {
      provider: 'tiktok_shop',
      accountId: `SG:${NEW_SHOP}`,
      shopCipher: 'cipher-puretune-1234',
    },
  );
});
