import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import { DEEPSEEK_MODEL } from '../lib/ai/deepseek-json-client.mjs';
import { WorkbenchAdsService } from '../workbench/ads-service.mjs';
import {
  analyzeAdsPlanWithAI,
  buildAdsAiFollowUpPlanRequest,
  loadAdsAiContext,
} from '../workbench/ads-ai-analyst.mjs';
import { runTikTokAdsWorkflowCli } from './tiktok-ads-workflow.mjs';

const WORKER_LOCK_KEY = 607_240_901;

function sgtBusinessDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function nextSgtMonitorAt(now, hourSgt) {
  const sgtOffsetMs = 8 * 60 * 60 * 1000;
  const local = new Date(now.getTime() + sgtOffsetMs);
  let target = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    hourSgt,
    0,
    0,
    0,
  ) - sgtOffsetMs;
  if (target <= now.getTime()) target += 86_400_000;
  return new Date(target);
}

function safeErrorCode(error) {
  const normalized = String(error?.code ?? 'ADS_MONITOR_FAILED')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/gu, '_')
    .replace(/^_+/u, '')
    .slice(0, 120);
  return /^[A-Z][A-Z0-9_.:-]{2,119}$/u.test(normalized)
    ? normalized
    : 'ADS_MONITOR_FAILED';
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

async function defaultMonitorPlan({ planId, businessDate }) {
  return runTikTokAdsWorkflowCli([
    'monitor-cycle',
    `--plan=${planId}`,
    `--business-date=${businessDate}`,
    '--created-by=tiktok-ads-workflow:automation-worker',
  ]);
}

async function defaultAnalyzePlan(pool, { planId, businessDate }) {
  const context = await loadAdsAiContext(pool, { planId, businessDate });
  const result = await analyzeAdsPlanWithAI({ context });
  return { ...result, context };
}

async function defaultCreateFollowUpPlan({
  pool,
  analysis,
  context,
  automation,
}) {
  const request = buildAdsAiFollowUpPlanRequest(context, analysis);
  if (!request) {
    return { created: false, skipped: 'no_actionable_follow_up' };
  }
  const memberId = context?.automation?.created_by_member_id
    ?? automation?.created_by_member_id;
  if (!memberId) {
    return { created: false, skipped: 'automation_member_missing' };
  }
  const member = (await pool.query(
    `SELECT member_id::text, active
       FROM workflow_platform.member
      WHERE member_id = $1`,
    [memberId],
  )).rows?.[0];
  if (!member || member.active !== true) {
    return { created: false, skipped: 'automation_member_inactive' };
  }
  const actionType = analysis.recommended_action.type;
  const operation = actionType === 'stop_campaign'
    ? 'gmv_max_stop'
    : 'gmv_max_update';
  const campaignId = context?.execution?.external_campaign_id
    ?? context?.execution?.campaign_id
    ?? null;
  if (!campaignId) {
    return { created: false, skipped: 'campaign_binding_missing' };
  }
  const existing = (await pool.query(
    `SELECT plan_id
       FROM ad_workflow.plan
      WHERE state = 'draft'
        AND target_campaign_id = $1
        AND operation = $2
      ORDER BY created_at DESC
      LIMIT 1`,
    [campaignId, operation],
  )).rows?.[0];
  if (existing) {
    return {
      created: false,
      skipped: 'draft_already_pending',
      existingPlanId: existing.plan_id,
    };
  }
  const service = new WorkbenchAdsService({ pool });
  const prepared = await service.preparePlan({
    member: {
      memberId: member.member_id,
      active: true,
    },
    featureCode: request.featureCode,
    values: request.values,
  });
  return {
    created: true,
    planId: prepared.planId,
    featureCode: request.featureCode,
    operation: prepared.operation,
  };
}

