function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

export class CredentialExpiryWatchdog {
  constructor({ sources = [] } = {}) {
    if (!Array.isArray(sources)) {
      throw new Error('Credential expiry watchdog sources invalid');
    }
    const names = new Set();
    for (const source of sources) {
      if (
        !plainObject(source)
        || typeof source.name !== 'string'
        || !/^[a-z][a-z0-9_.-]{2,79}$/.test(source.name)
        || typeof source.watch !== 'function'
        || names.has(source.name)
      ) {
        throw new Error('Credential expiry watchdog source invalid');
      }
      names.add(source.name);
    }
    this.sources = Object.freeze(
      sources.map(({ name, watch }) => Object.freeze({ name, watch })),
    );
  }

  async runOnce() {
    const settled = await Promise.all(this.sources.map(async ({ name, watch }) => {
      try {
        const result = await watch();
        return {
          name,
          ok: result?.ok !== false,
          status: result?.ok === false ? 'expired' : 'healthy',
          inspected: Number.isSafeInteger(result?.inspected)
            ? result.inspected
            : 1,
          refreshed: Number.isSafeInteger(result?.refreshed)
            ? result.refreshed
            : 0,
          degraded: Math.max(
            Number.isSafeInteger(result?.degraded) ? result.degraded : 0,
            result?.status === 'degraded' ? 1 : 0,
          ),
          results: Array.isArray(result?.results) ? result.results : [],
        };
      } catch {
        return {
          name,
          ok: false,
          status: 'failed',
          inspected: 1,
          refreshed: 0,
          degraded: 0,
          results: [],
        };
      }
    }));
    return {
      ok: settled.every((item) => item.ok),
      sources: settled,
      inspected: settled.reduce((sum, item) => sum + item.inspected, 0),
      refreshed: settled.reduce((sum, item) => sum + item.refreshed, 0),
      degraded: settled.reduce((sum, item) => sum + item.degraded, 0),
      failedSources: settled.filter((item) => !item.ok).length,
    };
  }
}
