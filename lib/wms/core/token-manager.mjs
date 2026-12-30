const STATE_SECRET = 'token-state';

function parseJsonSecret(value) {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeTokenExpiry(expiresIn, nowMs) {
  const numeric =
    typeof expiresIn === 'number'
      ? expiresIn
      : typeof expiresIn === 'string' && /^\d+$/.test(expiresIn)
        ? Number(expiresIn)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error('Invalid WMS token expiry');
  }
  // Unix seconds are about 1e9 today. Durations are normally days, not decades.
  if (numeric >= 1_000_000_000) {
    return Math.trunc(numeric * 1000);
  }
  return nowMs + Math.trunc(numeric * 1000);
}

export class WmsTokenManager {
  constructor({
    vault,
    tokenTransport,
    refreshBeforeExpirySeconds = 86400,
    clock = () => Date.now(),
  }) {
    if (!vault || typeof tokenTransport !== 'function') {
      throw new Error('WMS token manager dependencies missing');
    }
    this.vault = vault;
    this.tokenTransport = tokenTransport;
    this.refreshBeforeExpiryMs = refreshBeforeExpirySeconds * 1000;
    this.clock = clock;
    this.state = null;
    this.pendingRefresh = null;
  }

  loadState() {
    if (this.state) {
      return this.state;
    }
    const stored = parseJsonSecret(this.vault.getSecret(STATE_SECRET));
    if (stored?.accessToken && stored?.expiresAt) {
      this.state = stored;
    }
    return this.state;
  }

  saveState(payload, nowMs) {
    const accessToken = payload?.accessToken;
    if (typeof accessToken !== 'string' || !accessToken) {
      throw new Error('WMS token response missing accessToken');
    }
    const expiresAt = normalizeTokenExpiry(payload.expiresIn, nowMs);
    const previous = this.loadState();
    this.state = {
      accessToken,
      expiresAt,
      refreshToken:
        typeof payload.refreshToken === 'string' && payload.refreshToken
          ? payload.refreshToken
          : previous?.refreshToken ?? null,
      tokenType:
        typeof payload.tokenType === 'string' && payload.tokenType
          ? payload.tokenType
          : previous?.tokenType ?? 'Bearer',
    };
    this.vault.setSecret(STATE_SECRET, JSON.stringify(this.state));
    return this.state;
  }

  credentials() {
    const apiKey = this.vault.getSecret('api-key');
    const secretKey = this.vault.getSecret('secret-key');
    if (!apiKey || !secretKey) {
      throw new Error('WMS credentials not registered');
    }
    return { apiKey, secretKey };
  }

  async connect() {
    const { apiKey, secretKey } = this.credentials();
    const response = await this.tokenTransport({
      path: '/token/connect',
      body: {
        apiKey,
        secretKey,
        grantType: 'client_credentials',
      },
    });
    return this.saveState(response, this.clock());
  }

  async refresh() {
    const state = this.loadState();
    if (!state?.refreshToken) {
      return this.connect();
    }
    const { apiKey } = this.credentials();
    try {
      const response = await this.tokenTransport({
        path: '/token/refresh-token',
        body: {
          apiKey,
          grantType: 'refresh_token',
          refreshToken: state.refreshToken,
        },
      });
      return this.saveState(response, this.clock());
    } catch {
      // A rejected refresh token must not make an otherwise valid credential
      // unusable. Reconnect performs a fresh client-credentials exchange.
      return this.connect();
    }
  }

  async ensureFresh() {
    const state = this.loadState();
    const now = this.clock();
    if (!state) {
      return this.connect();
    }
    if (state.expiresAt - now > this.refreshBeforeExpiryMs) {
      return state;
    }
    if (!this.pendingRefresh) {
      this.pendingRefresh = this.refresh().finally(() => {
        this.pendingRefresh = null;
      });
    }
    return this.pendingRefresh;
  }

  async getAccessToken() {
    return (await this.ensureFresh()).accessToken;
  }

  async forceRefresh() {
    if (!this.pendingRefresh) {
      this.pendingRefresh = this.refresh().finally(() => {
        this.pendingRefresh = null;
      });
    }
    return (await this.pendingRefresh).accessToken;
  }

  async watchOnce() {
    const apiKey = this.vault.getSecret('api-key');
    const secretKey = this.vault.getSecret('secret-key');
    if (!apiKey || !secretKey) {
      return {
        ok: true,
        configured: false,
        status: 'not_configured',
        refreshed: false,
        remainingSeconds: null,
      };
    }
    const before = this.loadState();
    const now = this.clock();
    try {
      const state = await this.ensureFresh();
      const remainingMs = state.expiresAt - now;
      return {
        ok: remainingMs > 0,
        configured: true,
        status: remainingMs > 0 ? 'healthy' : 'expired',
        refreshed: !before
          || before.expiresAt !== state.expiresAt
          || before.accessToken !== state.accessToken,
        remainingSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
      };
    } catch {
      const remainingMs = before ? before.expiresAt - now : 0;
      return {
        ok: remainingMs > 0,
        configured: true,
        status: remainingMs > 0 ? 'degraded' : 'expired',
        refreshed: false,
        remainingSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
      };
    }
  }
}
