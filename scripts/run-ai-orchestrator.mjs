import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import {
  claimNextAiEvent,
  completeAiEvent,
  failAiEvent,
} from '../ai-platform/event-bus.mjs';
import { analyzeGenericAiEvent } from '../ai-platform/generic-analyst.mjs';

function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
}

function safeErrorCode(error) {
  const normalized = String(error?.code ?? 'AI_ORCHESTRATION_FAILED')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/gu, '_')
    .slice(0, 120);
  return /^[A-Z][A-Z0-9_.:-]{2,119}$/u.test(normalized)
    ? normalized
    : 'AI_ORCHESTRATION_FAILED';
}

async function recordRun(pool, event, source, {
  runId = crypto.randomUUID(),
  status,
  agentCode,
  model,
  promptVersion,
  inputSha256,
  outputSha256 = null,
  analysis = null,
  errorCode = null,
  now = new Date(),
} = {}) {
  await pool.query(
    `INSERT INTO ai_platform.run (
       run_id, event_id, agent_code, model, prompt_version, status,
       input_sha256, output_sha256, summary, analysis, error_code,
       created_at, completed_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $12
     )`,
    [
      runId,
      event.event_id,
      agentCode,
      model,
      promptVersion,
      status,
      inputSha256,
      outputSha256,
      analysis?.summary ?? null,
      analysis ? JSON.stringify(analysis) : null,
      errorCode,
      now,
    ],
  );
  return runId;
}

async function recordActionProposals(pool, event, runId, analysis, now) {
  let count = 0;
  for (const action of analysis.recommendedActions) {
    await pool.query(
      `INSERT INTO ai_platform.action_proposal (
         proposal_id, run_id, domain, action_type, target_type, target_id,
         parameters, rationale, requires_approval, status, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7::jsonb, $8, true,
         'pending_approval', $9, $9
       )`,
      [
        crypto.randomUUID(),
        runId,
        event.domain,
        action.actionType,
        action.targetType,
        action.targetId,
        JSON.stringify(action.parameters),
        action.rationale,
        now,
      ],
    );
    count += 1;
  }
  return count;
}

export async function runAiOrchestrator({
  pool,
  analyst = analyzeGenericAiEvent,
  workerId = 'ai-orchestrator',
  maximumEvents = 50,
  now = () => new Date(),
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new Error('AI orchestrator requires PostgreSQL pool');
  }
  let processedCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let actionProposalCount = 0;
  const results = [];
  for (let index = 0; index < maximumEvents; index += 1) {
    const at = now();
    const event = await claimNextAiEvent(pool, { workerId, now: at });
    if (!event) break;
    processedCount += 1;
    try {
      const result = await analyst({ event });
      await recordRun(pool, event, result, {
        status: 'succeeded',
        agentCode: result.agentCode,
        model: result.model,
        promptVersion: result.promptVersion,
        inputSha256: result.inputSha256,
        outputSha256: result.outputSha256,
        analysis: result.analysis,
        now: at,
      });
      const runRow = (await pool.query(
        `SELECT run_id::text
           FROM ai_platform.run
          WHERE event_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [event.event_id],
      )).rows?.[0];
      if (!runRow?.run_id) throw new Error('AI run audit missing');
      const proposals = await recordActionProposals(
        pool,
        event,
        runRow.run_id,
        result.analysis,
        at,
      );
      actionProposalCount += proposals;
      await completeAiEvent(pool, event.event_id, at);
      succeededCount += 1;
      results.push({
        eventId: event.event_id,
        eventType: event.event_type,
        status: 'succeeded',
        agentCode: result.agentCode,
        proposalCount: proposals,
      });
    } catch (error) {
      const failure = await failAiEvent(pool, {
        eventId: event.event_id,
        attempts: event.attempts,
        error,
        now: at,
      });
      await recordRun(pool, event, null, {
        status: 'failed',
        agentCode: 'generic_event_analyst',
        model: 'deepseek-chat',
        promptVersion: 'generic-business-analyst.v1',
        inputSha256: sha256(event.payload),
        errorCode: safeErrorCode(error),
        now: at,
      });
      failedCount += 1;
      results.push({
        eventId: event.event_id,
        eventType: event.event_type,
        status: 'failed',
        errorCode: safeErrorCode(error),
        retryAt: failure.retryAt,
      });
    }
  }
  return {
    ok: failedCount === 0,
    processedCount,
    succeededCount,
    failedCount,
    actionProposalCount,
    results,
    externalWrites: 0,
  };
}

async function main(argv = process.argv.slice(2)) {
  const listen = argv.includes('--listen');
  const once = argv.includes('--once') || !listen;
  const unknown = argv.filter((arg) => arg !== '--once' && arg !== '--listen');
  if (unknown.length > 0) {
    throw new Error(`Unknown AI orchestrator argument: ${unknown.join(', ')}`);
  }
  const pool = getPool();
  if (!listen) {
    try {
      const result = await runAiOrchestrator({ pool });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.ok) process.exitCode = 1;
    } finally {
      await closePool();
    }
    return;
  }

  const listener = await pool.connect();
  let running = false;
  let pending = false;
  const drain = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      do {
        pending = false;
        const result = await runAiOrchestrator({ pool });
        process.stdout.write(`${JSON.stringify({ event: 'ai_batch', ...result })}\n`);
      } while (pending);
    } catch (error) {
      process.stderr.write(`AI orchestrator batch failed: ${safeErrorCode(error)}\n`);
    } finally {
      running = false;
    }
  };
  listener.on('notification', (message) => {
    if (message.channel === 'ai_orchestrator') void drain();
  });
  listener.on('error', (error) => {
    process.stderr.write(`AI listener error: ${safeErrorCode(error)}\n`);
  });
  await listener.query('LISTEN ai_orchestrator');
  process.stdout.write('AI orchestrator listening for pg_notify events\n');
  await drain();
  if (once && !listen) {
    await listener.end();
    await closePool();
  }
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch(async (error) => {
    process.stderr.write(
      `AI orchestrator failed: ${error?.message ?? 'unknown error'}\n`,
    );
    await closePool();
    process.exitCode = 1;
  });
}
