import crypto from 'node:crypto';

const STORE_CODE = /^[A-Z0-9]{8,32}$/;
const PROVIDER = /^[a-z][a-z0-9_-]{1,39}$/;
const SHOP_CIPHER = /^[A-Za-z0-9._~-]{8,500}$/;
const REQUEST_PATH = /^\/[A-Za-z0-9/_-]{3,300}$/;
const METHOD = /^(?:GET|POST|DELETE)$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedText(value, pattern, code) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(code);
  }
  return value;
}

function signTikTokRequest({ path, query, appSecret, body }) {
  const keys = Object.keys(query)
    .filter((key) => key !== 'sign' && key !== 'access_token')
    .sort();
  let base = path;
  for (const key of keys) base += `${key}${query[key]}`;
  base += body;
  return crypto
    .createHmac('sha256', appSecret)
    .update(`${appSecret}${base}${appSecret}`)
    .digest('hex');
}

export class TikTokControlPlaneAuthorizer {
  constructor({
    credentialBroker,
    storeProfileResolver,
    appCredentialProvider,
    clock = () => new Date(),
    workerId = `workflow-authorizer-${process.pid}`,
  } = {}) {
    if (
      !credentialBroker
      || typeof credentialBroker.getAccessToken !== 'function'
      || typeof credentialBroker.handleUnauthorized !== 'function'
    ) {
      throw new Error('TikTok authorizer requires central credential broker');
    }
    if (typeof storeProfileResolver !== 'function') {
      throw new Error('TikTok authorizer requires store profile resolver');
    }
    if (typeof appCredentialProvider !== 'function') {
      throw new Error('TikTok authorizer requires app credential provider');
    }
    if (typeof clock !== 'function') {
      throw new Error('TikTok authorizer clock invalid');
    }
    if (
      typeof workerId !== 'string'
      || !/^[A-Za-z0-9_.:-]{3,120}$/.test(workerId)
    ) {
      throw new Error('TikTok authorizer worker id invalid');
    }
    this.credentialBroker = credentialBroker;
    this.storeProfileResolver = storeProfileResolver;
    this.appCredentialProvider = appCredentialProvider;
    this.clock = clock;
    this.workerId = workerId;
  }

  async authorizeRequest({
    storeCode,
    method,
    path: requestPath,
    body = '',
    rejectedCredentialVersion = null,
    query: requestQuery = {},
    omitShopCipher = false,
  }) {
    const store = checkedText(
      storeCode,
      STORE_CODE,
      'TIKTOK_AUTHORIZER_STORE_INVALID',
    );
    const checkedMethod = checkedText(
      method,
      METHOD,
      'TIKTOK_AUTHORIZER_METHOD_INVALID',
    );
    const checkedPath = checkedText(
      requestPath,
      REQUEST_PATH,
      'TIKTOK_AUTHORIZER_PATH_INVALID',
    );
    if (typeof body !== 'string' || body.length > 4 * 1024 * 1024) {
      throw new Error('TIKTOK_AUTHORIZER_BODY_INVALID');
    }
    if (
      rejectedCredentialVersion !== null
      && (
        !Number.isSafeInteger(rejectedCredentialVersion)
        || rejectedCredentialVersion < 1
      )
    ) {
      throw new Error('TIKTOK_AUTHORIZER_VERSION_INVALID');
    }
    if (!plainObject(requestQuery)) {
      throw new Error('TIKTOK_AUTHORIZER_QUERY_INVALID');
    }
    if (typeof omitShopCipher !== 'boolean') {
      throw new Error('TIKTOK_AUTHORIZER_SHOP_CIPHER_POLICY_INVALID');
    }
    const callerQuery = {};
    for (const [key, value] of Object.entries(requestQuery)) {
      if (
        !/^[a-z][a-z0-9_]{1,63}$/i.test(key)
        || ['app_key', 'sign', 'timestamp', 'shop_cipher'].includes(key)
        || !['string', 'number'].includes(typeof value)
        || /[\r\n\u0000]/u.test(String(value))
        || String(value).length > 4000
      ) {
        throw new Error('TIKTOK_AUTHORIZER_QUERY_INVALID');
      }
      callerQuery[key] = String(value);
    }
    const profile = await this.storeProfileResolver({ storeCode: store });
    if (!plainObject(profile)) {
      throw new Error('TIKTOK_AUTHORIZER_PROFILE_INVALID');
    }
    const provider = checkedText(
      profile.provider,
      PROVIDER,
      'TIKTOK_AUTHORIZER_PROFILE_INVALID',
    );
    const accountId = checkedText(
      profile.accountId,
      /^[A-Za-z0-9_.:@/-]{1,200}$/u,
      'TIKTOK_AUTHORIZER_PROFILE_INVALID',
    );
    const shopCipher = checkedText(
      profile.shopCipher,
      SHOP_CIPHER,
      'TIKTOK_AUTHORIZER_PROFILE_INVALID',
    );
    const token = rejectedCredentialVersion === null
      ? await this.credentialBroker.getAccessToken({
        provider,
        accountId,
        workerId: this.workerId,
      })
      : await this.credentialBroker.handleUnauthorized({
        provider,
        accountId,
        rejectedVersion: rejectedCredentialVersion,
        workerId: this.workerId,
      });
    if (
      !plainObject(token)
      || typeof token.accessToken !== 'string'
      || token.accessToken.length < 8
      || !Number.isSafeInteger(token.version)
      || token.version < 1
    ) {
      throw new Error('TIKTOK_AUTHORIZER_TOKEN_INVALID');
    }
    const app = await this.appCredentialProvider({
      storeCode: store,
      provider,
      accountId,
    });
    if (
      !plainObject(app)
      || typeof app.appKey !== 'string'
      || !app.appKey
      || app.appKey.length > 200
      || typeof app.appSecret !== 'string'
      || app.appSecret.length < 8
      || app.appSecret.length > 500
    ) {
      throw new Error('TIKTOK_AUTHORIZER_APP_CREDENTIAL_INVALID');
    }
    const query = {
      ...callerQuery,
      app_key: app.appKey,
      ...(omitShopCipher ? {} : { shop_cipher: shopCipher }),
      timestamp: String(Math.floor(new Date(this.clock()).getTime() / 1000)),
    };
    query.sign = signTikTokRequest({
      path: checkedPath,
      query,
      appSecret: app.appSecret,
      body,
    });
    return {
      query,
      headers: {
        'x-tts-access-token': token.accessToken,
      },
      credentialVersion: token.version,
      method: checkedMethod,
    };
  }
}
