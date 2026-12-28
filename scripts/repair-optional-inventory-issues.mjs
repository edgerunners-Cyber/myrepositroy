import { closePool, withTransaction } from '../lib/postgres.mjs';

const affectedRunId = '099fa18b-02c1-43f2-8989-f17934d0d651';

await withTransaction(async (client) => {
  await client.query(
    `UPDATE quality.issue
     SET resolved_at = now(),
         details = details || '{"resolution":"optional_backorder_field_absent"}'::jsonb
     WHERE run_id = $1
       AND rule_code = 'INVENTORY_BACKORDER_INVALID'
       AND resolved_at IS NULL`,
    [affectedRunId],
  );
  await client.query(
    `UPDATE quality.run_metric
     SET metric_value = 0
     WHERE run_id = $1
       AND domain = 'product'
       AND metric_name = 'qualityIssues'`,
    [affectedRunId],
  );
});

console.log(JSON.stringify({ ok: true, affectedRunId }));
await closePool();