async function persistAiAnalysis(pool, {
  analysisId,
  planId,
  campaignId,
  businessDate,
  model,
  status,
  inputSha256 = null,
  promptSha256 = null,
  outputSha256 = null,
  decision = null,
  confidence = null,
  summary = null,
  analysis = {},
  errorCode = null,
  now,
}) {
  await pool.query(
    `INSERT INTO ad_workflow.ai_analysis (
       analysis_id, plan_id, campaign_id, business_date, model, status,
       input_sha256, prompt_sha256, output_sha256, decision, confidence,
       summary, analysis, error_code, created_at
     ) VALUES (
       $1, $2, $3, $4::date, $5, $6,
       $7, $8, $9, $10, $11,
       $12, $13::jsonb, $14, $15
     )`,
    [
      analysisId,
      planId,
      campaignId,
      businessDate,
      model,
      status,
      inputSha256,
      promptSha256,
      outputSha256,
      decision,
      confidence,
      summary,
      JSON.stringify(analysis ?? {}),
      errorCode,
      now,
    ],
  );
}

async function markAiSuccess(pool, {
  planId,
  businessDate,
  now,
  nextAiAt,
  decision,
  summary,
}) {
  await pool.query(
    `UPDATE ad_workflow.plan_automation
        SET last_ai_business_date = $2::date,
            last_ai_at = $3::timestamptz,
            ai_failure_count = 0,
            next_ai_at = $4::timestamptz,
            last_ai_decision = $5,
            last_ai_summary = $6,
            last_ai_error_code = NULL,
            updated_at = $3::timestamptz
      WHERE plan_id = $1`,
    [planId, businessDate, now, nextAiAt, decision, summary],
  );
}

async function markAiFailure(pool, {
  planId,
  now,
  nextAiAt,
  errorCode,
}) {
  await pool.query(
    `UPDATE ad_workflow.plan_automation
        SET last_ai_at = $2::timestamptz,
            ai_failure_count = ai_failure_count + 1,
            next_ai_at = $3::timestamptz,
            last_ai_error_code = $4,
            updated_at = $2::timestamptz
      WHERE plan_id = $1`,
    [planId, now, nextAiAt, errorCode],
  );
}

async function runRuleOnlyAutomation(activePool, {
  monitorPlan,
  now,
}) {
  const dueRows = (await activePool.query(
    `SELECT automation.plan_id,
            automation.monitor_hour_sgt,
            automation.last_business_date,
            automation.failure_count,
            plan.state
       FROM ad_workflow.plan_automation AS automation
       JOIN ad_workflow.plan AS plan
         ON plan.plan_id = automation.plan_id
      WHERE automation.enabled = true
        AND automation.monitor_enabled = true
        AND plan.state = 'verified'
        AND (
          automation.next_monitor_at IS NULL
          OR automation.next_monitor_at <= $1
        )
      ORDER BY automation.next_monitor_at NULLS FIRST,
               automation.plan_id
      LIMIT 100`,
    [now],
  )).rows ?? [];
  const businessDate = sgtBusinessDate(now);
  let succeededCount = 0;
  let failedCount = 0;
  const results = [];
  for (const row of dueRows) {
    const lastDate = dateOnly(row.last_business_date);
    if (lastDate === businessDate) {
      const nextMonitorAt = nextSgtMonitorAt(
        now,
        Number(row.monitor_hour_sgt ?? 7),
      );
      await activePool.query(
        `UPDATE ad_workflow.plan_automation
            SET next_monitor_at = $2,
                updated_at = $3
          WHERE plan_id = $1`,
        [row.plan_id, nextMonitorAt, now],
      );
      results.push({
        planId: row.plan_id,
        state: 'already_monitored',
        businessDate,
      });
      continue;
    }
    try {
      await monitorPlan({
        planId: row.plan_id,
        businessDate,
        now,
      });
      const nextMonitorAt = nextSgtMonitorAt(
        new Date(now.getTime() + 1000),
        Number(row.monitor_hour_sgt ?? 7),
      );
      await activePool.query(
        `UPDATE ad_workflow.plan_automation
            SET last_business_date = $2,
                last_monitor_at = $3,
                next_monitor_at = $4,
                failure_count = 0,
                last_error_code = NULL,
                updated_at = $3
          WHERE plan_id = $1`,
        [row.plan_id, businessDate, now, nextMonitorAt],
      );
      succeededCount += 1;
      results.push({
        planId: row.plan_id,
        state: 'monitored',
        businessDate,
        nextMonitorAt: nextMonitorAt.toISOString(),
      });
    } catch (error) {
      const errorCode = safeErrorCode(error);
      const retryMinutes = Math.min(
        60,
        5 * 2 ** Math.min(Number(row.failure_count ?? 0), 4),
      );
      const nextMonitorAt = new Date(
        now.getTime() + retryMinutes * 60_000,
      );
      await activePool.query(
        `UPDATE ad_workflow.plan_automation
            SET failure_count = failure_count + 1,
                last_error_code = $2,
                next_monitor_at = $3,
                updated_at = $4
          WHERE plan_id = $1`,
        [row.plan_id, errorCode, nextMonitorAt, now],
      );
      failedCount += 1;
      results.push({
        planId: row.plan_id,
        state: 'failed',
        errorCode,
        nextMonitorAt: nextMonitorAt.toISOString(),
      });
    }
  }
  return {
    ok: failedCount === 0,
    skipped: null,
    businessDate,
    dueCount: dueRows.length,
    succeededCount,
    failedCount,
    results,
    externalWrites: 0,
  };
}

