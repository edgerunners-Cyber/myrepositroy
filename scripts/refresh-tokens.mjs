import { getValidToken } from './token-manager.mjs';

const args = new Set(process.argv.slice(2));
const force = args.has('--force');
const allowed = new Set(['--force']);
for (const arg of args) {
  if (!allowed.has(arg)) {
    throw new Error(`Unsupported argument: ${arg}`);
  }
}

const results = [];
for (const region of ['MY', 'SG']) {
  try {
    const result = await getValidToken(region, { force });
    results.push({
      region,
      ok: true,
      refreshed: result.refreshed,
      expiresAtUtc: result.expiresAtUtc,
      remainingHours: Number((result.remainingMs / 3_600_000).toFixed(2)),
    });
  } catch (error) {
    results.push({
      region,
      ok: false,
      refreshed: false,
      error: String(error?.message || error).slice(0, 500),
    });
  }
}

const summary = {
  checkedAtUtc: new Date().toISOString(),
  autoRefreshLeadHours: 24,
  results,
};
console.log(JSON.stringify(summary));
process.exit(results.every((item) => item.ok) ? 0 : 1);
