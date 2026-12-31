import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import {
  buildExternalProductStyleProfile,
} from '../workflow-platform/external-product-references.mjs';
import {
  OptimizationExperimentService,
  validateOptimizationReferenceProfile,
  validateOptimizationRoundId,
} from '../workflow-platform/optimization-experiment-service.mjs';

const STORE = 'CNSGCBCPLLCV';
const PRODUCT = '1729384000000000001';
const CATEGORY = '601450';
const ROUND_ONE = 'product-optimization-sg-round-20261231-01';
const ROUND_TWO = 'product-optimization-sg-round-20270107-02';

function profileFor(roundMarker) {
  return buildExternalProductStyleProfile({
    market: 'SG',
    categoryId: CATEGORY,
    signalType: 'tiktok-official-bestselling-7d',
    references: [1, 2, 3].map((rank) => ({
      sourceRef: `tiktok-bestseller:${CATEGORY}:${rank}`,
      market: 'SG',
      categoryId: CATEGORY,
      title: `${roundMarker} Category Product ${rank} Useful Keyword`,
      salesSignal: 1000 - rank,
      rank,
      observedAt: '2026-12-30T00:00:00.000+08:00',
    })),
  });
}

function normalizeSql(sql) {
  return sql.replace(/\s+/g, ' ').trim();
}

