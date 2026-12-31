import crypto from 'node:crypto';

import { sha256Json } from './catalog.mjs';
import {
  EXTERNAL_REFERENCE_PROFILE_VERSION,
} from './external-product-references.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROUND_ID = /^[A-Za-z0-9_.:-]{8,120}$/;
const STORE_CODE = /^[A-Z0-9_-]{3,64}$/;
const PRODUCT_ID = /^\d{1,30}$/;
const MARKET = /^[A-Z]{2}$/;
const CATEGORY_ID = /^\d{1,30}$/;
const SIGNAL_TYPE = /^[A-Za-z0-9_.:-]{3,120}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const QUALITY_FLAG = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const TIME_SLOTS = new Set(['1D', '7D', '30D']);
const CURRENCIES = new Set(['USD', 'LOCAL']);
const SAMPLE_STATES = new Set(['complete', 'partial', 'unavailable']);
const OUTCOMES = new Set(['improved', 'no_effect', 'worse']);
const ACTIVE_STATES = ['planned', 'submitted', 'monitoring'];

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedPattern(value, pattern, code) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(code);
  }
  return value;
}

function checkedUuid(value, code) {
  return checkedPattern(value, UUID, code);
}

function checkedDate(value, code) {
  if (
    typeof value !== 'string'
    || !DATE.test(value)
    || new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value
  ) {
    throw new Error(code);
  }
  return value;
}

function checkedTimestamp(value, code) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new Error(code);
  }
  return new Date(value).toISOString();
}

