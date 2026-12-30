import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildOperationsNotification,
  createWebhookSender,
  deriveOperationalSnapshot,
} from '../lib/operations-notification.mjs';
import { main } from '../scripts/notify-operations.mjs';

const NOW = '2026-12-30T08:00:00.000Z';

function fixture(t, documents) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-notify-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  const inputs = [];
  documents.forEach((document, index) => {
    const relative = `reports/source-${index + 1}.json`;
    fs.writeFileSync(
      path.join(root, relative),
      `${JSON.stringify(document)}\n`,
      'utf8',
    );
    inputs.push(`--input=${relative}`);
  });
  return { root, inputs };
}

function sink() {
  let value = '';
  return {
    output: {
      write(chunk) {
        value += String(chunk);
      },
    },
    json() {
      return JSON.parse(value.trim());
    },
  };
}

test('operational snapshot keeps only safe summary fields', () => {
  const snapshot = deriveOperationalSnapshot({
    ok: true,
    status: 'ready_for_current_scope_with_declared_blockers',
    generated_at: NOW,
    checks: { a: true, b: false },
    declared_blockers: ['scope'],
    external_writes: 0,
    token: 'secret-token',
    webhook: 'https://secret.invalid/hook',
    email: 'owner@example.invalid',
    error: 'Bearer secret-value',
  }, 'reports/readiness.json');
  assert.deepEqual(snapshot, {
    label: 'readiness',
    severity: 'warning',
    ok: true,
    status: 'ready_for_current_scope_with_declared_blockers',
    generated_at: NOW,
    checks_passed: 1,
    checks_total: 2,
    declared_blockers: 1,
    external_writes: 0,
  });
  const serialized = JSON.stringify(snapshot);
  assert.equal(/secret-token|secret\.invalid|owner@example|Bearer secret-value/u.test(serialized), false);
});

test('notification selects highest severity and remains bounded', () => {
  const snapshots = [
    deriveOperationalSnapshot({ ok: true, status: 'healthy' }, 'a.json'),
    deriveOperationalSnapshot({ ok: true, status: 'ready_with_declared_blockers' }, 'b.json'),
    deriveOperationalSnapshot({ ok: false, status: 'failed' }, 'c.json'),
  ];
  const notification = buildOperationsNotification(snapshots, {
    now: new Date(NOW),
    maximumCharacters: 240,
  });
  assert.equal(notification.severity, 'critical');
  assert.equal(notification.counts.critical, 1);
  assert.equal(notification.source_count, 3);
  assert.ok(notification.text.length <= 240);
  assert.match(notification.text, /^\[TikTok Shop 系统运维\]\[CRITICAL\]/u);
});

test('dry-run never calls sender and returns safe summary', async (t) => {
  const fixtureData = fixture(t, [{
    ok: true,
    status: 'healthy',
    checks: { backup: true },
    webhook_url: 'https://secret.invalid/hook',
  }]);
  let sends = 0;
  const target = sink();
  const exitCode = await main([...fixtureData.inputs, '--json'], {
    root: fixtureData.root,
    output: target.output,
    now: new Date(NOW),
    sender: async () => {
      sends += 1;
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(sends, 0);
  const result = target.json();
  assert.equal(result.mode, 'dry_run');
  assert.equal(result.delivery.status, 'dry_run');
  assert.equal(result.text.includes('secret.invalid'), false);
});

test('configured webhook sends once without exposing its URL', async (t) => {
  const fixtureData = fixture(t, [{ ok: true, status: 'healthy' }]);
  const calls = [];
  const target = sink();
  const exitCode = await main([...fixtureData.inputs, '--send', '--json'], {
    root: fixtureData.root,
    output: target.output,
    now: new Date(NOW),
    secretProvider: () => ({
      configured: true,
      source: 'dpapi_vault',
      webhook_url: 'https://secret.invalid/hook',
    }),
    sender: async (url, notification) => {
      calls.push({ url, notification });
      return { delivered: true, http_status: 204 };
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].notification.severity, 'ok');
  const serialized = target.json();
  assert.equal(serialized.delivery.status, 'delivered');
  assert.equal(JSON.stringify(serialized).includes('secret.invalid'), false);
});

test('missing configuration is explicit no-op, not a failure', async (t) => {
  const fixtureData = fixture(t, [{ ok: true, status: 'healthy' }]);
  const target = sink();
  const exitCode = await main([...fixtureData.inputs, '--send'], {
    root: fixtureData.root,
    output: target.output,
    now: new Date(NOW),
    secretProvider: () => ({
      configured: false,
      source: 'none',
      webhook_url: null,
    }),
  });
  assert.equal(exitCode, 0);
  assert.equal(target.json().delivery.status, 'noop_not_configured');
});

test('delivery errors are generic, fail closed and are not retried', async (t) => {
  const fixtureData = fixture(t, [{ ok: true, status: 'healthy' }]);
  const target = sink();
  let calls = 0;
  const exitCode = await main([...fixtureData.inputs, '--send'], {
    root: fixtureData.root,
    output: target.output,
    now: new Date(NOW),
    secretProvider: () => ({
      configured: true,
      source: 'environment',
      webhook_url: 'https://secret.invalid/hook',
    }),
    sender: async () => {
      calls += 1;
      throw new Error('secret.invalid rejected');
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(calls, 1);
  const result = target.json();
  assert.equal(result.ok, false);
  assert.equal(result.delivery.status, 'delivery_failed');
  assert.equal(JSON.stringify(result).includes('secret.invalid'), false);
});

test('webhook sender rejects non-2xx and never retries', async () => {
  let calls = 0;
  const sender = createWebhookSender({
    fetchImpl: async () => {
      calls += 1;
      return { status: 503, body: { cancel: async () => {} } };
    },
  });
  await assert.rejects(
    () => sender('https://example.invalid/hook', {
      title: 'test',
      severity: 'ok',
      text: 'test',
    }),
    /WEBHOOK_DELIVERY_REJECTED/u,
  );
  assert.equal(calls, 1);
});