function fakePool() {
  const snapshots = new Map();
  const experiments = new Map();
  const decisions = new Map();
  let experimentSequence = 0;

  async function query(sql, parameters = []) {
    const text = normalizeSql(sql);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) {
      return { rows: [], rowCount: 0 };
    }
    if (text.startsWith(
      'SELECT snapshot_id, profile, profile_sha256, reference_date, captured_at FROM workflow_platform.optimization_reference_snapshot WHERE round_id = $1',
    )) {
      const row = [...snapshots.values()].find((item) => (
        item.round_id === parameters[0]
        && item.store_code === parameters[1]
        && item.category_id === parameters[2]
      ));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.optimization_reference_snapshot',
    )) {
      const row = {
        snapshot_id: parameters[0],
        round_id: parameters[1],
        store_code: parameters[2],
        market: parameters[3],
        category_id: parameters[4],
        time_slot: parameters[5],
        currency: parameters[6],
        signal_type: parameters[7],
        reference_date: parameters[8],
        profile_sha256: parameters[9],
        profile: JSON.parse(parameters[10]),
        captured_at: parameters[11],
      };
      const duplicate = [...snapshots.values()].some((item) => (
        item.round_id === row.round_id
        && item.store_code === row.store_code
        && item.category_id === row.category_id
      ));
      if (!duplicate) snapshots.set(row.snapshot_id, row);
      return { rows: duplicate ? [] : [{ ...row }], rowCount: duplicate ? 0 : 1 };
    }
    if (text.startsWith(
      'SELECT snapshot_id, round_id, store_code, profile_sha256 FROM workflow_platform.optimization_reference_snapshot WHERE snapshot_id = $1',
    )) {
      const row = snapshots.get(parameters[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith(
      'SELECT * FROM workflow_platform.optimization_experiment WHERE round_id = $1',
    )) {
      const row = [...experiments.values()].find((item) => (
        item.round_id === parameters[0]
        && item.store_code === parameters[1]
        && item.product_id === parameters[2]
      ));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith(
      'SELECT experiment_id, round_id, product_id, state FROM workflow_platform.optimization_experiment WHERE store_code = $1',
    )) {
      const row = [...experiments.values()].find((item) => (
        item.store_code === parameters[0]
        && item.product_id === parameters[1]
        && parameters[2].includes(item.state)
      ));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith(
      'SELECT COALESCE(MAX(round_number), 0) + 1 AS round_number FROM workflow_platform.optimization_experiment',
    )) {
      const values = [...experiments.values()]
        .filter((item) => (
          item.store_code === parameters[0]
          && item.product_id === parameters[1]
        ))
        .map((item) => item.round_number);
      return {
        rows: [{ round_number: (values.length ? Math.max(...values) : 0) + 1 }],
        rowCount: 1,
      };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.optimization_experiment',
    )) {
      experimentSequence += 1;
      const row = {
        experiment_id: parameters[0],
        round_id: parameters[1],
        round_number: parameters[2],
        store_code: parameters[3],
        product_id: parameters[4],
        request_id: parameters[5],
        snapshot_id: parameters[6],
        reference_profile_sha256: parameters[7],
        proposal_sha256: parameters[8],
        before_body: JSON.parse(parameters[9]),
        before_body_sha256: parameters[10],
        proposed_body: JSON.parse(parameters[11]),
        proposed_body_sha256: parameters[12],
        state: 'planned',
        outcome: null,
        effective_at: null,
        created_at: parameters[13],
        updated_at: parameters[13],
      };
      experiments.set(row.experiment_id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.optimization_experiment SET state = $2',
    )) {
      const row = experiments.get(parameters[0]);
      if (!row || !parameters[5].includes(row.state)) {
        return { rows: [], rowCount: 0 };
      }
      row.state = parameters[1];
      row.outcome = parameters[2];
      row.effective_at = row.effective_at ?? parameters[3];
      row.updated_at = parameters[4];
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.startsWith(
      'SELECT * FROM workflow_platform.optimization_experiment WHERE experiment_id = $1',
    )) {
      const row = experiments.get(parameters[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith(
      'SELECT store_code, product_id FROM workflow_platform.optimization_experiment WHERE state = ANY',
    )) {
      return {
        rows: [...experiments.values()]
          .filter((item) => parameters[0].includes(item.state))
          .map((item) => ({
            store_code: item.store_code,
            product_id: item.product_id,
          })),
        rowCount: experiments.size,
      };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.optimization_decision',
    )) {
      const existing = [...decisions.values()].find((item) => (
        item.experiment_id === parameters[1]
        && item.checkpoint_day === parameters[2]
        && item.baseline_measurement_id === parameters[3]
        && item.current_measurement_id === parameters[4]
      ));
      if (existing) return { rows: [], rowCount: 0 };
      const row = {
        decision_id: parameters[0],
        experiment_id: parameters[1],
        checkpoint_day: parameters[2],
        baseline_measurement_id: parameters[3],
        current_measurement_id: parameters[4],
        decision: parameters[5],
        action: parameters[6],
        basis: JSON.parse(parameters[7]),
        basis_sha256: parameters[8],
        created_at: parameters[9],
      };
      decisions.set(row.decision_id, row);
      return {
        rows: [{
          decision_id: row.decision_id,
          created_at: row.created_at,
        }],
        rowCount: 1,
      };
    }
    if (text.startsWith(
      'SELECT decision_id, decision, action FROM workflow_platform.optimization_decision',
    )) {
      const row = [...decisions.values()].find((item) => (
        item.experiment_id === parameters[0]
        && item.checkpoint_day === parameters[1]
        && item.baseline_measurement_id === parameters[2]
        && item.current_measurement_id === parameters[3]
      ));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error(`Unexpected optimization experiment query: ${text}`);
  }

  const client = {
    query,
    release() {},
  };
  return {
    snapshots,
    experiments,
    decisions,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

function serviceFor(fake) {
  return new OptimizationExperimentService({
    pool: fake.pool,
    id: () => crypto.randomUUID(),
    clock: () => new Date('2026-12-31T05:00:00.000Z'),
  });
}

function snapshotInput(roundId, profile) {
  return {
    roundId,
    storeCode: STORE,
    market: 'SG',
    categoryId: CATEGORY,
    timeSlot: '7D',
    currency: 'LOCAL',
    signalType: 'tiktok-official-bestselling-7d',
    referenceDate: roundId === ROUND_ONE ? '2026-12-30' : '2027-01-06',
    profile,
  };
}

test('round id and reference profile integrity are validated', () => {
  assert.equal(validateOptimizationRoundId(ROUND_ONE), ROUND_ONE);
  assert.throws(
    () => validateOptimizationRoundId('bad round id'),
    /OPTIMIZATION_ROUND_ID_INVALID/u,
  );
  const profile = profileFor('stable');
  assert.equal(
    validateOptimizationReferenceProfile({
      profile,
      market: 'SG',
      categoryId: CATEGORY,
    }),
    profile,
  );
  assert.throws(
    () => validateOptimizationReferenceProfile({
      profile: { ...profile, sourceCount: 2 },
      market: 'SG',
      categoryId: CATEGORY,
    }),
    /OPTIMIZATION_REFERENCE_PROFILE_INVALID/u,
  );
});

test('same round freezes the first blueprint and a new round takes a fresh one', async () => {
  const fake = fakePool();
  const service = serviceFor(fake);
  const firstProfile = profileFor('january');
  const first = await service.freezeReference(
    snapshotInput(ROUND_ONE, firstProfile),
  );
  assert.equal(first.duplicate, false);
  assert.equal(first.driftDetected, false);

  const driftedProfile = profileFor('changed');
  assert.notEqual(driftedProfile.profileSha256, firstProfile.profileSha256);
  const resumed = await service.freezeReference(
    snapshotInput(ROUND_ONE, driftedProfile),
  );
  assert.equal(resumed.duplicate, true);
  assert.equal(resumed.driftDetected, true);
  assert.equal(resumed.profileSha256, firstProfile.profileSha256);
  assert.equal(resumed.profile.profileSha256, firstProfile.profileSha256);

  const next = await service.freezeReference(
    snapshotInput(ROUND_TWO, driftedProfile),
  );
  assert.equal(next.duplicate, false);
  assert.equal(next.snapshotId === first.snapshotId, false);
  assert.equal(next.profileSha256, driftedProfile.profileSha256);
  assert.equal(fake.snapshots.size, 2);
});

test('experiment blocks concurrent rounds and permits a new round after closure', async () => {
  const fake = fakePool();
  const service = serviceFor(fake);
  const firstSnapshot = await service.freezeReference(
    snapshotInput(ROUND_ONE, profileFor('january')),
  );
  const requestOne = crypto.randomUUID();
  const beforeBody = {
    save_mode: 'LISTING',
    title: 'Original Product Title',
    description: '<p>Original facts only.</p>',
  };
  const proposedBody = {
    save_mode: 'LISTING',
    title: 'Original Product Title With Clear Keywords',
    description: '<p>Reorganized original facts only.</p>',
  };
  const first = await service.startExperiment({
    roundId: ROUND_ONE,
    storeCode: STORE,
    productId: PRODUCT,
    requestId: requestOne,
    snapshotId: firstSnapshot.snapshotId,
    proposalSha256: 'a'.repeat(64),
    beforeBody,
    proposedBody,
  });
  assert.equal(first.state, 'planned');
  assert.equal(first.roundNumber, 1);

  const secondSnapshot = await service.freezeReference(
    snapshotInput(ROUND_TWO, profileFor('february')),
  );
  await assert.rejects(
    service.startExperiment({
      roundId: ROUND_TWO,
      storeCode: STORE,
      productId: PRODUCT,
      requestId: crypto.randomUUID(),
      snapshotId: secondSnapshot.snapshotId,
      proposalSha256: 'b'.repeat(64),
      beforeBody,
      proposedBody,
    }),
    /OPTIMIZATION_EXPERIMENT_ACTIVE_CONFLICT/u,
  );

  await service.markSubmitted({ experimentId: first.experimentId });
  await service.markMonitoring({
    experimentId: first.experimentId,
    effectiveAt: '2027-01-01T00:00:00.000Z',
  });
  const closed = await service.close({
    experimentId: first.experimentId,
    outcome: 'no_effect',
  });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.outcome, 'no_effect');
  const decisionInput = {
    experimentId: first.experimentId,
    checkpointDay: 7,
    baselineMeasurementId: '101',
    currentMeasurementId: '102',
    decision: 'no_effect',
    action: 'reoptimize',
    basis: {
      gmv_daily_change: 0,
      reason_codes: ['NO_MEASURABLE_CHANGE'],
    },
  };
  const decision = await service.recordDecision(decisionInput);
  assert.equal(decision.duplicate, false);
  assert.equal(decision.action, 'reoptimize');
  const duplicateDecision = await service.recordDecision(decisionInput);
  assert.equal(duplicateDecision.duplicate, true);
  assert.equal(fake.decisions.size, 1);

  const next = await service.startExperiment({
    roundId: ROUND_TWO,
    storeCode: STORE,
    productId: PRODUCT,
    requestId: crypto.randomUUID(),
    snapshotId: secondSnapshot.snapshotId,
    proposalSha256: 'c'.repeat(64),
    beforeBody,
    proposedBody: {
      save_mode: 'LISTING',
      title: 'Original Product Title With New Market Structure',
      description: '<p>Fresh facts layout for the next isolated round.</p>',
    },
  });
  assert.equal(next.state, 'planned');
  assert.equal(next.roundNumber, 2);
  assert.equal(next.snapshotId, secondSnapshot.snapshotId);
});
