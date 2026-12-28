import {
  registerShopAdsBindingEvidence,
  writeShopAdsBindingReport,
} from '../lib/ads-shop-binding.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

try {
  const report = await writeShopAdsBindingReport({
    pool: getPool(),
  });
  const evidence = await registerShopAdsBindingEvidence();
  const result = { ...report, evidence };
  if (!process.argv.includes('--quiet')) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
