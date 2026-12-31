import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('WMS hash repair archives duplicate observations without deleting history', () => {
  const sql = fs.readFileSync(
    path.resolve(
      'database',
      'migrations',
      '065_wms_hash_index_archive_repair.sql',
    ),
    'utf8',
  );
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/iu);
  assert.match(sql, /duplicate_archived_at timestamptz/iu);
  assert.match(sql, /DISABLE TRIGGER wms_item_source_record_append_only/iu);
  assert.match(sql, /ENABLE TRIGGER wms_item_source_record_append_only/iu);
  for (const name of [
    'wms_warehouse_source_hash_idx',
    'wms_item_source_hash_idx',
    'wms_inventory_balance_hash_idx',
    'wms_inventory_lot_hash_idx',
  ]) {
    assert.match(sql, new RegExp(name, 'u'));
  }
  assert.equal(
    (sql.match(/WHERE duplicate_archived_at IS NULL/gu) ?? []).length,
    4,
  );
});

test('PostgreSQL migration runner skips already recorded exact file versions', () => {
  const script = fs.readFileSync(
    path.resolve('scripts', 'apply-postgres-migrations.ps1'),
    'utf8',
  );
  assert.match(script, /meta\.schema_migration/iu);
  assert.match(script, /GetFileNameWithoutExtension/iu);
  assert.match(script, /\$skipped \+=/iu);
});
