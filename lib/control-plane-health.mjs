function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function secondsSince(value, now) {
  if (value === null || value === undefined) return null;
  const age = Math.max(0, now.getTime() - new Date(value).getTime());
  return Math.floor(age / 1_000);
}

function recentWorkerRuns(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map((run) => ({
    runId: typeof run.run_id === 'string' ? run.run_id : null,
    startedAt: Number.isFinite(Date.parse(run.started_at))
      ? new Date(run.started_at).toISOString()
      : null,
    finishedAt: Number.isFinite(Date.parse(run.finished_at))
      ? new Date(run.finished_at).toISOString()
      : null,
    status: typeof run.status === 'string' ? run.status : 'unknown',
    stageMs: run.stage_ms !== null
      && typeof run.stage_ms === 'object'
      && !Array.isArray(run.stage_ms)
      ? run.stage_ms
      : {},
    stageFailures: Array.isArray(run.stage_failures)
      ? run.stage_failures.slice(0, 20)
      : [],
  }));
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
            WHERE status NOT IN ('resolved', 'closed')) AS oldest_case_at,
          (SELECT count(*)
             FROM ops.control_plane_worker_run
            WHERE status IN ('degraded', 'failed')
              AND started_at > now() - interval '24 hours'
          ) AS worker_failed_runs_24h,
          (SELECT count(*)
             FROM ops.control_plane_worker_run
            WHERE status = 'running'
              AND started_at < now() - interval '5 minutes'
          ) AS stuck_worker_runs,
          (SELECT COALESCE(json_agg(run ORDER BY run.started_at DESC), '[]'::json)
             FROM (
               SELECT run_id, started_at, finished_at, status,
                      stage_ms, stage_failures
                 FROM ops.control_plane_worker_run
                ORDER BY started_at DESC
                LIMIT 10
             ) AS run
          ) AS recent_worker_runs,
          (SELECT count(*)
             FROM intelligence.knowledge_review_proposal
            WHERE status IN ('open', 'acknowledged')) AS open_knowledge_proposals,
          (SELECT count(*)
             FROM intelligence.knowledge_review_proposal
            WHERE status = 'open'
              AND review_by IS NOT NULL
              AND review_by < CURRENT_DATE) AS overdue_knowledge_proposals,
          (SELECT catalog_version
             FROM intelligence.policy_release
            WHERE active = true
            LIMIT 1) AS active_policy_version,
          (SELECT count(*)
             FROM intelligence.policy_release
            WHERE active = true) AS active_policy_releases,
          (SELECT catalog_version
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS active_source_catalog_version,
          (SELECT connector_count
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS source_connector_count,
          (SELECT enabled_read_capabilities
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS source_enabled_read_capabilities,
          (SELECT blocked_read_capabilities
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS source_blocked_read_capabilities,
          (SELECT count(*)
             FROM source_platform.connector_run
            WHERE status = 'running') AS source_running_runs,
          (SELECT count(*)
             FROM source_platform.connector_run
            WHERE status IN (
              'partial', 'failed', 'permission_required', 'blocked'
            )
              AND started_at > now() - interval '24 hours'
          ) AS source_failed_runs_24h,
          (SELECT count(*)
             FROM source_platform.connector_run
            WHERE external_writes <> 0) AS source_external_write_runs`,
    )).rows[0];
    const now = new Date();
    const recentRuns = recentWorkerRuns(row.recent_worker_runs);
    const latestCompleted = recentRuns.find(
      (run) => run.status !== 'running',
    ) ?? null;
    return {
      schemaVersion: 'control-plane-health.v4',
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
      workerFailedRuns24h: nonNegativeInteger(row.worker_failed_runs_24h),
      stuckWorkerRuns: nonNegativeInteger(row.stuck_worker_runs),
      latestCompletedWorkerRun: latestCompleted,
      recentWorkerRuns: recentRuns,
      openKnowledgeProposals: nonNegativeInteger(row.open_knowledge_proposals),
      overdueKnowledgeProposals: nonNegativeInteger(
        row.overdue_knowledge_proposals,
      ),
      activePolicyVersion: typeof row.active_policy_version === 'string'
        ? row.active_policy_version
        : null,
      activePolicyReleases: nonNegativeInteger(row.active_policy_releases),
      activeSourceCatalogVersion:
        typeof row.active_source_catalog_version === 'string'
          ? row.active_source_catalog_version
          : null,
      sourceConnectorCount: nonNegativeInteger(row.source_connector_count),
      sourceEnabledReadCapabilities: nonNegativeInteger(
        row.source_enabled_read_capabilities,
      ),
      sourceBlockedReadCapabilities: nonNegativeInteger(
        row.source_blocked_read_capabilities,
      ),
      sourceRunningRuns: nonNegativeInteger(row.source_running_runs),
      sourceFailedRuns24h: nonNegativeInteger(row.source_failed_runs_24h),
      sourceExternalWriteRuns: nonNegativeInteger(
        row.source_external_write_runs,
      ),
    };
  }
}
