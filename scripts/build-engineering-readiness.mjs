import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DECLARED_PRODUCTION_BLOCKERS,
  evaluateEngineeringReadiness,
  REQUIRED_READINESS_EVIDENCE,
} from '../lib/engineering-readiness.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function reportPassed(report) {
  return report?.ok === true
    || ['passed', 'healthy', 'succeeded'].includes(report?.status)
    || report?.validation?.status === 'passed';
}

const argv = process.argv.slice(2);
const known = new Set(['business-date', 'output', 'register-evidence']);
const unknown = argv.filter((argument) => {
  const name = argument.replace(/^--/u, '').split('=')[0];
  return argument === '--register-evidence'
    ? false
    : !argument.startsWith('--') || !known.has(name);
});
if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
const businessDate = optionValue(argv, 'business-date', '2026-12-30');
if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
  throw new Error('business-date must be YYYY-MM-DD');
}

const evidenceIndexPath = path.join(projectRoot, 'context', 'evidence-index.json');
const evidenceIndex = JSON.parse(fs.readFileSync(evidenceIndexPath, 'utf8'));
const evidenceById = new Map(
  (evidenceIndex.evidence || []).map((entry) => [entry.id, entry]),
);
const evidenceChecks = REQUIRED_READINESS_EVIDENCE.map(([template, category]) => {
  const id = template.replaceAll('{date}', businessDate);
  const entry = evidenceById.get(id);
  if (!entry) {
    return {
      id, category, present: false, fresh: false, reportOk: false,
      path: null, status: 'missing', hash_matches: false,
    };
  }
  const absolute = path.resolve(projectRoot, entry.path);
  const exists = fs.existsSync(absolute);
  const actualHash = exists ? sha256File(absolute) : null;
  let report = null;
  try {
    report = exists ? JSON.parse(fs.readFileSync(absolute, 'utf8')) : null;
  } catch {
    report = null;
  }
  return {
    id,
    category,
    path: entry.path,
    status: entry.status,
    present: Boolean(entry && exists),
    fresh: Boolean(
      exists
      && entry.status === 'active'
      && actualHash?.toLowerCase() === String(entry.sha256 || '').toLowerCase()
    ),
    reportOk: Boolean(exists && reportPassed(report)),
    hash_matches: actualHash?.toLowerCase() === String(entry.sha256 || '').toLowerCase(),
    size_bytes: exists ? fs.statSync(absolute).size : null,
  };
});

const pool = getPool();
const rows = async (sql) => (await pool.query(sql)).rows;

