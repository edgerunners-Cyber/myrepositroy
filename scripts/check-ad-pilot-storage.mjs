import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
try {
  const structure = await pool.query(
    `SELECT
       to_regclass('ad.parameter_card_version') IS NOT NULL AS parameter_card_table,
       to_regclass('ad.approval_record') IS NOT NULL AS approval_table,
       to_regclass('ad.report_import_batch') IS NOT NULL AS batch_table,
       to_regclass('ad.daily_fact') IS NOT NULL AS fact_table,
       to_regclass('ad.daily_fact_latest') IS NOT NULL AS latest_view,
       to_regclass('ad.change_log') IS NOT NULL AS change_log_table`,
  );
  const totals = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM ad.parameter_card_version) AS parameter_cards,
       (SELECT count(*)::int FROM ad.approval_record) AS approvals,
       (SELECT count(*)::int FROM ad.report_import_batch) AS import_batches,
       (SELECT count(*)::int FROM ad.daily_fact) AS fact_rows,
       (SELECT count(*)::int FROM ad.daily_fact_latest) AS latest_rows,
       (SELECT count(*)::int FROM ad.change_log) AS change_log_rows`,
  );
  const structuralFlags = Object.values(structure.rows[0]);
  const structureOk =
    structuralFlags.length === 6 &&
    structuralFlags.every((value) => value === true);
  const totalsRow = totals.rows[0];
  const latestPolicyOk =
    totalsRow.latest_rows <= totalsRow.fact_rows &&
    (totalsRow.fact_rows > 0 || totalsRow.latest_rows === 0);
  const output = {
    structure_ok: structureOk,
    latest_policy_ok: latestPolicyOk,
    structure: structure.rows[0],
    totals: totalsRow,
    interpretation:
      'Raw ad batches are append-only; default summaries must read ad.daily_fact_latest.',
  };
  console.log(JSON.stringify(output));
  if (!structureOk || !latestPolicyOk) {
    process.exitCode = 1;
  }
} finally {
  await closePool();
}