async function runAiAutomation(activePool, {
  monitorPlan,
  analyzePlan,
  createFollowUpPlan,
  now,
}) {
  const dueRows = (await activePool.query(
    `SELECT automation.plan_id,
            automation.monitor_hour_sgt,
            automation.last_business_date,
            automation.failure_count,
            automation.monitor_enabled,
            automation.ai_enabled,
            automation.last_ai_business_date,
            automation.ai_failure_count,
            automation.next_monitor_at,
            automation.next_ai_at,
            automation.approval_note,
            automation.instructions,
            automation.review_days,
            automation.created_by_member_id::text,
            plan.state,
            plan.operation,
            plan.currency,
            plan.cash_cap_minor,
            plan.planned_days,
            plan.parameters,
            plan.plan_sha256,
            plan.target_campaign_id,
            plan.created_by,
            plan.created_at
       FROM ad_workflow.plan_automation AS automation
       JOIN ad_workflow.plan AS plan
         ON plan.plan_id = automation.plan_id
      WHERE automation.enabled = true
        AND automation.monitor_enabled = true
        AND plan.state = 'verified'
        AND (
          automation.next_monitor_at IS NULL
          OR automation.next_monitor_at <= $1
          OR (
            automation.ai_enabled = true
            AND (
              automation.next_ai_at IS NULL
              OR automation.next_ai_at <= $1
            )
          )
        )
      ORDER BY automation.next_monitor_at NULLS FIRST,
               automation.next_ai_at NULLS FIRST,
               automation.plan_id
      LIMIT 100`,
    [now],
  )).rows ?? [];
  const businessDate = sgtBusinessDate(now);
  let succeededCount = 0;
  let failedCount = 0;
  let aiAnalyzedCount = 0;
  let aiFailedCount = 0;
  let followUpPlanCount = 0;
  const results = [];

  for (const row of dueRows) {
    const lastMonitorDate = dateOnly(row.last_business_date);
    const lastAiDate = dateOnly(row.last_ai_business_date);
    const nextMonitorAt = nextSgtMonitorAt(
      new Date(now.getTime() + 1000),
      Number(row.monitor_hour_sgt ?? 7),
    );
    let monitorState = 'already_monitored';
    if (lastMonitorDate !== businessDate) {
      try {
        await monitorPlan({
          planId: row.plan_id,
          businessDate,
          now,
        });
        await activePool.query(
          `UPDATE ad_workflow.plan_automation
              SET last_business_date = $2,
                  last_monitor_at = $3,
                  next_monitor_at = $4,
                  failure_count = 0,
                  last_error_code = NULL,
                  updated_at = $3
            WHERE plan_id = $1`,
          [row.plan_id, businessDate, now, nextMonitorAt],
        );
        monitorState = 'monitored';
      } catch (error) {
        const errorCode = safeErrorCode(error);
        const retryMinutes = Math.min(
          60,
          5 * 2 ** Math.min(Number(row.failure_count ?? 0), 4),
        );
        const retryAt = new Date(now.getTime() + retryMinutes * 60_000);
        await activePool.query(
          `UPDATE ad_workflow.plan_automation
              SET failure_count = failure_count + 1,
                  last_error_code = $2,
                  next_monitor_at = $3,
                  updated_at = $4
            WHERE plan_id = $1`,
          [row.plan_id, errorCode, retryAt, now],
        );
        failedCount += 1;
        results.push({
          planId: row.plan_id,
          state: 'monitor_failed',
          businessDate,
          errorCode,
          nextMonitorAt: retryAt.toISOString(),
        });
        continue;
      }
    } else {
      await activePool.query(
        `UPDATE ad_workflow.plan_automation
            SET next_monitor_at = $2,
                updated_at = $3
          WHERE plan_id = $1`,
        [row.plan_id, nextMonitorAt, now],
      );
    }

    const aiEnabled = row.ai_enabled !== false;
    if (!aiEnabled || lastAiDate === businessDate) {
      if (aiEnabled && lastAiDate === businessDate) {
        await activePool.query(
          `UPDATE ad_workflow.plan_automation
              SET next_ai_at = $2,
                  updated_at = $3
            WHERE plan_id = $1`,
          [row.plan_id, nextMonitorAt, now],
        );
      }
      succeededCount += 1;
      results.push({
        planId: row.plan_id,
        state: aiEnabled
          ? `${monitorState}_and_already_analyzed`
          : monitorState,
        businessDate,
        monitorState,
        aiState: aiEnabled ? 'already_analyzed' : 'disabled',
        nextMonitorAt: nextMonitorAt.toISOString(),
      });
      continue;
    }

    const analysisId = crypto.randomUUID();
    try {
      const outcome = await analyzePlan({
        planId: row.plan_id,
        businessDate,
        row,
      });
      const analysis = outcome?.analysis;
      if (!analysis) {
        throw Object.assign(
          new Error('AI analysis result missing'),
          { code: 'ADS_AI_RESULT_MISSING' },
        );
      }
      const context = outcome.context ?? null;
      const campaignId = context?.execution?.external_campaign_id
        ?? context?.execution?.campaign_id
        ?? null;
      const nextAiAt = nextSgtMonitorAt(
        new Date(now.getTime() + 1000),
        Number(row.monitor_hour_sgt ?? 7),
      );
      await persistAiAnalysis(activePool, {
        analysisId,
        planId: row.plan_id,
        campaignId,
        businessDate,
        model: outcome.model ?? DEEPSEEK_MODEL,
        status: 'succeeded',
        inputSha256: outcome.inputSha256,
        promptSha256: outcome.promptSha256,
        outputSha256: outcome.outputSha256,
        decision: analysis.decision,
        confidence: analysis.confidence,
        summary: analysis.summary,
        analysis,
        now,
      });
      await markAiSuccess(activePool, {
        planId: row.plan_id,
        businessDate,
        now,
        nextAiAt,
        decision: analysis.decision,
        summary: analysis.summary,
      });
      aiAnalyzedCount += 1;
      let followUp = null;
      let followUpErrorCode = null;
      if (typeof createFollowUpPlan === 'function') {
        try {
          followUp = await createFollowUpPlan({
            planId: row.plan_id,
            businessDate,
            analysis,
            context,
            automation: row,
          });
          if (followUp?.created === true && followUp.planId) {
            followUpPlanCount += 1;
          }
        } catch (error) {
          followUpErrorCode = safeErrorCode(error);
        }
      }
      if (followUpErrorCode) {
        failedCount += 1;
      } else {
        succeededCount += 1;
      }
      results.push({
        planId: row.plan_id,
        state: followUpErrorCode
          ? 'analyzed_follow_up_failed'
          : 'monitored_and_analyzed',
        businessDate,
        monitorState,
        aiState: 'analyzed',
        analysisId,
        decision: analysis.decision,
        confidence: analysis.confidence,
        summary: analysis.summary,
        followUp,
        errorCode: followUpErrorCode,
        nextMonitorAt: nextMonitorAt.toISOString(),
        nextAiAt: nextAiAt.toISOString(),
      });
    } catch (error) {
      const errorCode = safeErrorCode(error);
      const retryMinutes = Math.min(
        60,
        5 * 2 ** Math.min(Number(row.ai_failure_count ?? 0), 4),
      );
      const retryAt = new Date(now.getTime() + retryMinutes * 60_000);
      await persistAiAnalysis(activePool, {
        analysisId,
        planId: row.plan_id,
        campaignId: null,
        businessDate,
        model: DEEPSEEK_MODEL,
        status: 'failed',
        errorCode,
        now,
      });
      await markAiFailure(activePool, {
        planId: row.plan_id,
        now,
        nextAiAt: retryAt,
        errorCode,
      });
      aiFailedCount += 1;
      failedCount += 1;
      results.push({
        planId: row.plan_id,
        state: 'analysis_failed',
        businessDate,
        monitorState,
        aiState: 'failed',
        analysisId,
        errorCode,
        nextAiAt: retryAt.toISOString(),
      });
    }
  }

  return {
    ok: failedCount === 0,
    skipped: null,
    businessDate,
    dueCount: dueRows.length,
    succeededCount,
    failedCount,
    aiAnalyzedCount,
    aiFailedCount,
    followUpPlanCount,
    results,
    externalWrites: 0,
  };
}

