import { commerceRecordHash } from '../lib/commerce-operations.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { recordHash } from '../lib/transform.mjs';

function groupRows(rows, identity, targetHash) {
  const groups = new Map();
  for (const row of rows) {
    const key = [...identity(row), targetHash(row)].join('|');
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

const pool = getPool();
let client;
try {
  client = await pool.connect();
  await client.query('BEGIN');
  const auxiliary = (
    await client.query(
      `SELECT snapshot_id, region, shop_id, dataset, entity_id, scope,
              record_hash, fetched_at, payload
         FROM core.commerce_auxiliary_snapshot
        ORDER BY snapshot_id
        FOR UPDATE`,
    )
  ).rows;
  let auxiliaryChanged = 0;
  let auxiliaryDeleted = 0;
  for (const group of groupRows(
    auxiliary,
    (row) => [
      row.region,
      row.shop_id,
      row.dataset,
      row.entity_id,
      row.scope,
    ],
    (row) => commerceRecordHash(row.payload),
  )) {
    const target = commerceRecordHash(group[0].payload);
    const keep = [...group]
      .sort((left, right) => {
        if (left.record_hash === target && right.record_hash !== target) return -1;
        if (right.record_hash === target && left.record_hash !== target) return 1;
        return Number(right.snapshot_id) - Number(left.snapshot_id);
      })[0];
    for (const row of group) {
      if (row.snapshot_id !== keep.snapshot_id) {
        await client.query(
          'DELETE FROM core.commerce_auxiliary_snapshot WHERE snapshot_id = $1',
          [row.snapshot_id],
        );
        auxiliaryDeleted += 1;
      }
    }
    if (keep.record_hash !== target) {
      await client.query(
        `UPDATE core.commerce_auxiliary_snapshot
            SET record_hash = $2
          WHERE snapshot_id = $1`,
        [keep.snapshot_id, target],
      );
      auxiliaryChanged += 1;
    }
  }

  const diagnoses = (
    await client.query(
      `SELECT diagnosis_id, region, shop_id, product_id, diagnosis_key,
              record_hash, observed_at, fetched_at, payload
         FROM core.product_diagnosis_observation_integrity_v1
        ORDER BY diagnosis_id
        FOR UPDATE`,
    )
  ).rows;
  let diagnosesChanged = 0;
  let diagnosesDeleted = 0;
  for (const group of groupRows(
    diagnoses,
    (row) => [
      row.region,
      row.shop_id,
      row.product_id,
      row.diagnosis_key,
    ],
    (row) => recordHash(row.payload),
  )) {
    const target = recordHash(group[0].payload);
    const keep = [...group]
      .sort((left, right) => {
        if (left.record_hash === target && right.record_hash !== target) return -1;
        if (right.record_hash === target && left.record_hash !== target) return 1;
        return new Date(right.observed_at).getTime()
          - new Date(left.observed_at).getTime()
          || Number(right.diagnosis_id) - Number(left.diagnosis_id);
      })[0];
    for (const row of group) {
      if (row.diagnosis_id !== keep.diagnosis_id) {
        await client.query(
          'DELETE FROM core.product_diagnosis_observation WHERE diagnosis_id = $1',
          [row.diagnosis_id],
        );
        diagnosesDeleted += 1;
      }
    }
    if (keep.record_hash !== target) {
      await client.query(
        `UPDATE core.product_diagnosis_observation
            SET record_hash = $2
          WHERE diagnosis_id = $1`,
        [keep.diagnosis_id, target],
      );
      diagnosesChanged += 1;
    }
  }
  await client.query('COMMIT');
  process.stdout.write(`${JSON.stringify({
    ok: true,
    auxiliary: {
      scanned: auxiliary.length,
      changed: auxiliaryChanged,
      duplicatesDeleted: auxiliaryDeleted,
    },
    diagnoses: {
      scanned: diagnoses.length,
      changed: diagnosesChanged,
      duplicatesDeleted: diagnosesDeleted,
    },
  })}\n`);
} catch (error) {
  if (client) await client.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  client?.release();
  await closePool();
}
