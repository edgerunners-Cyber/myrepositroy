import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { closePool, getPool } from '../lib/postgres.mjs';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), '..');
const outputArgument = process.argv
  .slice(2)
  .find((argument) => argument.startsWith('--output='));
const outputPath = path.resolve(
  projectRoot,
  outputArgument?.slice('--output='.length) ||
    'reports/SG-A1-maintenance-evidence-v1.json',
);
const writeOutput = process.argv.includes('--write');

const audits = [
  ['orders', 'scripts/audit-orders.mjs'],
  ['packages', 'scripts/audit-packages.mjs'],
  ['tracking', 'scripts/audit-tracking.mjs'],
  ['products', 'scripts/audit-products.mjs'],
  ['afterSales', 'scripts/audit-after-sales.mjs'],
];

async function runAudit(name, script) {
  try {
    const result = await execFileAsync(process.execPath, [script], {
      cwd: projectRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    const parsed = JSON.parse(result.stdout.trim());
    if (!parsed?.ok) {
      throw new Error(`${name} returned ok=${String(parsed?.ok)}`);
    }
    return {
      command: `node ${script}`,
      exit_code: 0,
      result: parsed,
    };
  } catch (error) {
    const exitCode = Number.isInteger(error?.code) ? error.code : 1;
    const stdout = String(error?.stdout || '').trim().slice(-4000);
    const stderr = String(error?.stderr || error?.message || '').trim().slice(-4000);
    throw new Error(
      `Audit failed: ${name}; exit=${exitCode}; stdout=${stdout}; stderr=${stderr}`,
    );
  }
}

try {
  const shopResult = await getPool().query(
    `SELECT shop_id, shop_name
     FROM meta.authorized_shop
     WHERE region = 'SG' AND selected AND authorized
     LIMIT 1`,
  );
  const shop = shopResult.rows[0];
  if (!shop) {
    throw new Error('No selected authorized SG shop');
  }

  const auditEntries = await Promise.all(
    audits.map(async ([name, script]) => [name, await runAudit(name, script)]),
  );
  const auditResults = Object.fromEntries(auditEntries);

  const recentRuns = await getPool().query(
    `SELECT run_id::text, command, status, started_at, completed_at, metadata
     FROM meta.ingestion_run
     WHERE region = 'SG'
       AND command = ANY($1::text[])
     ORDER BY started_at DESC
     LIMIT 30`,
    [[
      'collect/orders',
      'collect/products',
      'collect/packages',
      'collect/tracking',
      'collect/after-sales',
    ]],
  );

  const shopStreams = await getPool().query(
    `SELECT s.stream_key, s.dataset, s.schedule_minutes, s.sla_minutes,
            s.collector_command, ss.checked_at, ss.status,
            ss.last_observed_at, ss.age_seconds, ss.sla_seconds,
            ss.row_count, ss.latest_run_id::text
     FROM ops.stream s
     JOIN ops.stream_status ss ON ss.stream_key = s.stream_key
     WHERE s.domain = 'shop'
       AND s.region = 'SG'
       AND s.account_ref = $1
     ORDER BY s.stream_key`,
    [shop.shop_id],
  );

  const openShopWorkOrders = await getPool().query(
    `SELECT w.work_order_id::text, w.severity, w.category, w.stream_key,
            w.title, w.summary, w.status, w.detected_at, w.last_seen_at,
            w.occurrence_count
     FROM ops.work_order w
     JOIN ops.stream s ON s.stream_key = w.stream_key
     WHERE w.status = 'open'
       AND s.domain = 'shop'
       AND s.region = 'SG'
       AND s.account_ref = $1
     ORDER BY w.severity, w.work_order_id`,
    [shop.shop_id],
  );

  const outOfScopeResult = await getPool().query(
    `SELECT COUNT(*)::int AS open_ads_work_orders
     FROM ops.work_order w
     JOIN ops.stream s ON s.stream_key = w.stream_key
     WHERE w.status = 'open'
       AND s.domain = 'ads'`,
  );

  const maintenanceResult = await getPool().query(
    `SELECT maintenance_run_id::text, trigger_source, status, started_at,
            completed_at, duration_ms, summary, error_message
     FROM ops.maintenance_run
     ORDER BY started_at DESC
     LIMIT 1`,
  );
  const maintenance = maintenanceResult.rows[0] || null;
  const maintenanceSummary = maintenance?.summary || {};
  const shopIntegrity = Array.isArray(maintenanceSummary.integrity?.byStream)
    ? maintenanceSummary.integrity.byStream.filter((item) =>
        String(item.streamKey || '').startsWith('shop.sg.'),
      )
    : [];
  const shopChangeEvents = Array.isArray(maintenanceSummary.changeEvents?.byStream)
    ? maintenanceSummary.changeEvents.byStream.filter((item) =>
        String(item.streamKey || '').startsWith('shop.sg.'),
      )
    : [];
  const shopStatusFresh =
    shopStreams.rows.length > 0 &&
    shopStreams.rows.every((stream) => stream.status === 'fresh');
  const shopIntegrityOk =
    shopIntegrity.length > 0 &&
    shopIntegrity.every((stream) => stream.ok && stream.findings === 0);
  const gate = {
    ok:
      shopStatusFresh &&
      shopIntegrityOk &&
      openShopWorkOrders.rows.length === 0,
    assertions: {
      all_audits_ok: auditEntries.every(([, audit]) => audit.result.ok),
      all_shop_streams_fresh: shopStatusFresh,
      all_shop_integrity_ok: shopIntegrityOk,
      no_open_shop_work_orders: openShopWorkOrders.rows.length === 0,
    },
  };

  const report = {
    report_version: 'tiktok-shop-a1-maintenance-evidence-v1',
    generated_at: new Date().toISOString(),
    scope: {
      region: 'SG',
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      official_source_only: true,
      included: [
        'orders',
        'products',
        'skus',
        'inventory',
        'order_lines',
        'fulfillment_packages',
        'tracking',
        'after_sales',
        'ops_maintenance',
      ],
      excluded: [
        'warehouse_domain',
        'finance_and_real_cost',
        'marketing_api_collection',
        'ads_writes',
      ],
    },
    gate,
    audits: auditResults,
    recent_shop_api_runs: recentRuns.rows,
    shop_streams: shopStreams.rows,
    open_shop_work_orders: openShopWorkOrders.rows,
    latest_maintenance: maintenance
      ? {
          maintenance_run_id: maintenance.maintenance_run_id,
          trigger_source: maintenance.trigger_source,
          status: maintenance.status,
          started_at: maintenance.started_at,
          completed_at: maintenance.completed_at,
          duration_ms: maintenance.duration_ms,
          error_message: maintenance.error_message,
          stream_status: maintenanceSummary.streamStatus || null,
          work_orders: maintenanceSummary.workOrders || null,
          integrity: {
            errors: maintenanceSummary.integrity?.errors || [],
            findings: maintenanceSummary.integrity?.findings ?? null,
            by_shop_stream: shopIntegrity,
          },
          change_events: {
            errors: maintenanceSummary.changeEvents?.errors || [],
            inserted: maintenanceSummary.changeEvents?.inserted ?? null,
            by_shop_stream: shopChangeEvents,
          },
        }
      : null,
    out_of_scope: {
      open_ads_work_orders:
        outOfScopeResult.rows[0]?.open_ads_work_orders ?? null,
      note: 'Ads legacy MCP failures do not block the A1 Shop gate.',
    },
  };

  if (writeOutput) {
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({
    ok: gate.ok,
    output: path.relative(projectRoot, outputPath).split(path.sep).join('/'),
    written: writeOutput,
    generated_at: report.generated_at,
    gate,
  }));
  if (!gate.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
