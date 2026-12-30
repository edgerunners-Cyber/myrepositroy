import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  assertSafeHaConsensusDirectory,
  createFileHaConsensusCluster,
  evaluateHaConsensusChecks,
} from '../lib/engineering-ha-consensus.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const tempRootBase = path.resolve('D:\\codex\\app-data\\tmp');

function writeReport(outputPath, report) {
  const resolved = path.resolve(projectRoot, outputPath);
  if (
    resolved !== projectRoot
    && !resolved.startsWith(`${projectRoot}${path.sep}`)
  ) {
    throw new Error('HA consensus report must stay inside the project');
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temporary = `${resolved}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, resolved);
  } catch (error) {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
    throw error;
  }
  return resolved;
}

function runDrill() {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const token = crypto.randomUUID().slice(0, 8);
  const root = path.join(
    tempRootBase,
    `codex-ha-consensus-${process.pid}-${token}`,
  );
  assertSafeHaConsensusDirectory({ tempRoot: tempRootBase, directory: root });
  let cleanup;

  try {
    fs.mkdirSync(root, { recursive: true });
    const cluster = createFileHaConsensusCluster({ root });
    cluster.initialize();

    const firstElection = cluster.electLeader('node-a', 1);
    const firstActivation = cluster.activateEndpoint(
      firstElection.lease,
      { protocol: 'postgresql', host: '127.0.0.1', port: 54321 },
    );
    const firstRenew = cluster.activateEndpoint(
      firstElection.lease,
      { protocol: 'postgresql', host: '127.0.0.1', port: 54321 },
    );

    const failoverElection = cluster.electLeader('node-b', 2, {
      reachableWitnessIds: ['witness-2', 'witness-3'],
    });
    const failoverActivation = cluster.activateEndpoint(
      failoverElection.lease,
      { protocol: 'postgresql', host: '127.0.0.1', port: 54322 },
    );
    const staleActivation = cluster.activateEndpoint(
      firstElection.lease,
      { protocol: 'postgresql', host: '127.0.0.1', port: 54321 },
    );
    const splitVote = cluster.electLeader('node-a', 2, {
      reachableWitnessIds: ['witness-1'],
    });
    const forgedActivation = cluster.activateEndpoint(
      Object.freeze({
        candidateId: 'node-a',
        term: 3,
        fencingToken: 3,
      }),
      { protocol: 'postgresql', host: '127.0.0.1', port: 54321 },
    );

    const endpointTransitions = [
      firstActivation,
      firstRenew,
      failoverActivation,
      staleActivation,
      forgedActivation,
    ];
    const manifest = cluster.readEndpoint();
    const witnesses = cluster.witnessState();
    const finalState = {
      active_leader_id: manifest.leader_id,
      fencing_token: manifest.fencing_token,
      generation: manifest.generation,
      witness_term: witnesses['witness-2'].current_term,
      witness_votes: Object.fromEntries(
        Object.entries(witnesses).map(([id, value]) => [id, value.voted_for]),
      ),
    };

    assertSafeHaConsensusDirectory({ tempRoot: tempRootBase, directory: root });
    fs.rmSync(root, { recursive: true, force: true });
    cleanup = {
      temporary_directory_removed: !fs.existsSync(root),
      temporary_root: root,
    };

    const evaluated = evaluateHaConsensusChecks({
      firstElection,
      failoverElection,
      splitVote,
      endpointTransitions,
      finalState,
      cleanup,
    });
    return {
      schema_version: 1,
      generated_at: startedAt,
      completed_at: new Date().toISOString(),
      wall_duration_ms: Number((performance.now() - started).toFixed(3)),
      scope: 'isolated_single_host_file_quorum_and_endpoint_manifest',
      production_distributed_consensus: false,
      external_writes: 0,
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu_count: os.cpus().length,
      },
      quorum: {
        witnesses: 3,
        required_votes: 2,
      },
      first_election: firstElection,
      failover_election: failoverElection,
      split_vote: splitVote,
      endpoint_transitions: endpointTransitions,
      final_state: finalState,
      cleanup,
      checks: evaluated.checks,
      ok: evaluated.ok,
    };
  } catch (error) {
    if (fs.existsSync(root)) {
      assertSafeHaConsensusDirectory({ tempRoot: tempRootBase, directory: root });
      fs.rmSync(root, { recursive: true, force: true });
    }
    throw error;
  }
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write([
    'Usage: node scripts/run-engineering-ha-consensus.mjs [--output=path]',
    '',
  ].join('\n'));
} else {
  const unknown = argv.filter((argument) => !argument.startsWith('--output='));
  if (unknown.length > 0) {
    throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
  }
  const output = argv.find((argument) => argument.startsWith('--output='))
    ?.slice('--output='.length)
    ?? 'reports/engineering-ha-consensus-v1.json';
  const report = runDrill();
  const reportPath = writeReport(output, report);
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    report_path: reportPath,
    checks: Object.values(report.checks).filter(Boolean).length,
    total_checks: Object.keys(report.checks).length,
    active_leader: report.final_state.active_leader_id,
    generation: report.final_state.generation,
    fencing_token: report.final_state.fencing_token,
  })}\n`);
  if (!report.ok) process.exitCode = 1;
}
