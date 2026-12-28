import { performance } from 'node:perf_hooks';

const DEFAULT_LOCK_NAMESPACE = 1229865299;
const DEFAULT_LOCK_KEY = 1;

function checkedLockPart(value, label) {
  if (
    !Number.isInteger(value)
    || value < -2147483648
    || value > 2147483647
  ) {
    throw new Error(`Control-plane worker ${label} invalid`);
  }
  return value;
}

async function releaseClient(client, acquired, namespace, key) {
  let unlockError = null;
  let releaseError = null;
  if (acquired) {
    try {
      const result = await client.query(
        'SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked',
        [namespace, key],
      );
      if (result.rows[0]?.unlocked !== true) {
        throw new Error('Control-plane advisory lock was not held at release');
      }
    } catch (error) {
      unlockError = error;
    }
  }
  try {
    // A client whose advisory lock could not be released must be destroyed
    // instead of returning a potentially locked connection to the pool.
    client.release(unlockError ?? undefined);
  } catch (error) {
    releaseError = error;
  }
  return { unlockError, releaseError };
}

export class ControlPlaneWorker {
  constructor({
    pool,
    businessWorker = null,
    toolFactory,
    operationsWorker,
    health = null,
    lockNamespace = DEFAULT_LOCK_NAMESPACE,
    lockKey = DEFAULT_LOCK_KEY,
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Control-plane worker requires PostgreSQL pool');
    }
    for (const method of [
      'recoverInterrupted',
      'receiveQueuedDispatches',
      'executeOne',
      'deliverResults',
    ]) {
      if (!toolFactory || typeof toolFactory[method] !== 'function') {
        throw new Error(`Control-plane worker requires toolFactory.${method}`);
      }
    }
    for (const method of ['ingestCurrentSignals', 'runOnce']) {
      if (!operationsWorker || typeof operationsWorker[method] !== 'function') {
        throw new Error(`Control-plane worker requires operationsWorker.${method}`);
      }
    }
    this.pool = pool;
    if (
      businessWorker !== null
      && typeof businessWorker?.runOnce !== 'function'
    ) {
      throw new Error('Control-plane worker businessWorker.runOnce is invalid');
    }
    if (health !== null && typeof health?.snapshot !== 'function') {
      throw new Error('Control-plane worker health.snapshot is invalid');
    }
    this.businessWorker = businessWorker;
    this.toolFactory = toolFactory;
    this.operationsWorker = operationsWorker;
    this.health = health;
    this.lockNamespace = checkedLockPart(lockNamespace, 'lock namespace');
    this.lockKey = checkedLockPart(lockKey, 'lock key');
  }

  async runOnce() {
    const client = await this.pool.connect();
    let acquired = false;
    let result = null;
    let runError = null;
    try {
      const lock = await client.query(
        'SELECT pg_try_advisory_lock($1::integer, $2::integer) AS locked',
        [this.lockNamespace, this.lockKey],
      );
      acquired = lock.rows[0]?.locked === true;
      if (!acquired) {
        return { locked: false, processed: false };
      }

      const stageMs = {};
      const stage = async (name, work) => {
        const started = performance.now();
        try {
          return await work();
        } finally {
          stageMs[name] = Math.round((performance.now() - started) * 1000) / 1000;
        }
      };
      const routed = this.businessWorker === null
        ? null
        : await stage('businessRoute', () => this.businessWorker.runOnce());
      const recovered = await stage(
        'toolRecover',
        () => this.toolFactory.recoverInterrupted(),
      );
      const received = await stage(
        'toolReceive',
        () => this.toolFactory.receiveQueuedDispatches(),
      );
      const execution = await stage(
        'toolExecute',
        () => this.toolFactory.executeOne(),
      );
      const delivery = await stage(
        'toolDeliver',
        () => this.toolFactory.deliverResults(),
      );
      const ingested = await stage(
        'operationsIngest',
        () => this.operationsWorker.ingestCurrentSignals(),
      );
      const handled = await stage(
        'operationsHandle',
        () => this.operationsWorker.runOnce({ ingest: false }),
      );
      let health = null;
      if (this.health !== null) {
        try {
          health = await stage('healthSnapshot', () => this.health.snapshot());
        } catch {
          health = {
            ok: false,
            code: 'CONTROL_PLANE_HEALTH_UNAVAILABLE',
          };
        }
      }
      result = {
        locked: true,
        processed: true,
        routed,
        recovered,
        received,
        execution,
        delivery,
        ingested,
        handled,
        stageMs,
        health,
      };
    } catch (error) {
      runError = error;
    } finally {
      const { unlockError, releaseError } = await releaseClient(
        client,
        acquired,
        this.lockNamespace,
        this.lockKey,
      );
      const cleanupErrors = [unlockError, releaseError].filter(Boolean);
      if (cleanupErrors.length > 0) {
        if (runError) {
          throw new AggregateError(
            [runError, ...cleanupErrors],
            'Control-plane worker run and cleanup both failed',
          );
        }
        throw cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, 'Control-plane worker cleanup failed');
      }
    }
    if (runError) throw runError;
    return result;
  }
}