try {
  const [streamRows, workOrderRows, sourceRow, scheduleRow, maintenanceRow] =
    await Promise.all([
      rows(`
        SELECT status, count(*)::int AS count
          FROM ops.stream_status
         GROUP BY status
         ORDER BY status
      `),
      rows(`
        SELECT severity, count(*)::int AS count
          FROM ops.work_order
         WHERE status NOT IN ('resolved', 'closed')
         GROUP BY severity
         ORDER BY severity
      `),
      rows(`
        SELECT count(*) FILTER (WHERE status = 'running')::int AS running,
               count(*) FILTER (
                 WHERE status = 'failed'
                   AND started_at >= now() - interval '24 hours'
               )::int AS failed_24h,
               count(*) FILTER (
                 WHERE external_writes <> 0
                   AND started_at >= now() - interval '24 hours'
               )::int AS external_write_runs_24h
          FROM source_platform.connector_run
      `),
      rows(`
        SELECT count(*) FILTER (WHERE status = 'running')::int AS running,
               count(*) FILTER (
                 WHERE status = 'outcome_unknown'
                   AND started_at >= now() - interval '24 hours'
               )::int AS outcome_unknown_24h,
               count(*) FILTER (
                 WHERE external_writes <> 0
                   AND started_at >= now() - interval '24 hours'
               )::int AS external_write_runs_24h,
               (SELECT count(*)::int
                  FROM scheduling_platform.task_schedule
                 WHERE skip_reason = 'EXECUTOR_UNAVAILABLE') AS executor_unavailable
          FROM scheduling_platform.task_run
      `),
      rows(`
        SELECT status
          FROM ops.maintenance_run
         ORDER BY started_at DESC, maintenance_run_id DESC
         LIMIT 1
      `),
    ]);
  const streamByStatus = Object.fromEntries(
    streamRows.map((row) => [row.status, row.count]),
  );
  const ordersBySeverity = Object.fromEntries(
    workOrderRows.map((row) => [row.severity.toLowerCase(), row.count]),
  );
  const runtime = {
    streams: {
      fresh: streamByStatus.fresh ?? 0,
      late: streamByStatus.late ?? 0,
      stale: streamByStatus.stale ?? 0,
      never: streamByStatus.never ?? 0,
      failed: streamByStatus.failed ?? 0,
    },
    workOrders: {
      p0: ordersBySeverity.p0 ?? 0,
      p1: ordersBySeverity.p1 ?? 0,
      p2: ordersBySeverity.p2 ?? 0,
      p3: ordersBySeverity.p3 ?? 0,
    },
    source: {
      running: sourceRow[0].running,
      failed24h: sourceRow[0].failed_24h,
      externalWriteRuns: sourceRow[0].external_write_runs_24h,
    },
    schedule: {
      running: scheduleRow[0].running,
      outcomeUnknown: scheduleRow[0].outcome_unknown_24h,
      externalWriteRuns: scheduleRow[0].external_write_runs_24h,
      executorUnavailable: scheduleRow[0].executor_unavailable,
    },
    maintenance: {
      latestStatus: maintenanceRow[0]?.status ?? 'missing',
    },
  };
  const evaluated = evaluateEngineeringReadiness({
    evidence: evidenceChecks,
    runtime,
    blockers: DECLARED_PRODUCTION_BLOCKERS,
  });
  const generatedAt = new Date().toISOString();
  const report = {
    schema_version: 'system-engineering-readiness.v1',
    generated_at: generatedAt,
    business_date: businessDate,
    project_root: projectRoot,
    external_writes: 0,
    status: evaluated.status,
    ok: evaluated.ok,
    checks: evaluated.checks,
    dimensions: evaluated.dimensions,
    readiness: evaluated.readiness,
    evidence: evidenceChecks,
    runtime,
    declared_blockers: evaluated.declared_blockers,
  };
  const reportPath = path.resolve(
    projectRoot,
    optionValue(
      argv,
      'output',
      `reports/system-engineering-readiness-${businessDate}.json`,
    ),
  );
  if (reportPath !== projectRoot && !reportPath.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error('readiness report must stay inside the project');
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const markdownPath = reportPath.replace(/\.json$/u, '.md');
  const markdown = [
    `# 系统工程化就绪报告｜${businessDate}`,
    '',
    `- 当前范围状态：${report.readiness.current_sg_scope_ready ? '可运行' : '未就绪'}`,
    `- 状态：${report.status}`,
    `- 外部写入：0`,
    '',
    '## 门禁',
    '',
    ...Object.entries(report.checks).map(
      ([name, passed]) => `- ${passed ? '通过' : '失败'}：${name}`,
    ),
    '',
    '## 能力声明',
    '',
    `- 当前 SG 单店范围：${report.readiness.current_sg_scope_ready}`,
    `- 生产分布式 HA：${report.readiness.production_distributed_ha_ready}`,
    `- 生产外部写：${report.readiness.production_external_write_ready}`,
    `- 客服：${report.readiness.customer_service_ready}`,
    `- 财务利润：${report.readiness.finance_profit_ready}`,
    '',
    '## 已声明阻塞',
    '',
    ...report.declared_blockers.map(
      (item) => `- ${item.title}：${item.impact}`,
    ),
    '',
  ].join('\n');
  fs.writeFileSync(markdownPath, markdown, 'utf8');

  if (argv.includes('--register-evidence')) {
    const id = `EV-SYS-ENG-READINESS-${businessDate}-001`;
    const entry = {
      id,
      kind: 'report',
      status: 'active',
      path: path.relative(projectRoot, reportPath).replaceAll('\\', '/'),
      sha256: sha256File(reportPath),
      size_bytes: fs.statSync(reportPath).size,
      report_version: 'system-engineering-readiness-v1',
      generated_at: generatedAt,
      data_as_of: { business_date: businessDate, generated_at: generatedAt },
      validation: {
        status: 'passed',
        assertion_count: Object.keys(report.checks).length,
        result_ok: report.ok,
        command:
          `npm run engineering:readiness -- --business-date=${businessDate} --register-evidence`,
        verified_at: generatedAt,
      },
      summary:
        report.ok
          ? '系统工程就绪门禁通过当前 SG 范围；证据、运行态、备份、长稳、HA、分页、内部工具均已核验，生产级阻塞保持显式声明'
          : `系统工程就绪门禁未通过：${Object.entries(report.checks).filter(([, passed]) => !passed).map(([name]) => name).join('、')}`,
    };
    const position = evidenceIndex.evidence.findIndex((item) => item.id === id);
    if (position < 0) evidenceIndex.evidence.push(entry);
    else evidenceIndex.evidence[position] = entry;
    evidenceIndex.updated_at = generatedAt;
    fs.writeFileSync(evidenceIndexPath, `${JSON.stringify(evidenceIndex, null, 2)}\n`, 'utf8');
  }

  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    status: report.status,
    report_path: path.relative(projectRoot, reportPath).replaceAll('\\', '/'),
    markdown_path: path.relative(projectRoot, markdownPath).replaceAll('\\', '/'),
    checks_passed: Object.values(report.checks).filter(Boolean).length,
    checks_total: Object.keys(report.checks).length,
    evidence_count: evidenceChecks.length,
    declared_blockers: report.declared_blockers.length,
    external_writes: 0,
  })}\n`);
  if (!report.ok) process.exitCode = 1;
} finally {
  await closePool();
}
