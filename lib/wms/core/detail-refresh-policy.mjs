export const DETAIL_KEY_SQL = Object.freeze({
  product: "split_part(record_key, ':', 1)",
  asn: 'record_key',
  outbound_order: 'record_key',
  return_order: 'record_key',
});

export function resolveDetailConcurrency(requestedConcurrency, maxConcurrency) {
  const concurrency =
    requestedConcurrency === null ? maxConcurrency : requestedConcurrency;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > maxConcurrency
  ) {
    throw new Error(
      `--concurrency must be between 1 and ${maxConcurrency}`,
    );
  }
  return concurrency;
}

export async function idsToRefresh(pool, sourceAccountId, dataset) {
  const expression = DETAIL_KEY_SQL[dataset];
  if (!expression) {
    return [];
  }
  const result = await pool.query(
    `SELECT pending.external_id
       FROM (
         SELECT ${expression} AS external_id, latest.fetched_at
           FROM (
             SELECT DISTINCT ON (record_key)
                    record_key, change_kind, fetched_at
               FROM wms.change_event
              WHERE source_account_id = $1
                AND dataset = $2
              ORDER BY record_key, change_event_id DESC
           ) latest
          WHERE latest.change_kind <> 'removed'
            AND NOT EXISTS (
              SELECT 1
                FROM wms.sync_stage stage
                JOIN wms.sync_run run ON run.run_id = stage.run_id
               WHERE run.source_account_id = $1
                 AND run.dataset = $2
                 AND run.sync_mode = 'detail_refresh'
                 AND run.status = 'succeeded'
                 AND stage.record_key = latest.record_key
                 AND stage.staged_at >= latest.fetched_at
            )
       ) pending
      GROUP BY pending.external_id
      ORDER BY MIN(pending.fetched_at), pending.external_id`,
    [sourceAccountId, dataset],
  );
  return result.rows
    .map((row) => row.external_id)
    .filter((value) => typeof value === 'string' && value.length > 0);
}
