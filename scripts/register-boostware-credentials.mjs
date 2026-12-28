import { closePool, withTransaction } from '../lib/postgres.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';

function parseArgs(argv) {
  return {
    activate: argv.includes('--activate'),
    displayName:
      argv.find((value) => value.startsWith('--display-name='))?.slice(15) ||
      'Boostware SG',
  };
}

function merchantRecord(json) {
  return json?.data && !Array.isArray(json.data) ? json.data : json;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const runtime = createWmsRuntime();
  const merchant = await runtime.client.requestBusiness({
    operationId: 'boostware.merchant.get',
  });
  const record = merchantRecord(merchant.json);
  const merchantId =
    typeof record?.merchantId === 'string' ? record.merchantId.trim() : '';
  if (!merchantId || merchantId.length > 200) {
    throw new Error('Boostware merchant id missing or invalid');
  }
  const businessName =
    typeof record?.businessName === 'string' && record.businessName.trim()
      ? record.businessName.trim().slice(0, 200)
      : options.displayName;

  const result = await withTransaction(async (client) => {
    const account = await client.query(
      `INSERT INTO wms.source_account (
           provider_code, external_tenant_id, display_name, region, timezone,
           default_currency, credential_ref, enabled, metadata
       )
       VALUES ('boostware', $1, $2, 'SG', 'Asia/Singapore', 'SGD',
               'dpapi:wms/boostware', false, $3::jsonb)
       ON CONFLICT (provider_code, external_tenant_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           region = EXCLUDED.region,
           timezone = EXCLUDED.timezone,
           default_currency = EXCLUDED.default_currency,
           credential_ref = EXCLUDED.credential_ref,
           metadata = wms.source_account.metadata || EXCLUDED.metadata,
           updated_at = now()
       RETURNING source_account_id::text, provider_code,
                 external_tenant_id, enabled`,
      [
        merchantId,
        businessName,
        JSON.stringify({
          verified_via: 'boostware.merchant.get',
          credential_ref: 'dpapi:wms/boostware',
        }),
      ],
    );
    const sourceAccount = account.rows[0];

    if (options.activate) {
      await client.query(
        `UPDATE wms.provider
            SET enabled = true, updated_at = now()
          WHERE provider_code = 'boostware'`,
      );
      await client.query(
        `UPDATE wms.source_account
            SET enabled = true, updated_at = now()
          WHERE source_account_id = $1`,
        [sourceAccount.source_account_id],
      );
      for (const capability of Object.keys(runtime.manifest.capabilities)) {
        const mode = [
          'inventory_balance',
          'inbound_order',
          'outbound_order',
          'shipment_package',
          'tracking',
          'return_order',
          'return_receipt',
        ].includes(capability)
          ? 'snapshot_and_event'
          : 'snapshot';
        await client.query(
          `INSERT INTO wms.provider_capability (
               source_account_id, capability_code, support_status,
               delivery_mode, semantics, verified_at
           )
           VALUES ($1, $2, 'supported', $3, $4::jsonb, now())
           ON CONFLICT (source_account_id, capability_code) DO UPDATE SET
               support_status = EXCLUDED.support_status,
               delivery_mode = EXCLUDED.delivery_mode,
               semantics = EXCLUDED.semantics,
               verified_at = now(),
               updated_at = now()`,
          [
            sourceAccount.source_account_id,
            capability,
            mode,
            JSON.stringify({ manifest_version: runtime.manifest.adapterVersion }),
          ],
        );
      }
      sourceAccount.enabled = true;
    }
    return sourceAccount;
  });

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      registered_at: new Date().toISOString(),
      activation_requested: options.activate,
      source_account: result,
    })}\n`,
  );
}

try {
  await main();
} finally {
  await closePool();
}
