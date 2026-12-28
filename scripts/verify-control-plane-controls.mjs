import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';

const expectedConstraints = [
  'execution_ledger_outcome_v2_check',
  'tool_result_execution_outcome_v2_check',
  'business_result_execution_outcome_v2_check',
];
const expectedMigrations = [
  'tool_factory_005_blocked_after_claim',
  'business_platform_006_blocked_execution_results',
  'intelligence_platform_001_foundation',
  'source_platform_001_foundation',
  'scheduling_platform_001_foundation',
  'scheduling_platform_002_runtime',
  'agent_platform_001_foundation',
  'collaboration_platform_001_foundation',
  'observability_platform_001_foundation',
];
const expectedTriggers = [
  'intelligence_policy_release_guard',
  'intelligence_knowledge_proposal_guard',
  'intelligence_knowledge_action_append_only',
  'source_platform_connector_catalog_guard',
  'source_platform_connector_run_guard',
  'scheduling_task_catalog_guard',
  'scheduling_task_run_guard',
  'scheduling_task_schedule_guard',
  'scheduling_task_schedule_event_guard',
  'agent_workforce_catalog_guard',
  'agent_run_guard',
  'agent_proposal_guard',
  'collaboration_catalog_guard',
  'collaboration_todo_guard',
  'collaboration_todo_created_audit',
  'collaboration_route_intent_guard',
  'collaboration_route_intent_audit',
  'collaboration_todo_action_append_only',
  'observability_metric_catalog_guard',
  'observability_snapshot_guard',
];
const outputArgument = process.argv.find((value) => value.startsWith('--output='));
const outputPath = outputArgument?.slice('--output='.length) || null;

