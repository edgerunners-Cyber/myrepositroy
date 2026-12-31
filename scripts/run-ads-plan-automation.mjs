import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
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

async function defaultMonitorPlan({ planId, businessDate }) {
  return runTikTokAdsWorkflowCli([
    'monitor-cycle',
    `--plan=${planId}`,
    `--business-date=${businessDate}`,
    '--created-by=tiktok-ads-workflow:automation-worker',
  ]);
}

export async function runAdsPlanAutomation({
  pool = null,
  monitorPlan = defaultMonitorPlan,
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
      };
    }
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
      const lastDate = row.last_business_date instanceof Date
        ? row.last_business_date.toISOString().slice(0, 10)
        : String(row.last_business_date ?? '').slice(0, 10);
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
  try {
    const result = await runAdsPlanAutomation({
      pool,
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
