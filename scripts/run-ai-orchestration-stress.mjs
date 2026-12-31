import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { runAiOrchestrator } from './run-ai-orchestrator.mjs';

function optionValue(argv, name, fallback) {
  const prefix = `--${name}=`;
  return argv.find((item) => item.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function positiveInteger(value, label, maximum) {
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < 1
    || parsed > maximum
  ) {
    throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function main() {
  const argv = process.argv.slice(2);
  const eventCount = positiveInteger(
    optionValue(argv, 'events', '1000'),
    '--events',
    20_000,
  );
  const workerCount = positiveInteger(
    optionValue(argv, 'workers', '8'),
    '--workers',
    32,
  );
  const output = path.resolve(
    projectRoot,
    optionValue(
      argv,
      'output',
      'reports/ai-orchestration-stress-v1.json',
    ),
  );
  if (!output.startsWith(`${path.resolve(projectRoot)}${path.sep}`)) {
    throw new Error('AI stress output must stay inside project');
  }

  const pool = getPool();
  const runTag = `ai-stress-${Date.now()}-${process.pid}`;
  const entityId = runTag.slice(0, 120);
  const eventType = 'commerce.instruction.requested';
  const domain = 'stress_test';
  const inserted = await pool.query(
    `INSERT INTO ai_platform.event (
       event_type, domain, entity_type, entity_id, dedupe_key, payload
     )
     SELECT $1, $2, 'stress_case', $3,
            $4 || ':' || item::text,
            jsonb_build_object('index', item)
       FROM generate_series(1, $5::integer) AS item
     RETURNING event_id::text`,
    [eventType, domain, entityId, runTag, eventCount],
  );
  const eventIds = inserted.rows.map((row) => row.event_id);
  if (eventIds.length !== eventCount) {
    throw new Error(`Expected ${eventCount} stress events, got ${eventIds.length}`);
  }

  const analyst = async ({ event }) => {
    const analysis = {
      summary: `stress event ${event.event_id}`,
      keyFindings: ['synthetic stress event'],
      risks: [],
      recommendedActions: [{
        actionType: 'review_stress_result',
        targetType: 'stress_case',
        targetId: String(event.event_id),
        parameters: { event_id: String(event.event_id) },
        rationale: 'stress proposal must remain approval gated',
        requiresApproval: true,
      }],
      followUp: {
        reviewInDays: 1,
        notes: 'synthetic stress test',
      },
      externalWrites: 0,
    };
    return {
      agentCode: 'stress_test_agent',
      model: 'deterministic-mock',
      promptVersion: 'ai-orchestration-stress.v1',
      inputSha256: sha256(JSON.stringify(event.payload)),
      outputSha256: sha256(JSON.stringify(analysis)),
      analysis,
    };
  };

  const started = performance.now();
  const workerResults = await Promise.all(
    Array.from({ length: workerCount }, (_, index) =>
      runAiOrchestrator({
        pool,
        analyst,
        workerId: `stress-worker-${index + 1}`,
        maximumEvents: eventCount,
      })),
  );
  const durationMs = performance.now() - started;
  const processed = workerResults.reduce(
    (sum, result) => sum + result.processedCount,
    0,
  );
  const failed = workerResults.reduce(
    (sum, result) => sum + result.failedCount,
    0,
  );

  const verification = (await pool.query(
    `SELECT
       (SELECT count(*)::int FROM ai_platform.event
         WHERE event_id = ANY($1::bigint[]) AND status = 'succeeded') AS succeeded_events,
       (SELECT count(*)::int FROM ai_platform.run
         WHERE event_id = ANY($1::bigint[]) AND status = 'succeeded') AS succeeded_runs,
       (SELECT count(DISTINCT event_id)::int FROM ai_platform.run
         WHERE event_id = ANY($1::bigint[])) AS distinct_run_events,
       (SELECT count(*)::int FROM ai_platform.action_proposal proposal
         JOIN ai_platform.run run ON run.run_id = proposal.run_id
        WHERE run.event_id = ANY($1::bigint[])) AS proposals,
       (SELECT count(*)::int FROM ai_platform.action_proposal proposal
         JOIN ai_platform.run run ON run.run_id = proposal.run_id
        WHERE run.event_id = ANY($1::bigint[])
          AND proposal.requires_approval = true) AS approval_gated_proposals`,
    [eventIds],
  )).rows[0];
  const ok = failed === 0
    && processed === eventCount
    && verification.succeeded_events === eventCount
    && verification.succeeded_runs === eventCount
    && verification.distinct_run_events === eventCount
    && verification.proposals === eventCount
    && verification.approval_gated_proposals === eventCount;
  const report = {
    ok,
    generated_at: new Date().toISOString(),
    event_count: eventCount,
    worker_count: workerCount,
    processed_count: processed,
    failed_count: failed,
    duration_ms: Number(durationMs.toFixed(3)),
    events_per_second: Number(((processed / durationMs) * 1000).toFixed(2)),
    verification,
    cleanup: {},
    external_writes: 0,
  };

  await pool.query(
    `DELETE FROM ai_platform.action_proposal
      WHERE run_id IN (
        SELECT run_id FROM ai_platform.run
         WHERE event_id = ANY($1::bigint[])
      )`,
    [eventIds],
  );
  await pool.query(
    `DELETE FROM ai_platform.run
      WHERE event_id = ANY($1::bigint[])`,
    [eventIds],
  );
  await pool.query(
    `DELETE FROM ai_platform.event
      WHERE event_id = ANY($1::bigint[])`,
    [eventIds],
  );
  report.cleanup = {
    synthesized_records_removed: true,
    remaining_events: Number((await pool.query(
      `SELECT count(*)::int
         FROM ai_platform.event
        WHERE entity_id = $1`,
      [entityId],
    )).rows[0].count),
  };
  report.ok = report.ok && report.cleanup.remaining_events === 0;

  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    report: path.relative(projectRoot, output).replaceAll('\\', '/'),
    event_count: eventCount,
    worker_count: workerCount,
    duration_ms: report.duration_ms,
    events_per_second: report.events_per_second,
    failed_count: failed,
    remaining_events: report.cleanup.remaining_events,
  })}\n`);
  if (!report.ok) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closePool();
}