function checkedBody(value) {
  if (!plainObject(value)) {
    throw new Error('OPTIMIZATION_EXPERIMENT_BODY_INVALID');
  }
  const allowed = new Set([
    'save_mode',
    'title',
    'description',
    'search_terms',
  ]);
  if (
    value.save_mode !== 'LISTING'
    || Object.keys(value).some((key) => !allowed.has(key))
  ) {
    throw new Error('OPTIMIZATION_EXPERIMENT_BODY_INVALID');
  }
  const fields = ['title', 'description', 'search_terms']
    .filter((key) => value[key] !== undefined);
  if (fields.length === 0) {
    throw new Error('OPTIMIZATION_EXPERIMENT_BODY_EMPTY');
  }
  if (
    value.title !== undefined
    && (
      typeof value.title !== 'string'
      || !value.title.trim()
      || value.title.length > 255
    )
  ) {
    throw new Error('OPTIMIZATION_EXPERIMENT_TITLE_INVALID');
  }
  if (
    value.description !== undefined
    && (
      typeof value.description !== 'string'
      || !value.description.trim()
      || value.description.length > 10_000
    )
  ) {
    throw new Error('OPTIMIZATION_EXPERIMENT_DESCRIPTION_INVALID');
  }
  if (
    value.search_terms !== undefined
    && (
      !Array.isArray(value.search_terms)
      || value.search_terms.length > 15
      || value.search_terms.some((term) => (
        typeof term !== 'string' || !term || term.length > 100
      ))
    )
  ) {
    throw new Error('OPTIMIZATION_EXPERIMENT_SEARCH_TERMS_INVALID');
  }
  return Object.fromEntries(
    ['save_mode', 'title', 'description', 'search_terms']
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
}

export function validateOptimizationRoundId(value) {
  return checkedPattern(
    value,
    ROUND_ID,
    'OPTIMIZATION_ROUND_ID_INVALID',
  );
}

export function validateOptimizationReferenceProfile({
  profile,
  market,
  categoryId,
}) {
  if (
    !plainObject(profile)
    || profile.schemaVersion !== EXTERNAL_REFERENCE_PROFILE_VERSION
    || profile.rawReferenceTextRetained !== false
    || typeof profile.profileSha256 !== 'string'
    || !SHA256.test(profile.profileSha256)
    || profile.market !== market
    || profile.categoryId !== categoryId
    || !Number.isSafeInteger(profile.sourceCount)
    || profile.sourceCount < 3
    || profile.sourceCount > 30
  ) {
    throw new Error('OPTIMIZATION_REFERENCE_PROFILE_INVALID');
  }
  const { profileSha256, ...unsigned } = profile;
  if (sha256Json(unsigned) !== profileSha256) {
    throw new Error('OPTIMIZATION_REFERENCE_PROFILE_HASH_INVALID');
  }
  return profile;
}

function validateReferenceInput(input) {
  const roundId = validateOptimizationRoundId(input?.roundId);
  const storeCode = checkedPattern(
    input?.storeCode,
    STORE_CODE,
    'OPTIMIZATION_REFERENCE_STORE_INVALID',
  );
  const market = checkedPattern(
    input?.market,
    MARKET,
    'OPTIMIZATION_REFERENCE_MARKET_INVALID',
  );
  const categoryId = checkedPattern(
    input?.categoryId,
    CATEGORY_ID,
    'OPTIMIZATION_REFERENCE_CATEGORY_INVALID',
  );
  const timeSlot = input?.timeSlot;
  if (!TIME_SLOTS.has(timeSlot)) {
    throw new Error('OPTIMIZATION_REFERENCE_TIME_SLOT_INVALID');
  }
  const currency = input?.currency;
  if (!CURRENCIES.has(currency)) {
    throw new Error('OPTIMIZATION_REFERENCE_CURRENCY_INVALID');
  }
  const signalType = checkedPattern(
    input?.signalType,
    SIGNAL_TYPE,
    'OPTIMIZATION_REFERENCE_SIGNAL_INVALID',
  );
  const referenceDate = checkedDate(
    input?.referenceDate,
    'OPTIMIZATION_REFERENCE_DATE_INVALID',
  );
  const profile = validateOptimizationReferenceProfile({
    profile: input?.profile,
    market,
    categoryId,
  });
  return {
    roundId,
    storeCode,
    market,
    categoryId,
    timeSlot,
    currency,
    signalType,
    referenceDate,
    profileSha256: profile.profileSha256,
    profile,
  };
}

function snapshotResult(row, duplicate = false, driftDetected = false) {
  return {
    snapshotId: row.snapshot_id,
    profile: row.profile,
    profileSha256: row.profile_sha256,
    referenceDate: typeof row.reference_date === 'string'
      ? row.reference_date
      : new Date(row.reference_date).toISOString().slice(0, 10),
    capturedAt: new Date(row.captured_at).toISOString(),
    duplicate,
    driftDetected,
  };
}

function postgresCode(error) {
  return typeof error?.code === 'string' ? error.code : null;
}

function postgresConstraint(error) {
  return typeof error?.constraint === 'string' ? error.constraint : null;
}

async function transact(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original optimization experiment failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

function experimentResult(row, duplicate = false) {
  return {
    experimentId: row.experiment_id,
    roundId: row.round_id,
    roundNumber: row.round_number,
    storeCode: row.store_code,
    productId: row.product_id,
    requestId: row.request_id,
    snapshotId: row.snapshot_id,
    referenceProfileSha256: row.reference_profile_sha256,
    proposalSha256: row.proposal_sha256,
    beforeBodySha256: row.before_body_sha256,
    proposedBodySha256: row.proposed_body_sha256,
    state: row.state,
    outcome: row.outcome ?? null,
    effectiveAt: row.effective_at
      ? new Date(row.effective_at).toISOString()
      : null,
    duplicate,
  };
}

export class OptimizationExperimentService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    clock = () => new Date(),
  }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Optimization experiments require PostgreSQL pool');
    }
    this.pool = pool;
    this.id = id;
    this.clock = clock;
  }

  async freezeReference(input) {
    const reference = validateReferenceInput(input);
    const now = new Date(this.clock()).toISOString();
    const snapshotId = this.id();
    return transact(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT snapshot_id, profile, profile_sha256, reference_date,
                captured_at
           FROM workflow_platform.optimization_reference_snapshot
          WHERE round_id = $1 AND store_code = $2 AND category_id = $3`,
        [reference.roundId, reference.storeCode, reference.categoryId],
      )).rows[0];
      if (existing) {
        return snapshotResult(
          existing,
          true,
          existing.profile_sha256 !== reference.profileSha256,
        );
      }
      const inserted = (await client.query(
        `INSERT INTO workflow_platform.optimization_reference_snapshot (
             snapshot_id, round_id, store_code, market, category_id,
             time_slot, currency, signal_type, reference_date,
             profile_sha256, profile, captured_at
         ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11::jsonb, $12
         )
         ON CONFLICT (round_id, store_code, category_id) DO NOTHING
         RETURNING snapshot_id, profile, profile_sha256, reference_date,
                   captured_at`,
        [
          snapshotId,
          reference.roundId,
          reference.storeCode,
          reference.market,
          reference.categoryId,
          reference.timeSlot,
          reference.currency,
          reference.signalType,
          reference.referenceDate,
          reference.profileSha256,
          JSON.stringify(reference.profile),
          now,
        ],
      )).rows[0];
      if (inserted) return snapshotResult(inserted);
      const raced = (await client.query(
        `SELECT snapshot_id, profile, profile_sha256, reference_date,
                captured_at
           FROM workflow_platform.optimization_reference_snapshot
          WHERE round_id = $1 AND store_code = $2 AND category_id = $3`,
        [reference.roundId, reference.storeCode, reference.categoryId],
      )).rows[0];
      if (!raced) throw new Error('OPTIMIZATION_REFERENCE_FREEZE_FAILED');
      return snapshotResult(
        raced,
        true,
        raced.profile_sha256 !== reference.profileSha256,
      );
    });
  }

  async startExperiment({
    roundId,
    storeCode,
    productId,
    requestId,
    snapshotId,
    proposalSha256,
    beforeBody,
    proposedBody,
  }) {
    const checkedRound = validateOptimizationRoundId(roundId);
    const checkedStore = checkedPattern(
      storeCode,
      STORE_CODE,
      'OPTIMIZATION_EXPERIMENT_STORE_INVALID',
    );
    const checkedProduct = checkedPattern(
      productId,
      PRODUCT_ID,
      'OPTIMIZATION_EXPERIMENT_PRODUCT_INVALID',
    );
    const checkedRequest = checkedUuid(
      requestId,
      'OPTIMIZATION_EXPERIMENT_REQUEST_INVALID',
    );
    const checkedSnapshot = checkedUuid(
      snapshotId,
      'OPTIMIZATION_EXPERIMENT_SNAPSHOT_INVALID',
    );
    const checkedProposal = checkedPattern(
      proposalSha256,
      SHA256,
      'OPTIMIZATION_EXPERIMENT_PROPOSAL_INVALID',
    );
    const checkedBefore = checkedBody(beforeBody);
    const checkedProposed = checkedBody(proposedBody);
    const beforeBodySha256 = sha256Json(checkedBefore);
    const proposedBodySha256 = sha256Json(checkedProposed);
    const now = new Date(this.clock()).toISOString();
    const experimentId = this.id();
    try {
      return await transact(this.pool, async (client) => {
        const snapshot = (await client.query(
          `SELECT snapshot_id, round_id, store_code, profile_sha256
             FROM workflow_platform.optimization_reference_snapshot
            WHERE snapshot_id = $1`,
          [checkedSnapshot],
        )).rows[0];
        if (
          !snapshot
          || snapshot.round_id !== checkedRound
          || snapshot.store_code !== checkedStore
        ) {
          throw new Error('OPTIMIZATION_EXPERIMENT_SNAPSHOT_MISMATCH');
        }
        const existing = (await client.query(
          `SELECT *
             FROM workflow_platform.optimization_experiment
            WHERE round_id = $1 AND store_code = $2 AND product_id = $3`,
          [checkedRound, checkedStore, checkedProduct],
        )).rows[0];
        if (existing) {
          if (
            existing.request_id !== checkedRequest
            || existing.snapshot_id !== checkedSnapshot
            || existing.proposal_sha256 !== checkedProposal
            || existing.before_body_sha256 !== beforeBodySha256
            || existing.proposed_body_sha256 !== proposedBodySha256
          ) {
            throw new Error('OPTIMIZATION_EXPERIMENT_CONFLICT');
          }
          return experimentResult(existing, true);
        }
        const active = (await client.query(
          `SELECT experiment_id, round_id, product_id, state
             FROM workflow_platform.optimization_experiment
            WHERE store_code = $1
              AND product_id = $2
              AND state = ANY($3::text[])`,
          [checkedStore, checkedProduct, ACTIVE_STATES],
        )).rows[0];
        if (active) {
          throw new Error('OPTIMIZATION_EXPERIMENT_ACTIVE_CONFLICT');
        }
        const nextRound = Number((await client.query(
          `SELECT COALESCE(MAX(round_number), 0) + 1 AS round_number
             FROM workflow_platform.optimization_experiment
            WHERE store_code = $1 AND product_id = $2`,
          [checkedStore, checkedProduct],
        )).rows[0]?.round_number);
        if (!Number.isSafeInteger(nextRound) || nextRound < 1) {
          throw new Error('OPTIMIZATION_EXPERIMENT_ROUND_INVALID');
        }
        const row = (await client.query(
          `INSERT INTO workflow_platform.optimization_experiment (
               experiment_id, round_id, round_number, store_code, product_id,
               request_id, snapshot_id, reference_profile_sha256,
               proposal_sha256, before_body, before_body_sha256,
               proposed_body, proposed_body_sha256, state,
               created_at, updated_at
           ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11,
               $12::jsonb, $13, 'planned', $14, $14
           )
           RETURNING *`,
          [
            experimentId,
            checkedRound,
            nextRound,
            checkedStore,
            checkedProduct,
            checkedRequest,
            checkedSnapshot,
            snapshot.profile_sha256,
            checkedProposal,
            JSON.stringify(checkedBefore),
            beforeBodySha256,
            JSON.stringify(checkedProposed),
            proposedBodySha256,
            now,
          ],
        )).rows[0];
        return experimentResult(row);
      });
    } catch (error) {
      if (
        postgresCode(error) === '23505'
        && postgresConstraint(error)
          === 'optimization_experiment_one_active_product_idx'
      ) {
        throw new Error('OPTIMIZATION_EXPERIMENT_ACTIVE_CONFLICT');
      }
      throw error;
    }
  }

  async markSubmitted({ experimentId }) {
    return this.#transition({
      experimentId,
      from: ['planned'],
      to: 'submitted',
      idempotentStates: ['submitted', 'monitoring'],
    });
  }

  async markMonitoring({ experimentId, effectiveAt = null }) {
    const timestamp = effectiveAt === null
      ? new Date(this.clock()).toISOString()
      : checkedTimestamp(
        effectiveAt,
        'OPTIMIZATION_EXPERIMENT_EFFECTIVE_TIME_INVALID',
      );
    return this.#transition({
      experimentId,
      from: ['planned', 'submitted'],
      to: 'monitoring',
      effectiveAt: timestamp,
      idempotentStates: ['monitoring'],
    });
  }

  async markBlocked({ experimentId }) {
    return this.#transition({
      experimentId,
      from: ['planned', 'submitted'],
      to: 'blocked',
      idempotentStates: ['blocked'],
    });
  }

  async close({ experimentId, outcome }) {
    if (!OUTCOMES.has(outcome)) {
      throw new Error('OPTIMIZATION_EXPERIMENT_OUTCOME_INVALID');
    }
    return this.#transition({
      experimentId,
      from: ['monitoring'],
      to: 'closed',
      outcome,
      idempotentStates: ['closed'],
      idempotentOutcome: outcome,
    });
  }

  async recordDecision({
    experimentId,
    checkpointDay,
    baselineMeasurementId,
    currentMeasurementId,
    decision,
    action,
    basis,
  }) {
    const id = checkedUuid(
      experimentId,
      'OPTIMIZATION_DECISION_EXPERIMENT_INVALID',
    );
    if (![7, 14, 21, 30].includes(checkpointDay)) {
      throw new Error('OPTIMIZATION_DECISION_DAY_INVALID');
    }
    const measurementId = (value, code) => {
      const text = String(value);
      if (!/^[1-9]\d{0,18}$/.test(text)) throw new Error(code);
      return text;
    };
    const baselineId = measurementId(
      baselineMeasurementId,
      'OPTIMIZATION_DECISION_BASELINE_INVALID',
    );
    const currentId = measurementId(
      currentMeasurementId,
      'OPTIMIZATION_DECISION_CURRENT_INVALID',
    );
    const actions = Object.freeze({
      improved: 'hold',
      no_effect: 'reoptimize',
      worse: 'reoptimize',
      inconclusive: 'manual_review',
    });
    if (
      !Object.hasOwn(actions, decision)
      || action !== actions[decision]
      || !plainObject(basis)
    ) {
      throw new Error('OPTIMIZATION_DECISION_PAYLOAD_INVALID');
    }
    const basisSha256 = sha256Json(basis);
    const decisionId = this.id();
    const now = new Date(this.clock()).toISOString();
    return transact(this.pool, async (client) => {
      const inserted = (await client.query(
        `INSERT INTO workflow_platform.optimization_decision (
             decision_id, experiment_id, checkpoint_day,
             baseline_measurement_id, current_measurement_id,
             decision, action, basis, basis_sha256, created_at
         ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10
         )
         ON CONFLICT (
             experiment_id, checkpoint_day,
             baseline_measurement_id, current_measurement_id
         ) DO NOTHING
         RETURNING decision_id, created_at`,
        [
          decisionId,
          id,
          checkpointDay,
          baselineId,
          currentId,
          decision,
          action,
          JSON.stringify(basis),
          basisSha256,
          now,
        ],
      )).rows[0];
      if (inserted) {
        return {
          decisionId: inserted.decision_id,
          experimentId: id,
          checkpointDay,
          decision,
          action,
          duplicate: false,
        };
      }
      const existing = (await client.query(
        `SELECT decision_id, decision, action
           FROM workflow_platform.optimization_decision
          WHERE experiment_id = $1
            AND checkpoint_day = $2
            AND baseline_measurement_id = $3
            AND current_measurement_id = $4`,
        [id, checkpointDay, baselineId, currentId],
      )).rows[0];
      if (!existing) throw new Error('OPTIMIZATION_DECISION_WRITE_FAILED');
      return {
        decisionId: existing.decision_id,
        experimentId: id,
        checkpointDay,
        decision: existing.decision,
        action: existing.action,
        duplicate: true,
      };
    });
  }

  async #transition({
    experimentId,
    from,
    to,
    effectiveAt = null,
    outcome = null,
    idempotentStates,
    idempotentOutcome = null,
  }) {
    const id = checkedUuid(
      experimentId,
      'OPTIMIZATION_EXPERIMENT_ID_INVALID',
    );
    const now = new Date(this.clock()).toISOString();
    return transact(this.pool, async (client) => {
      const updated = (await client.query(
        `UPDATE workflow_platform.optimization_experiment
            SET state = $2,
                outcome = $3,
                effective_at = COALESCE(effective_at, $4),
                updated_at = $5
          WHERE experiment_id = $1
            AND state = ANY($6::text[])
          RETURNING *`,
        [
          id,
          to,
          outcome,
          effectiveAt,
          now,
          from,
        ],
      )).rows[0];
      if (updated) return experimentResult(updated);
      const existing = (await client.query(
        `SELECT *
           FROM workflow_platform.optimization_experiment
          WHERE experiment_id = $1`,
        [id],
      )).rows[0];
      if (!existing) {
        throw new Error('OPTIMIZATION_EXPERIMENT_NOT_FOUND');
      }
      if (
        idempotentStates.includes(existing.state)
        && (
          idempotentOutcome === null
          || existing.outcome === idempotentOutcome
        )
      ) {
        return experimentResult(existing, true);
      }
      throw new Error('OPTIMIZATION_EXPERIMENT_TRANSITION_CONFLICT');
    });
  }

  async recordMeasurement({
    experimentId,
    checkpointDay,
    windowStart,
    windowEnd,
    sourceWatermark,
    sampleState,
    metrics,
    qualityFlags = [],
  }) {
    const id = checkedUuid(
      experimentId,
      'OPTIMIZATION_MEASUREMENT_EXPERIMENT_INVALID',
    );
    if (
      !Number.isSafeInteger(checkpointDay)
      || checkpointDay < 0
      || checkpointDay > 365
    ) {
      throw new Error('OPTIMIZATION_MEASUREMENT_DAY_INVALID');
    }
    const start = checkedDate(
      windowStart,
      'OPTIMIZATION_MEASUREMENT_WINDOW_INVALID',
    );
    const end = checkedDate(
      windowEnd,
      'OPTIMIZATION_MEASUREMENT_WINDOW_INVALID',
    );
    if (end < start) {
      throw new Error('OPTIMIZATION_MEASUREMENT_WINDOW_INVALID');
    }
    const watermark = checkedTimestamp(
      sourceWatermark,
      'OPTIMIZATION_MEASUREMENT_WATERMARK_INVALID',
    );
    if (!SAMPLE_STATES.has(sampleState)) {
      throw new Error('OPTIMIZATION_MEASUREMENT_SAMPLE_INVALID');
    }
    if (
      !plainObject(metrics)
      || Object.keys(metrics).length > 100
      || !Array.isArray(qualityFlags)
      || qualityFlags.some((flag) => (
        typeof flag !== 'string' || !QUALITY_FLAG.test(flag)
      ))
    ) {
      throw new Error('OPTIMIZATION_MEASUREMENT_PAYLOAD_INVALID');
    }
    const metricsSha256 = sha256Json(metrics);
    const uniqueFlags = [...new Set(qualityFlags)].sort();
    return transact(this.pool, async (client) => {
      const experiment = (await client.query(
        `SELECT state
           FROM workflow_platform.optimization_experiment
          WHERE experiment_id = $1`,
        [id],
      )).rows[0];
      if (!experiment || !['monitoring', 'closed'].includes(experiment.state)) {
        throw new Error('OPTIMIZATION_MEASUREMENT_STATE_INVALID');
      }
      const existing = (await client.query(
        `SELECT measurement_id
           FROM workflow_platform.optimization_measurement
          WHERE experiment_id = $1
            AND checkpoint_day = $2
            AND window_start = $3::date
            AND window_end = $4::date
            AND source_watermark = $5
            AND metrics_sha256 = $6
          ORDER BY measurement_id DESC
          LIMIT 1`,
        [id, checkpointDay, start, end, watermark, metricsSha256],
      )).rows[0];
      if (existing) {
        return {
          measurementId: existing.measurement_id,
          experimentId: id,
          checkpointDay,
          duplicate: true,
        };
      }
      const inserted = (await client.query(
        `INSERT INTO workflow_platform.optimization_measurement (
             experiment_id, checkpoint_day, window_start, window_end,
             source_watermark, sample_state, metrics, metrics_sha256,
             quality_flags, created_at
         ) VALUES (
             $1, $2, $3::date, $4::date, $5, $6, $7::jsonb, $8,
             $9::text[], $10
         )
         RETURNING measurement_id`,
        [
          id,
          checkpointDay,
          start,
          end,
          watermark,
          sampleState,
          JSON.stringify(metrics),
          metricsSha256,
          uniqueFlags,
          new Date(this.clock()).toISOString(),
        ],
      )).rows[0];
      return {
        measurementId: inserted.measurement_id,
        experimentId: id,
        checkpointDay,
        duplicate: false,
      };
    });
  }

  async activeProductKeys() {
    const rows = (await this.pool.query(
      `SELECT store_code, product_id
         FROM workflow_platform.optimization_experiment
        WHERE state = ANY($1::text[])`,
      [ACTIVE_STATES],
    )).rows;
    return new Set(rows.map((row) => `${row.store_code}:${row.product_id}`));
  }
}
