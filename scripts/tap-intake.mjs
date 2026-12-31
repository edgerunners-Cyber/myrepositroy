import fs from 'node:fs/promises';

import { closePool, getPool } from '../lib/postgres.mjs';
import { runExternalWorkflow } from '../tool-factory/external-workflow-runtime.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';
import {
  prepareTapIntakeRequests,
} from '../workflow-platform/tap-intake.mjs';

const ARGUMENTS = process.argv.slice(2);
const EXECUTE = ARGUMENTS.includes('--execute');

function value(name, fallback = null) {
  const prefix = `--${name}=`;
  return ARGUMENTS.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

function checkedInteger(valueText, label, minimum, maximum) {
  const parsed = Number(valueText);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} invalid`);
  }
  return parsed;
}

async function main() {
  const sourceFile = value('input');
  const rate = checkedInteger(value('rate'), 'rate', 100, 10000);
  const actorSubject = value('actor', 'local-owner-27896');
  const campaignId = value('campaign-id');
  const workflowRun = await runExternalWorkflow('tap.plan', {
    sourceFile,
    options: {
      creator_commission_rate: rate,
      ...(campaignId ? { campaign_id: campaignId } : {}),
    },
  });
  const resultDocument = JSON.parse(
    await fs.readFile(workflowRun.resultPath, 'utf8'),
  );
  const pool = getPool();
  const authorizedShopCodes = new Set((await pool.query(
    `SELECT shop_code
       FROM workflow_platform.shop_authorization_profile
      WHERE credential_status = 'authorized'`,
  )).rows.map((row) => row.shop_code));
  const prepared = prepareTapIntakeRequests({
    workflowRun,
    resultDocument,
    authorizedShopCodes,
  });
  let actorId = null;
  let requests = null;
  if (EXECUTE) {
    const actor = (await pool.query(
      `SELECT member_id::text
         FROM workflow_platform.member
        WHERE external_subject = $1
          AND active = true`,
      [actorSubject],
    )).rows[0];
    if (!actor) throw new Error('TAP intake actor not found');
    actorId = actor.member_id;
    const ready = (await pool.query(
      `SELECT 1
         FROM tool_factory.tool_registry
        WHERE tool_name =
              'tiktok.affiliate_partner.campaign_product_link.generate'
          AND registration_status = 'ready'
          AND enabled = true`,
    )).rows.length === 1;
    if (!ready) throw new Error('TAP tool is not ready');
    requests = new WorkflowRequestService({ pool });
  }
  const created = [];
  const failures = [];
  if (EXECUTE) {
    for (const item of prepared.requests) {
      try {
        const result = await requests.createRequest({
          request: item.request,
          actorId,
          plan: item.plan,
        });
        let state = result.state;
        if (result.duplicate) {
          state = (await requests.getRequest(result.requestId))?.state ?? null;
        } else if (state === 'draft') {
          state = (await requests.submitRequest({
            requestId: result.requestId,
            actorId,
          })).state;
        }
        created.push({
          requestId: result.requestId,
          duplicate: result.duplicate,
          state,
          shopCode: item.request.shop_code,
          productId: item.request.payload.product_id,
        });
      } catch (error) {
        failures.push({
          shopCode: item.request.shop_code,
          productId: item.request.payload.product_id,
          errorCode: error?.code ?? error?.message ?? 'TAP_INTAKE_FAILED',
        });
      }
    }
  }
  const summary = {
    ok: prepared.blockedCount === 0 && failures.length === 0,
    mode: EXECUTE ? 'execute' : 'dry_run',
    workflowCode: 'tap_link_export',
    runId: prepared.runId,
    inputSha256: prepared.inputSha256,
    resultSha256: prepared.resultSha256,
    ruleVersion: prepared.ruleVersion,
    requestCount: prepared.requestCount,
    queuedCount: created.filter((item) => item.state === 'queued').length,
    duplicateCount: created.filter((item) => item.duplicate).length,
    created,
    blocked: prepared.blocked,
    failures,
    externalWrites: 0,
    workerTask: 'TikTokTapLinkWorker1m',
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (!summary.ok) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closePool();
}
