import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  assertSafeHaConsensusDirectory,
  createFileHaConsensusCluster,
  evaluateHaConsensusChecks,
} from '../lib/engineering-ha-consensus.mjs';

const tempRootBase = path.resolve('D:/codex/app-data/tmp');

function withCluster(work) {
  const root = path.join(
    tempRootBase,
    `codex-ha-consensus-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
  );
  assertSafeHaConsensusDirectory({ tempRoot: tempRootBase, directory: root });
  try {
    fs.mkdirSync(root, { recursive: true });
    const cluster = createFileHaConsensusCluster({ root });
    cluster.initialize();
    return work(cluster);
  } finally {
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  }
}

test('HA consensus cleanup accepts only the approved temp prefix', () => {
  const valid = path.join(tempRootBase, 'codex-ha-consensus-valid');
  assert.equal(
    assertSafeHaConsensusDirectory({
      tempRoot: tempRootBase,
      directory: valid,
    }),
    valid,
  );
  assert.throws(
    () => assertSafeHaConsensusDirectory({
      tempRoot: tempRootBase,
      directory: path.join(tempRootBase, 'unrelated'),
    }),
    /outside the approved temp prefix/,
  );
  assert.throws(
    () => assertSafeHaConsensusDirectory({
      tempRoot: 'relative',
      directory: valid,
    }),
    /must be absolute/,
  );
});

test('file quorum elects one leader and a newer term fences the old leader', () => {
  withCluster((cluster) => {
    const first = cluster.electLeader('node-a', 1);
    assert.equal(first.elected, true);
    assert.equal(first.grants, 3);
    const active = cluster.activateEndpoint(first.lease, {
      protocol: 'postgresql',
      host: '127.0.0.1',
      port: 54321,
    });
    assert.equal(active.switched, true);
    assert.equal(active.manifest.generation, 1);

    const failover = cluster.electLeader('node-b', 2, {
      reachableWitnessIds: ['witness-2', 'witness-3'],
    });
    assert.equal(failover.elected, true);
    assert.equal(failover.grants, 2);
    const switched = cluster.activateEndpoint(failover.lease, {
      protocol: 'postgresql',
      host: '127.0.0.1',
      port: 54322,
    });
    assert.equal(switched.switched, true);
    assert.equal(switched.manifest.generation, 2);
    assert.equal(switched.manifest.leader_id, 'node-b');

    const stale = cluster.activateEndpoint(first.lease, {
      protocol: 'postgresql',
      host: '127.0.0.1',
      port: 54321,
    });
    assert.equal(stale.switched, false);
    assert.equal(stale.reason, 'stale_fencing_token');
    assert.equal(cluster.readEndpoint().leader_id, 'node-b');
  });
});

test('split candidate cannot form quorum or forge an endpoint lease', () => {
  withCluster((cluster) => {
    const first = cluster.electLeader('node-a', 1);
    assert.equal(first.elected, true);
    const failover = cluster.electLeader('node-b', 2, {
      reachableWitnessIds: ['witness-2', 'witness-3'],
    });
    assert.equal(failover.elected, true);
    const split = cluster.electLeader('node-a', 2, {
      reachableWitnessIds: ['witness-1'],
    });
    assert.equal(split.elected, false);
    assert.equal(split.grants, 1);
    assert.equal(split.quorum, 2);
    const forged = cluster.activateEndpoint({
      candidateId: 'node-a',
      term: 3,
      fencingToken: 3,
    }, {
      protocol: 'postgresql',
      host: '127.0.0.1',
      port: 54321,
    });
    assert.equal(forged.switched, false);
    assert.equal(forged.reason, 'unrecognized_lease');
    assert.equal(cluster.readEndpoint().generation, 0);
  });
});

test('HA consensus evaluation fails closed for dual leaders or stale activation', () => {
  const invalid = evaluateHaConsensusChecks({
    firstElection: { elected: true, grants: 1, quorum: 2 },
    failoverElection: { elected: false, grants: 1, quorum: 2, candidate_id: 'node-b', term: 2 },
    splitVote: { elected: true, grants: 2, quorum: 2 },
    endpointTransitions: [{
      switched: true,
      manifest: { generation: 1, fencing_token: 2, leader_id: 'node-a' },
    }],
    finalState: {
      active_leader_id: 'node-a',
      fencing_token: 2,
      witness_term: 1,
    },
    cleanup: { temporary_directory_removed: false },
  });
  assert.equal(invalid.ok, false);
  assert.equal(Object.values(invalid.checks).filter((value) => !value).length, 9);
});
