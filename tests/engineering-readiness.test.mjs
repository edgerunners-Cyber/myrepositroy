import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DECLARED_PRODUCTION_BLOCKERS,
  evaluateEngineeringReadiness,
  REQUIRED_READINESS_EVIDENCE,
} from '../lib/engineering-readiness.mjs';

function passingEvidence() {
  return REQUIRED_READINESS_EVIDENCE.map(([id, category]) => ({
    id,
    category,
    present: true,
    fresh: true,
    reportOk: true,
  }));
}

function healthyRuntime() {
  return {
    streams: { failed: 0, stale: 0, late: 0, never: 2 },
    workOrders: { p0: 0, p1: 0, p2: 1 },
    source: { running: 0, failed24h: 0, externalWriteRuns: 0 },
    schedule: {
      running: 0,
      outcomeUnknown: 0,
      externalWriteRuns: 0,
      executorUnavailable: 0,
    },
    maintenance: { latestStatus: 'succeeded' },
  };
}

test('readiness passes current SG scope with declared production blockers', () => {
  const result = evaluateEngineeringReadiness({
    evidence: passingEvidence(),
    runtime: healthyRuntime(),
  });
  assert.equal(result.ok, true);
  assert.equal(
    result.status,
    'ready_for_current_scope_with_declared_blockers',
  );
  assert.equal(Object.values(result.checks).every(Boolean), true);
  assert.equal(result.readiness.current_sg_scope_ready, true);
  assert.equal(result.readiness.production_distributed_ha_ready, false);
  assert.equal(result.readiness.production_external_write_ready, false);
  assert.equal(result.declared_blockers.length, DECLARED_PRODUCTION_BLOCKERS.length);
});

test('readiness fails closed for stale evidence or runtime safety issues', () => {
  const evidence = passingEvidence();
  evidence[0].fresh = false;
  const runtime = healthyRuntime();
  runtime.streams.failed = 1;
  runtime.workOrders.p1 = 1;
  runtime.source.failed24h = 1;
  runtime.schedule.outcomeUnknown = 1;
  runtime.maintenance.latestStatus = 'failed';
  const result = evaluateEngineeringReadiness({ evidence, runtime });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not_ready');
  assert.equal(result.checks.required_evidence_fresh_and_passed, false);
  assert.equal(result.checks.no_failed_or_stale_streams, false);
  assert.equal(result.checks.no_open_p0_or_p1_work_orders, false);
  assert.equal(result.checks.source_runtime_healthy, false);
  assert.equal(result.checks.schedule_runtime_healthy, false);
  assert.equal(result.checks.latest_maintenance_succeeded, false);
});

test('readiness does not inherit false production capability claims', () => {
  const result = evaluateEngineeringReadiness({
    evidence: passingEvidence(),
    runtime: healthyRuntime(),
    blockers: [],
  });
  assert.equal(result.readiness.production_distributed_ha_ready, false);
  assert.equal(result.readiness.production_external_write_ready, false);
  assert.equal(result.readiness.customer_service_ready, false);
  assert.equal(result.readiness.finance_profit_ready, false);
});

test('healthy in-flight tasks do not make readiness fail', () => {
  const runtime = healthyRuntime();
  runtime.source.running = 2;
  runtime.schedule.running = 3;
  const result = evaluateEngineeringReadiness({
    evidence: passingEvidence(),
    runtime,
  });
  assert.equal(result.ok, true);
  assert.equal(result.checks.source_runtime_healthy, true);
  assert.equal(result.checks.schedule_runtime_healthy, true);
});
