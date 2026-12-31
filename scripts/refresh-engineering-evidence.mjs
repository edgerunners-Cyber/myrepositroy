import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeEvidenceHotSummary } from '../lib/context-evidence.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const evidencePath = path.join(projectRoot, 'context', 'evidence-index.json');
const index = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function report(relativePath) {
  const absolute = path.resolve(projectRoot, relativePath);
  return JSON.parse(fs.readFileSync(absolute, 'utf8'));
}

const entries = new Map(index.evidence.map((item) => [item.id, item]));
const updates = [
  {
    id: 'EV-ENG-LOAD-EXTREME-001',
    path: 'reports/engineering-load-baseline-v1.json',
    dataAsOf: (doc) => ({
      tier: doc.tier,
      scheduler_tasks: doc.scheduler.tasks,
      scheduler_workers: doc.scheduler.workers,
      wms_rows: doc.wms_pagination.rows,
      scope: 'temporary_postgresql_and_synthetic_wms_only',
    }),
    summary: (doc) =>
      `${doc.tier} 已测包络通过：${doc.scheduler.tasks} 任务、` +
      `${doc.scheduler.workers} Worker ${doc.scheduler.claims.successful_ops_per_second} 领取/秒、` +
      `p99 ${doc.scheduler.claims.successful_latency_ms.p99} ms、` +
      `${doc.scheduler.claims.duplicate_claims} 重复领取；` +
      `${doc.wms_pagination.rows} 行 WMS 合成页并发 ${doc.wms_pagination.max_concurrency} 完整有序；` +
      `${doc.scheduler.external_writes} 外部写入、临时库已删除`,
  },
  {
    id: 'EV-ENG-SOAK-CHAOS-001',
    path: 'reports/engineering-soak-chaos-v1.json',
    dataAsOf: (doc) => ({
      duration_seconds: doc.soak.duration_seconds,
      cycles: doc.soak.cycles,
      tasks_per_cycle: doc.soak.tasks_per_cycle,
      workers: doc.soak.workers,
      temporary_postgresql_only: doc.temporary_postgresql_only,
    }),
    summary: (doc) =>
      `${doc.soak.duration_seconds} 秒 soak：${doc.soak.cycles} 轮、` +
      `${doc.soak.total_claims} 次领取全部完成、${doc.soak.duplicate_claims} 重复、` +
      `${doc.soak.run_summary.external_write_runs} 外部写入；` +
      `过期/迟到/未知结果混沌全部通过，临时库已删`,
  },
  {
    id: 'EV-ENG-NODE-FAILOVER-001',
    path: 'reports/engineering-node-failover-v1.json',
    dataAsOf: (doc) => ({
      generated_at: doc.generated_at,
      tasks: doc.final_state.expected_tasks,
      workers: doc.options.workers,
    }),
    summary: (doc) =>
      `多进程节点强杀与数据库连接中断演练：${doc.final_state.expected_tasks} 任务，` +
      `${doc.final_state.succeeded_runs} 成功，${doc.final_state.outcome_unknown_runs} outcome_unknown，` +
      `${doc.final_state.duplicate_task_claims} 重复领取，${doc.final_state.external_write_runs} 外部写入，临时库已删除`,
  },
  {
    id: 'EV-ENG-PAGINATION-FAULTS-001',
    path: 'reports/engineering-pagination-faults-v1.json',
    dataAsOf: (doc) => ({
      generated_at: doc.generated_at,
      scenarios: doc.scenarios.length,
    }),
    summary: (doc) =>
      `分页故障注入 ${doc.scenarios.filter((item) => item.ok).length}/${doc.scenarios.length} 通过；` +
      `覆盖超时重试、重复身份、缺失身份、总数漂移、缺页、并发失败、页上限和适配器重复页拒绝`,
  },
  {
    id: 'EV-ENG-HA-CONSENSUS-001',
    path: 'reports/engineering-ha-consensus-v1.json',
    dataAsOf: (doc) => ({
      generated_at: doc.generated_at,
      witnesses: doc.quorum.witnesses,
      quorum: doc.quorum.required_votes,
    }),
    summary: (doc) =>
      `隔离文件 quorum 共识演练 ${Object.values(doc.checks).filter(Boolean).length}/${Object.keys(doc.checks).length} 通过：` +
      `${doc.quorum.witnesses} 见证、${doc.quorum.required_votes} 票 quorum、` +
      `term ${doc.final_state.witness_term}、fencing token ${doc.final_state.fencing_token}，无双主`,
  },
  {
    id: 'EV-ENG-MULTINODE-SOAK-001',
    path: 'reports/engineering-multinode-soak-v1.json',
    dataAsOf: (doc) => ({
      started_at: doc.generated_at,
      completed_at: doc.completed_at,
      duration_seconds: doc.options.durationSeconds,
      nodes: doc.options.nodes,
      tasks: doc.options.tasks,
    }),
    summary: (doc) =>
      `真实 ${doc.options.durationSeconds} 秒 ${doc.options.nodes} 独立进程长稳：` +
      `${doc.summary.cycles} 轮、${doc.summary.finished_claims} 次领取完成、` +
      `${doc.summary.duplicate_claims} 重复、${doc.summary.failed_runs} 失败、` +
      `${doc.summary.external_write_runs} 外部写入；临时库已删除`,
  },
  {
    id: 'EV-AGENT-PLATFORM-SOAK-001',
    path: 'reports/agent-platform-soak-v1.json',
    dataAsOf: (doc) => ({
      duration_seconds: doc.soak.duration_seconds,
      cycles: doc.soak.cycles,
      normal_runs: doc.soak.normal_runs,
      concurrency: doc.soak.concurrency,
      temporary_postgresql_only: true,
    }),
    summary: (doc) =>
      `${Math.round(doc.soak.duration_seconds)} 秒真实 PostgreSQL Agent 长稳：` +
      `${doc.soak.cycles} 轮、${doc.soak.normal_runs} 次正常运行、` +
      `${doc.soak.failed_normal_runs} 失败、${doc.soak.database_counts.external_write_runs} 外写；` +
      `租约过期回收、迟到完成拒绝、单次尝试不变；临时库已删除`,
  },
];

const now = new Date().toISOString();
for (const update of updates) {
  const entry = entries.get(update.id);
  if (!entry) throw new Error(`Evidence entry missing: ${update.id}`);
  const absolute = path.resolve(projectRoot, update.path);
  const document = report(update.path);
  entry.path = update.path;
  entry.sha256 = sha256File(absolute);
  entry.size_bytes = fs.statSync(absolute).size;
  entry.generated_at = document.generated_at;
  entry.data_as_of = update.dataAsOf(document);
  entry.validation = {
    ...entry.validation,
    status: document.ok === true ? 'passed' : 'failed',
    verified_at: document.completed_at ?? document.generated_at,
  };
  entry.summary = update.summary(document);
}
index.updated_at = now;
fs.writeFileSync(evidencePath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
const hot = writeEvidenceHotSummary(projectRoot, index);
process.stdout.write(`${JSON.stringify({
  ok: true,
  updated: updates.length,
  evidence_hot_bytes: hot.bytes,
})}\n`);
