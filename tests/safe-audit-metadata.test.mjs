import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSafeAuditMetadata } from '../lib/safe-audit-metadata.mjs';

test('audit metadata accepts bounded plain JSON values', () => {
  const metadata = {
    sourceType: 'data_platform_anomaly',
    status: 'failed',
    verified: true,
    count: 3,
    nested: { cardId: '123', values: ['a', null] },
  };
  assert.equal(assertSafeAuditMetadata(metadata), metadata);
});

test('audit metadata rejects credentials, unsafe text and invalid shapes', () => {
  assert.throws(
    () => assertSafeAuditMetadata(null),
    /must be an object/,
  );
  assert.throws(
    () => assertSafeAuditMetadata([]),
    /must be an object/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ apiKey: 'secret' }),
    /Credential field forbidden|contains unsafe text/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ note: 'Bearer secret' }),
    /unsafe text/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ note: 'token=secret' }),
    /unsafe text/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ note: 'https://example.test/a' }),
    /unsafe text/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ note: 'operator@example.test' }),
    /unsafe text/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ count: Number.NaN }),
    /finite numbers only/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ value: new Date() }),
    /JSON values only/,
  );
  assert.throws(
    () => assertSafeAuditMetadata({ value: 'x'.repeat(4097) }),
    /too large/,
  );
});

test('audit metadata rejects circular references', () => {
  const value = {};
  value.self = value;
  assert.throws(
    () => assertSafeAuditMetadata(value),
    /circular value/,
  );
});
