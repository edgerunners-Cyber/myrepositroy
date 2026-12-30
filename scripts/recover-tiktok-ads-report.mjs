import fs from 'node:fs';
import path from 'node:path';

import { closePool, getPool } from '../lib/postgres.mjs';
import {
  probeTikTokAdsTransport,
} from '../lib/tiktok-ads-http-bridge.mjs';
import { withTikTokAdsMcp } from '../lib/tiktok-ads-mcp-client.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';

const TASK_ID = 'tiktok-ads-sg.ads.report.read';
const logPath = path.join(
  projectRoot,
  '.runtime',
  'tiktok-ads-report-recovery.log',
);

function appendLog(record) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
}

function responseText(result) {
  return Array.isArray(result?.content)
    ? result.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
        .join('\n')
    : '';
}

const pool = getPool();
const runtime = new SchedulingPlatformRuntimeService({ pool });
const checkedAt = new Date().toISOString();
let result;

try {
  const schedule = (await pool.query(`
    SELECT runtime_state, skip_reason, last_status, last_error_code,
           last_success_at, attempt
      FROM scheduling_platform.task_schedule
     WHERE task_id = $1
  `, [TASK_ID])).rows[0];
  if (!schedule) {
    throw new Error('TikTok Ads report schedule missing');
  }
  if (
    schedule.runtime_state !== 'blocked'
    || schedule.skip_reason !== 'RETRY_EXHAUSTED'
  ) {
    result = {
      ok: true,
      status: 'no_blocked_retry_exhausted_task',
      recovered: false,
      schedule: {
        runtime_state: schedule.runtime_state,
        skip_reason: schedule.skip_reason,
      },
    };
  } else {
    const transport = await probeTikTokAdsTransport({ timeoutMs: 2_000 });
    if (!transport.ok) {
      result = {
        ok: true,
        status: 'external_transport_unavailable',
        recovered: false,
        resolved_addresses: transport.addresses,
        transport_errors: transport.errors,
      };
    } else {
      process.env.TIKTOK_ADS_MCP_MAX_ATTEMPTS = '1';
      try {
        const probe = await withTikTokAdsMcp((client) =>
          client.callTool('auth_advertiser_get', {}),
        );
        let parsed = null;
        try {
          parsed = JSON.parse(responseText(probe));
        } catch {
          parsed = null;
        }
        if (parsed?.code !== 0) {
          result = {
            ok: true,
            status: 'official_oauth_probe_failed',
            recovered: false,
            transport_address: transport.address,
            api_code: parsed?.code ?? null,
          };
        } else {
          const requeued = await runtime.requeueTask({
            taskId: TASK_ID,
            actorRef: 'external-connectivity-recovery',
            reasonCode: 'TRANSIENT_ADS_TRANSPORT_RECOVERED',
          });
          result = {
            ok: true,
            status: 'requeued',
            recovered: true,
            transport_address: transport.address,
            requeued,
          };
        }
      } catch (error) {
        result = {
          ok: true,
          status: 'official_oauth_probe_failed',
          recovered: false,
          transport_address: transport.address,
          error_code: String(
            error?.code || 'TIKTOK_ADS_RECOVERY_PROBE_FAILED',
          ).slice(0, 80),
        };
      }
    }
  }
  appendLog({ checked_at: checkedAt, task_id: TASK_ID, ...result });
  process.stdout.write(`${JSON.stringify({ checked_at: checkedAt, ...result })}\n`);
} catch (error) {
  const safe = {
    checked_at: checkedAt,
    task_id: TASK_ID,
    ok: false,
    status: 'recovery_monitor_failed',
    error_code: String(error?.code || 'ADS_REPORT_RECOVERY_FAILED').slice(0, 80),
  };
  appendLog(safe);
  process.stderr.write(`${JSON.stringify(safe)}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
