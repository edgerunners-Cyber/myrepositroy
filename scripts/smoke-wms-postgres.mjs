import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  loadProviderManifests,
  validateProviderManifest,
} from '../lib/wms-provider-contract.mjs';

const providerPath = path.join(
  projectRoot,
  'config',
  'wms',
  'providers',
  'boostware.json',
);
const [{ manifest }] = loadProviderManifests(path.dirname(providerPath));
assert.deepEqual(validateProviderManifest(manifest), []);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function expectDatabaseError(client, work, expectedCode, expectedText) {
  const savepoint = `wms_smoke_${crypto.randomUUID().replaceAll('-', '')}`;
  await client.query(`SAVEPOINT ${savepoint}`);
  let caught;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
  assert.ok(caught, 'expected database statement to fail');
  if (expectedCode) {
    assert.equal(caught.code, expectedCode, caught.message);
  }
  if (expectedText) {
    assert.match(caught.message, expectedText);
  }
}

async function runSmoke() {
  const pool = getPool();
  const client = await pool.connect();
  const sourceAccountId = crypto.randomUUID();
  const runOne = crypto.randomUUID();
  const runTwo = crypto.randomUUID();
  const runThree = crypto.randomUUID();
  const syntheticPayload = Buffer.from(
    JSON.stringify({ synthetic: true, case: sourceAccountId }),
  );
  const sourceObjectSha256 = sha256(syntheticPayload);
  const manifestSha256 = sha256(fs.readFileSync(providerPath));
  const hash = (value) => sha256(`${sourceAccountId}:${value}`);
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;

    await client.query(
      `INSERT INTO wms.provider (
           provider_code, display_name, adapter_version,
           documentation_url, openapi_url, documentation_version,
           manifest_sha256, enabled
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, false)
       ON CONFLICT (provider_code) DO NOTHING`,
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
    await client.query(
      `INSERT INTO wms.source_account (
           source_account_id, provider_code, external_tenant_id,
           display_name, region, timezone, default_currency, enabled
       )
       VALUES ($1, 'boostware', $2, 'WMS rollback smoke', 'SG',
               'Asia/Singapore', 'SGD', false)`,
      [sourceAccountId, `smoke-${sourceAccountId}`],
    );
    await client.query(
      `INSERT INTO meta.source_object (
           sha256, object_rel_path, byte_size, content_type, immutable
       )
       VALUES ($1, $2, $3, 'application/json', true)`,
      [
        sourceObjectSha256,
        `smoke/wms-${sourceAccountId}.json`,
        syntheticPayload.byteLength,
      ],
    );
    for (const [runId, dataset] of [
      [runOne, 'wms_fulfillment'],
      [runTwo, 'wms_fulfillment'],
      [runThree, 'wms_fulfillment'],
    ]) {
      await client.query(
        `INSERT INTO wms.sync_run (
             run_id, provider_code, source_account_id, dataset, sync_mode,
             status, started_at, adapter_version, schema_version
         )
         VALUES ($1, 'boostware', $2, $3, 'reconciliation',
                 'running', now(), $4, 1)`,
        [runId, sourceAccountId, dataset, manifest.adapterVersion],
      );
    }

    const observationTail = [
      'boostware',
      sourceAccountId,
      'synthetic://boostware/smoke',
      sourceObjectSha256,
      manifest.adapterVersion,
    ];

    async function insertObservation(table, columns, values, runId) {
      const columnSql = [
        'provider_code',
        'source_account_id',
        ...columns,
        'run_id',
        'source_endpoint',
        'source_object_sha256',
        'adapter_version',
        'schema_version',
      ];
      const placeholders = columnSql.map((_, index) => `$${index + 1}`);
      const parameters = [
        observationTail[0],
        observationTail[1],
        ...values,
        runId,
        observationTail[2],
        observationTail[3],
        observationTail[4],
        1,
      ];
      return client.query(
        `INSERT INTO wms.${table} (${columnSql.join(', ')})
         VALUES (${placeholders.join(', ')})`,
        parameters,
      );
    }

    await insertObservation(
      'inbound_order_observation',
      [
        'external_asn_id',
        'external_warehouse_id',
        'native_status',
        'record_hash',
        'fetched_at',
      ],
      ['ASN-1', 'WH-1', 'OPEN', hash('asn-1:v1'), '2026-12-28T00:00:00Z'],
      runOne,
    );
    await insertObservation(
      'inbound_line_observation',
      [
        'external_asn_id',
        'external_line_id',
        'external_product_id',
        'external_sku',
        'expected_quantity',
        'accepted_quantity',
        'measure_unit',
        'record_hash',
        'fetched_at',
      ],
      [
        'ASN-1', 'ASN-L1', 'P-1', 'SKU-1', 10, 0, 'unit',
        hash('asn-line-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'receipt_line_observation',
      [
        'external_grn_id',
        'external_receipt_line_id',
        'external_asn_id',
        'external_asn_line_id',
        'external_warehouse_id',
        'accepted_quantity',
        'measure_unit',
        'record_hash',
        'fetched_at',
      ],
      [
        'GRN-1', 'GRN-L1', 'ASN-1', 'ASN-L1', 'WH-1', 10, 'unit',
        hash('grn-line-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'outbound_order_observation',
      [
        'external_order_id', 'external_warehouse_id', 'native_status',
        'record_hash', 'fetched_at',
      ],
      ['OUT-1', 'WH-1', 'ALLOCATED', hash('out-1:v1'), '2026-12-28T00:00:00Z'],
      runOne,
    );
    await insertObservation(
      'outbound_line_observation',
      [
        'external_order_id', 'external_line_id', 'external_product_id',
        'external_sku', 'ordered_quantity', 'shipped_quantity',
        'measure_unit', 'record_hash', 'fetched_at',
      ],
      [
        'OUT-1', 'OUT-L1', 'P-1', 'SKU-1', 1, 1, 'unit',
        hash('out-line-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'shipment_package_observation',
      [
        'external_package_id', 'external_order_id', 'external_warehouse_id',
        'carrier_name', 'tracking_number', 'native_status',
        'record_hash', 'fetched_at',
      ],
      [
        'PKG-1', 'OUT-1', 'WH-1', 'Synthetic Carrier', 'TRACK-SYNTHETIC-1',
        'SHIPPED', hash('pkg-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'shipment_package_line_observation',
      [
        'external_package_id', 'package_line_key', 'external_order_id',
        'external_order_line_id', 'external_sku', 'quantity',
        'measure_unit', 'record_hash', 'fetched_at',
      ],
      [
        'PKG-1', 'PKG-L1', 'OUT-1', 'OUT-L1', 'SKU-1', 1, 'unit',
        hash('pkg-line-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'tracking_event_observation',
      [
        'external_package_id', 'event_key', 'native_event_code',
        'native_event_text', 'event_at', 'record_hash', 'fetched_at',
      ],
      [
        'PKG-1', 'EVENT-1', 'SHIPPED', 'Synthetic shipped event',
        '2026-12-28T00:10:00Z', hash('track-1:v1'), '2026-12-28T00:15:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'return_order_observation',
      [
        'external_return_id', 'external_original_order_id',
        'external_warehouse_id', 'native_status', 'record_hash', 'fetched_at',
      ],
      [
        'RET-1', 'OUT-1', 'WH-1', 'RECEIVED', hash('ret-1:v1'),
        '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'return_line_observation',
      [
        'external_return_id', 'external_return_line_id',
        'external_order_line_id', 'external_sku', 'requested_quantity',
        'received_quantity', 'accepted_quantity', 'measure_unit',
        'record_hash', 'fetched_at',
      ],
      [
        'RET-1', 'RET-L1', 'OUT-L1', 'SKU-1', 1, 1, 1, 'unit',
        hash('ret-line-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'return_receipt_line_observation',
      [
        'external_grr_id', 'external_receipt_line_id',
        'external_return_id', 'external_return_line_id',
        'external_warehouse_id', 'received_quantity', 'accepted_quantity',
        'measure_unit', 'record_hash', 'fetched_at',
      ],
      [
        'GRR-1', 'GRR-L1', 'RET-1', 'RET-L1', 'WH-1', 1, 1, 'unit',
        hash('grr-line-1:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    await insertObservation(
      'return_receipt_line_observation',
      [
        'external_grr_id', 'external_receipt_line_id',
        'external_return_id', 'external_return_line_id',
        'external_warehouse_id', 'received_quantity', 'accepted_quantity',
        'measure_unit', 'record_hash', 'fetched_at',
      ],
      [
        'GRR-1', 'GRR-L1', 'RET-2', null, 'WH-1', 1, 1, 'unit',
        hash('grr-line-2:v1'), '2026-12-28T00:00:00Z',
      ],
      runOne,
    );
    const sharedReceiptRows = await client.query(
      `SELECT count(*)::int AS count
         FROM wms.return_receipt_line_observation
        WHERE source_account_id = $1
          AND external_grr_id = 'GRR-1'
          AND external_receipt_line_id = 'GRR-L1'
          AND run_id = $2`,
      [sourceAccountId, runOne],
    );
    assert.equal(sharedReceiptRows.rows[0].count, 2);
    await expectDatabaseError(
      client,
      () =>
        insertObservation(
          'return_receipt_line_observation',
          [
            'external_grr_id', 'external_receipt_line_id',
            'external_return_id', 'external_return_line_id',
            'external_warehouse_id', 'received_quantity',
            'accepted_quantity', 'measure_unit', 'record_hash', 'fetched_at',
          ],
          [
            'GRR-1', 'GRR-L1', 'RET-1', null, 'WH-1', 1, 1,
            'unit', hash('grr-line-1:duplicate'), '2026-12-28T00:00:00Z',
          ],
          runOne,
        ),
      '23505',
    );

    const views = [
      'inbound_order_current_v1',
      'inbound_line_current_v1',
      'receipt_line_current_v1',
      'outbound_order_current_v1',
      'outbound_line_current_v1',
      'shipment_package_current_v1',
      'shipment_package_line_current_v1',
      'tracking_event_current_v1',
      'return_order_current_v1',
      'return_line_current_v1',
      'return_receipt_line_current_v1',
    ];
    for (const view of views) {
      const result = await client.query(
        `SELECT count(*)::int AS count
           FROM wms.${view}
          WHERE source_account_id = $1`,
        [sourceAccountId],
      );
      assert.equal(result.rows[0].count, 1, `${view} should expose one row`);
    }

    // A -> B -> A: a later run may legally return to an earlier content hash.
    // Migration 031 removed the hash-only unique key, so all three versions
    // must be accepted as separate append-only observations.
    await insertObservation(
      'inbound_order_observation',
      [
        'external_asn_id',
        'external_warehouse_id',
        'native_status',
        'record_hash',
        'fetched_at',
      ],
      [
        'ASN-1',
        'WH-1',
        'RECEIVING',
        hash('asn-1:v2'),
        '2026-12-28T00:10:00Z',
      ],
      runTwo,
    );
    await insertObservation(
      'inbound_order_observation',
      [
        'external_asn_id',
        'external_warehouse_id',
        'native_status',
        'record_hash',
        'fetched_at',
      ],
      ['ASN-1', 'WH-1', 'OPEN', hash('asn-1:v1'), '2026-12-28T00:20:00Z'],
      runThree,
    );
    const asnVersions = await client.query(
      `SELECT count(*)::int AS count
         FROM wms.inbound_order_observation
        WHERE source_account_id = $1
          AND external_asn_id = 'ASN-1'`,
      [sourceAccountId],
    );
    assert.equal(
      asnVersions.rows[0].count,
      3,
      'A -> B -> A must persist three append-only versions',
    );
    const reverted = await client.query(
      `SELECT native_status, record_hash
         FROM wms.inbound_order_current_v1
        WHERE source_account_id = $1
          AND external_asn_id = 'ASN-1'`,
      [sourceAccountId],
    );
    assert.equal(reverted.rows[0].native_status, 'OPEN');
    assert.equal(reverted.rows[0].record_hash, hash('asn-1:v1'));

    await insertObservation(
      'inbound_line_observation',
      [
        'external_asn_id',
        'external_line_id',
        'external_product_id',
        'external_sku',
        'expected_quantity',
        'accepted_quantity',
        'measure_unit',
        'record_hash',
        'fetched_at',
      ],
      [
        'ASN-1', 'ASN-L1', 'P-1', 'SKU-1', 10, 10, 'unit',
        hash('asn-line-1:v2'), '2026-12-28T00:10:00Z',
      ],
      runTwo,
    );
    const latest = await client.query(
      `SELECT accepted_quantity
         FROM wms.inbound_line_current_v1
        WHERE source_account_id = $1
          AND external_asn_id = 'ASN-1'
          AND external_line_id = 'ASN-L1'`,
      [sourceAccountId],
    );
    assert.equal(Number(latest.rows[0].accepted_quantity), 10);

    await expectDatabaseError(
      client,
      () =>
        client.query(
          `UPDATE wms.inbound_order_observation
              SET native_status = 'MUTATED'
            WHERE source_account_id = $1`,
          [sourceAccountId],
        ),
      'P0001',
      /append-only/,
    );
    await expectDatabaseError(
      client,
      () =>
        client.query(
          `DELETE FROM wms.return_receipt_line_observation
            WHERE source_account_id = $1`,
          [sourceAccountId],
        ),
      'P0001',
      /append-only/,
    );
    await expectDatabaseError(
      client,
      () =>
        client.query(
          `INSERT INTO wms.external_record_link (
               left_domain, left_record_type, left_record_key,
               right_domain, right_record_type, right_record_key,
               status, valid_from
           )
           VALUES ('tiktok', 'order', 'T-1', 'wms', 'outbound_order', 'OUT-1',
                   'approved', now())`,
        ),
      '23514',
    );

    const forbiddenColumns = await client.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'wms'
          AND column_name IN (
              'recipientname', 'recipientnumber', 'recipientemail',
              'recipientaddress', 'shippinglabelurl', 'epodurls'
          )`,
    );
    assert.equal(forbiddenColumns.rowCount, 0);

    const triggers = await client.query(
      `SELECT count(*)::int AS count
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'wms'
          AND NOT t.tgisinternal
          AND t.tgname LIKE '%\\_append\\_only' ESCAPE '\\'
          AND c.relname = ANY (ARRAY[
              'inbound_order_observation',
              'inbound_line_observation',
              'receipt_line_observation',
              'outbound_order_observation',
              'outbound_line_observation',
              'shipment_package_observation',
              'shipment_package_line_observation',
              'tracking_event_observation',
              'return_order_observation',
              'return_line_observation',
              'return_receipt_line_observation'
          ])`,
    );
    assert.equal(triggers.rows[0].count, 11);

    await client.query('ROLLBACK');
    transactionOpen = false;
    const residual = await client.query(
      `SELECT count(*)::int AS count
         FROM wms.source_account
        WHERE source_account_id = $1`,
      [sourceAccountId],
    );
    assert.equal(residual.rows[0].count, 0);
    return {
      ok: true,
      rolled_back: true,
      views_verified: views.length,
      append_only_triggers: triggers.rows[0].count,
    };
  } catch (error) {
    if (transactionOpen) {
      await client.query('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }
}

try {
  const result = await runSmoke();
  const report = {
    report_version: 'wms-postgres-smoke-v1',
    generated_at: new Date().toISOString(),
    status: 'passed',
    command: 'npm run wms:smoke',
    scope: {
      provider_code: 'boostware',
      data_source: 'synthetic',
      real_credentials_used: false,
      external_api_calls: 0,
      actual_business_write: false,
    },
    transaction: {
      outcome: 'rolled_back',
      persisted_rows_after_rollback: 0,
    },
    checks: {
      current_views_verified: result.views_verified,
      append_only_triggers_verified: result.append_only_triggers,
      hash_reversion_a_b_a_allowed: true,
      shared_receipt_line_scoped_by_return: true,
      duplicate_receipt_line_in_same_return_rejected: true,
      reversion_exposes_latest_version: true,
      changed_record_created_new_version: true,
      current_view_refreshed: true,
      update_rejected: true,
      delete_rejected: true,
      approved_cross_domain_link_requires_reviewer: true,
      forbidden_pii_and_label_columns_absent: true,
    },
  };
  const reportPath = path.join(
    projectRoot,
    'reports',
    'wms-postgres-smoke-v1.json',
  );
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  await closePool();
}
