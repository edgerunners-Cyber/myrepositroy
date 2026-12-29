import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  loadProviderManifests,
  validateProviderManifest,
} from '../lib/wms-provider-contract.mjs';

const providerRoot = path.join(projectRoot, 'config', 'wms', 'providers');

async function main() {
  const loaded = loadProviderManifests(providerRoot);
  const invalid = loaded
    .map(({ manifestPath, manifest }) => ({
      file: path.basename(manifestPath),
      errors: validateProviderManifest(manifest),
    }))
    .filter((entry) => entry.errors.length > 0);
  if (invalid.length > 0) {
    throw new Error(`Invalid WMS provider manifests: ${JSON.stringify(invalid)}`);
  }

  const registered = await withTransaction(async (client) => {
    const results = [];
    for (const { manifestPath, manifest } of loaded) {
      const manifestSha256 = crypto
        .createHash('sha256')
        .update(fs.readFileSync(manifestPath))
        .digest('hex');
      const existing = await client.query(
        `SELECT manifest_sha256
           FROM wms.provider
          WHERE provider_code = $1`,
        [manifest.providerCode],
      );
      const manifestChanged = Boolean(
        existing.rows[0]
        && existing.rows[0].manifest_sha256 !== manifestSha256,
      );
      const result = await client.query(
        `INSERT INTO wms.provider (
             provider_code,
             display_name,
             adapter_version,
             documentation_url,
             openapi_url,
             documentation_version,
             manifest_sha256,
             enabled
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, false)
         ON CONFLICT (provider_code) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             adapter_version = EXCLUDED.adapter_version,
             documentation_url = EXCLUDED.documentation_url,
             openapi_url = EXCLUDED.openapi_url,
             documentation_version = EXCLUDED.documentation_version,
             manifest_sha256 = EXCLUDED.manifest_sha256,
             enabled = CASE
                 WHEN wms.provider.manifest_sha256 IS DISTINCT FROM
                      EXCLUDED.manifest_sha256
                 THEN false
                 ELSE wms.provider.enabled
             END,
             updated_at = now()
         RETURNING provider_code, adapter_version, enabled, manifest_sha256`,
        [
          manifest.providerCode,
          manifest.displayName,
          manifest.adapterVersion,
          manifest.documentation.documentationUrl,
          manifest.documentation.openApiUrl,
          manifest.documentation.apiVersion,
          manifestSha256,
        ],
      );
      if (manifestChanged) {
        await client.query(
          `UPDATE wms.source_account
              SET enabled = false,
                  updated_at = now()
            WHERE provider_code = $1`,
          [manifest.providerCode],
        );
      }
      results.push({
        ...result.rows[0],
        manifest_changed: manifestChanged,
      });
    }
    return results;
  });

  process.stdout.write(
    `${JSON.stringify({ ok: true, providers: registered })}\n`,
  );
}

try {
  await main();
} finally {
  await closePool();
}