const pool = getPool();
try {
  const constraints = await pool.query(
    `SELECT n.nspname AS schema_name, c.relname AS table_name,
            con.conname AS constraint_name,
            pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE con.conname = ANY($1::text[])
      ORDER BY con.conname`,
    [expectedConstraints],
  );
  const migrations = await pool.query(
    `SELECT version
       FROM meta.schema_migration
      WHERE version = ANY($1::text[])
      ORDER BY version`,
    [expectedMigrations],
  );
  const triggers = await pool.query(
    `SELECT n.nspname AS schema_name, c.relname AS table_name,
            t.tgname AS trigger_name
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE t.tgname = ANY($1::text[])
        AND t.tgisinternal = false
      ORDER BY t.tgname`,
    [expectedTriggers],
  );
  const state = await pool.query(
    `SELECT
       (SELECT count(*)::int
          FROM business_platform.dispatch_outbox d
         WHERE d.status = 'queued'
           AND EXISTS (
                 SELECT 1
                   FROM tool_factory.dispatch_inbox i
                  WHERE i.dispatch_id = d.dispatch_id
               )) AS queued_with_inbox,
       (SELECT count(*)::int
          FROM tool_factory.execution_job
         WHERE status = 'blocked_mapping') AS blocked_mapping_jobs,
       (SELECT count(*)::int
          FROM business_platform.dispatch_outbox
         WHERE status = 'claimed') AS claimed_dispatches,
       (SELECT count(*)::int
          FROM tool_factory.execution_ledger
         WHERE outcome = 'blocked') AS blocked_executions,
       (SELECT count(*)::int
          FROM business_platform.result_receipt
         WHERE outcome = 'blocked') AS blocked_receipts,
       (SELECT count(*)::int
          FROM intelligence.knowledge_review_proposal
         WHERE status IN ('open', 'acknowledged'))
          AS open_knowledge_proposals,
       (SELECT count(*)::int
          FROM intelligence.policy_release
         WHERE active = true) AS active_intelligence_policies,
       (SELECT count(*)::int
          FROM source_platform.connector_catalog_release
         WHERE active = true) AS active_source_catalogs,
       (SELECT count(*)::int
          FROM source_platform.connector_run
         WHERE external_writes <> 0) AS source_external_write_runs,
       (SELECT count(*)::int
          FROM scheduling_platform.task_catalog_release
         WHERE active = true) AS active_schedule_catalogs,
       (SELECT count(*)::int
          FROM scheduling_platform.task_run
         WHERE external_writes <> 0) AS schedule_external_write_runs,
       (SELECT count(*)::int
          FROM scheduling_platform.task_schedule
         WHERE catalog_state = 'enabled'
           AND runtime_state = 'running'
           AND (
                 lease_token IS NULL
                 OR lease_owner IS NULL
                 OR lease_expires_at IS NULL
                 OR active_run_id IS NULL
               )) AS invalid_running_schedules,
       (SELECT count(*)::int
          FROM agent_platform.workforce_catalog_release
         WHERE active = true) AS active_agent_catalogs,
       (SELECT count(*)::int
          FROM agent_platform.agent_run
          WHERE external_writes <> 0) AS agent_external_write_runs,
       (SELECT count(*)::int
           FROM collaboration_platform.catalog_release
          WHERE active = true) AS active_collaboration_catalogs,
       (SELECT count(*)::int
           FROM collaboration_platform.catalog_release
          WHERE external_writes <> 0) AS collaboration_external_write_catalogs,
       (SELECT count(*)::int
           FROM collaboration_platform.todo
          WHERE external_writes <> 0) AS collaboration_external_write_todos,
       (SELECT count(*)::int
           FROM collaboration_platform.route_intent
          WHERE external_writes <> 0) AS collaboration_external_write_routes,
       (SELECT count(*)::int
           FROM collaboration_platform.todo_action
          WHERE external_writes <> 0) AS collaboration_external_write_actions,
       (SELECT count(*)::int
           FROM observability_platform.metric_catalog_release
          WHERE active = true) AS active_observability_catalogs,
       (SELECT count(*)::int
           FROM observability_platform.metric_catalog_release
          WHERE external_write_metric_count <> 0)
            AS observability_external_write_catalogs,
       (SELECT count(*)::int
           FROM observability_platform.health_snapshot
          WHERE external_writes <> 0) AS observability_external_write_snapshots`,
  );
  const clock = await pool.query('SELECT clock_timestamp() AS observed_at');

  const constraintMap = new Map(
    constraints.rows.map((row) => [row.constraint_name, row]),
  );
  const missingConstraints = expectedConstraints.filter(
    (name) => !constraintMap.has(name),
  );
  const invalidConstraints = constraints.rows
    .filter((row) => !row.definition.includes("'blocked'"))
    .map((row) => row.constraint_name);
  const migrationSet = new Set(migrations.rows.map((row) => row.version));
  const missingMigrations = expectedMigrations.filter(
    (version) => !migrationSet.has(version),
  );
  const triggerSet = new Set(triggers.rows.map((row) => row.trigger_name));
  const missingTriggers = expectedTriggers.filter(
    (name) => !triggerSet.has(name),
  );
  const ok =
      missingConstraints.length === 0
      && invalidConstraints.length === 0
      && missingMigrations.length === 0
      && missingTriggers.length === 0
      && state.rows[0].queued_with_inbox === 0
      && state.rows[0].active_source_catalogs === 1
      && state.rows[0].source_external_write_runs === 0
      && state.rows[0].active_schedule_catalogs === 1
      && state.rows[0].schedule_external_write_runs === 0
      && state.rows[0].invalid_running_schedules === 0
      && state.rows[0].active_agent_catalogs === 1
      && state.rows[0].agent_external_write_runs === 0
      && state.rows[0].active_collaboration_catalogs === 1
      && state.rows[0].collaboration_external_write_catalogs === 0
      && state.rows[0].collaboration_external_write_todos === 0
      && state.rows[0].collaboration_external_write_routes === 0
      && state.rows[0].collaboration_external_write_actions === 0
      && state.rows[0].active_observability_catalogs === 1
      && state.rows[0].observability_external_write_catalogs === 0
      && state.rows[0].observability_external_write_snapshots === 0;
  const report = {
    report_version: 'control-plane-hardening-v1',
    generated_at: new Date().toISOString(),
    data_as_of: {
      database_observed_at: new Date(clock.rows[0].observed_at).toISOString(),
    },
    status: ok ? 'passed' : 'failed',
    command: 'npm run control-plane:verify',
    scope: {
      domains: [
        'business_platform',
        'tool_factory',
        'wms_mapping',
        'intelligence_platform',
        'source_platform',
        'scheduling_platform',
        'agent_platform',
        'collaboration_platform',
        'observability_platform',
      ],
      external_write: false,
    },
    ok,
    missingConstraints,
    invalidConstraints,
    missingMigrations,
    missingTriggers,
    state: state.rows[0],
  };
  if (outputPath) {
    const target = resolve(outputPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
} finally {
  await closePool();
}
