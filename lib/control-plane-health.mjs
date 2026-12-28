function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function secondsSince(value, now) {
  if (value === null || value === undefined) return null;
  const age = Math.max(0, now.getTime() - new Date(value).getTime());
  return Math.floor(age / 1_000);
}

export class ControlPlaneHealth {
  constructor({ pool }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Control-plane health requires PostgreSQL pool');
    }
    this.pool = pool;
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT count(*)
             FROM business_platform.signal
            WHERE status = 'received') AS received_signals,
          (SELECT min(received_at)
             FROM business_platform.signal
            WHERE status = 'received') AS oldest_received_at,
          (SELECT count(*)
             FROM business_platform.business_card
            WHERE status NOT IN ('completed', 'rejected', 'failed')) AS open_cards,
          (SELECT count(*)
             FROM business_platform.approval_request
            WHERE status = 'pending') AS pending_approvals,
          (SELECT min(requested_at)
             FROM business_platform.approval_request
            WHERE status = 'pending') AS oldest_approval_at,
          (SELECT count(*)
             FROM business_platform.dispatch_outbox
            WHERE status = 'queued') AS queued_dispatches,
          (SELECT min(created_at)
             FROM business_platform.dispatch_outbox
            WHERE status = 'queued') AS oldest_dispatch_at,
          (SELECT count(*)
             FROM business_platform.safety_event
            WHERE status IN ('open', 'readback_requested')) AS open_safety_events,
          (SELECT count(*)
             FROM business_platform.result_receipt
            WHERE outcome IN ('failed', 'failed_readback', 'outcome_unknown')) AS risky_results,
          (SELECT count(*)
             FROM tool_factory.execution_job
            WHERE status IN ('blocked_mapping', 'failed_readback', 'outcome_unknown')) AS blocked_jobs,
          (SELECT count(*)
             FROM tool_factory.result_outbox
            WHERE delivered_at IS NULL) AS undelivered_results,
          (SELECT count(*)
             FROM operations.signal
            WHERE category IN (
              'mapping_blocked', 'outcome_unknown', 'readback_failed',
              'dispatch_error', 'result_delivery_failed', 'collection_anomaly'
            )
              AND received_at > now() - interval '24 hours') AS operations_signals_24h,
          (SELECT count(*)
             FROM operations.case_file
            WHERE status NOT IN ('resolved', 'closed')) AS open_cases,
          (SELECT min(created_at)
             FROM operations.case_file
            WHERE status NOT IN ('resolved', 'closed')) AS oldest_case_at`,
    )).rows[0];
    const now = new Date();
    return {
      schemaVersion: 'control-plane-health.v1',
      capturedAt: now.toISOString(),
      receivedSignals: nonNegativeInteger(row.received_signals),
      oldestReceivedAgeSeconds: secondsSince(row.oldest_received_at, now),
      openCards: nonNegativeInteger(row.open_cards),
      pendingApprovals: nonNegativeInteger(row.pending_approvals),
      oldestApprovalAgeSeconds: secondsSince(row.oldest_approval_at, now),
      queuedDispatches: nonNegativeInteger(row.queued_dispatches),
      oldestDispatchAgeSeconds: secondsSince(row.oldest_dispatch_at, now),
      openSafetyEvents: nonNegativeInteger(row.open_safety_events),
      riskyResults: nonNegativeInteger(row.risky_results),
      blockedJobs: nonNegativeInteger(row.blocked_jobs),
      undeliveredResults: nonNegativeInteger(row.undelivered_results),
      operationsSignals24h: nonNegativeInteger(row.operations_signals_24h),
      openCases: nonNegativeInteger(row.open_cases),
      oldestCaseAgeSeconds: secondsSince(row.oldest_case_at, now),
    };
  }
}