export async function runAdsPlanAutomation({
  pool = null,
  monitorPlan = defaultMonitorPlan,
  analyzePlan = null,
  createFollowUpPlan = null,
  aiEnabled = false,
  now = new Date(),
  lockKey = WORKER_LOCK_KEY,
} = {}) {
  const activePool = pool ?? getPool();
  const lockClient = await activePool.connect();
  let locked = false;
  try {
    const lockResult = await lockClient.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [lockKey],
    );
    locked = lockResult.rows?.[0]?.locked === true;
    if (!locked) {
      return {
        ok: true,
        skipped: 'worker_lock_held',
        dueCount: 0,
        succeededCount: 0,
        failedCount: 0,
        aiAnalyzedCount: 0,
        aiFailedCount: 0,
        followUpPlanCount: 0,
        externalWrites: 0,
      };
    }
    if (aiEnabled !== true) {
      return await runRuleOnlyAutomation(activePool, {
        monitorPlan,
        now,
      });
    }
    return await runAiAutomation(activePool, {
      monitorPlan,
      analyzePlan: analyzePlan
        ?? ((input) => defaultAnalyzePlan(activePool, input)),
      createFollowUpPlan: createFollowUpPlan
        ?? ((input) => defaultCreateFollowUpPlan({
          pool: activePool,
          ...input,
        })),
      now,
    });
  } finally {
    if (locked) {
      try {
        await lockClient.query(
          'SELECT pg_advisory_unlock($1)',
          [lockKey],
        );
      } catch {
        // The connection release also releases a session advisory lock.
      }
    }
    lockClient.release();
  }
}

async function main() {
  const pool = getPool();
  const aiEnabled = !process.argv.includes('--no-ai')
    && process.env.ADS_AI_ENABLED !== 'false';
  try {
    const result = await runAdsPlanAutomation({
      pool,
      aiEnabled,
      now: new Date(),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
  } finally {
    await closePool();
  }
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch(async (error) => {
    process.stderr.write(
      `Ads automation worker failed: ${error?.message ?? 'unknown error'}\n`,
    );
    await closePool();
    process.exitCode = 1;
  });
}

export {
  defaultAnalyzePlan,
  defaultCreateFollowUpPlan,
  runAiAutomation,
  runRuleOnlyAutomation,
};
