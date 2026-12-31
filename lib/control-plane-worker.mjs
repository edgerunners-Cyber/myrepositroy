import { performance } from 'node:perf_hooks';
import { safeControlPlaneErrorCode } from './control-plane-run-journal.mjs';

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
    sourceWorker = null,
    schedulingWorker = null,
    agentWorker = null,
    intelligenceWorker = null,
    collaborationWorker = null,
    observabilityWorker = null,
    credentialWatchdog = null,
    optimizationReviewWorker = null,
    chiefOrchestrator = null,
    health = null,
    runJournal = null,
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
    if (
      sourceWorker !== null
      && typeof sourceWorker?.runOnce !== 'function'
    ) {
      throw new Error('Control-plane worker sourceWorker.runOnce is invalid');
    }
    if (
      schedulingWorker !== null
      && typeof schedulingWorker?.runOnce !== 'function'
    ) {
      throw new Error(
        'Control-plane worker schedulingWorker.runOnce is invalid',
      );
    }
    if (
      agentWorker !== null
      && typeof agentWorker?.runOnce !== 'function'
    ) {
      throw new Error('Control-plane worker agentWorker.runOnce is invalid');
    }
    if (
      intelligenceWorker !== null
      && typeof intelligenceWorker?.runOnce !== 'function'
    ) {
      throw new Error('Control-plane worker intelligenceWorker.runOnce is invalid');
    }
    if (
      collaborationWorker !== null
      && typeof collaborationWorker?.runOnce !== 'function'
    ) {
      throw new Error(
        'Control-plane worker collaborationWorker.runOnce is invalid',
      );
    }
    if (
      observabilityWorker !== null
      && typeof observabilityWorker?.runOnce !== 'function'
    ) {
      throw new Error(
        'Control-plane worker observabilityWorker.runOnce is invalid',
      );
    }
    if (
      credentialWatchdog !== null
      && typeof credentialWatchdog?.runOnce !== 'function'
    ) {
      throw new Error(
        'Control-plane worker credentialWatchdog.runOnce is invalid',
      );
    }
    if (
      optimizationReviewWorker !== null
      && typeof optimizationReviewWorker?.runOnce !== 'function'
    ) {
      throw new Error(
        'Control-plane worker optimizationReviewWorker.runOnce is invalid',
      );
    }
    if (
      chiefOrchestrator !== null
      && typeof chiefOrchestrator?.supervise !== 'function'
    ) {
      throw new Error(
        'Control-plane worker chiefOrchestrator.supervise is invalid',
      );
    }
    if (
      runJournal !== null
      && (
        typeof runJournal?.start !== 'function'
        || typeof runJournal?.finish !== 'function'
      )
    ) {
      throw new Error('Control-plane worker runJournal is invalid');
    }
    this.businessWorker = businessWorker;
    this.toolFactory = toolFactory;
    this.operationsWorker = operationsWorker;
    this.sourceWorker = sourceWorker;
    this.schedulingWorker = schedulingWorker;
    this.agentWorker = agentWorker;
    this.intelligenceWorker = intelligenceWorker;
    this.collaborationWorker = collaborationWorker;
    this.observabilityWorker = observabilityWorker;
    this.credentialWatchdog = credentialWatchdog;
    this.optimizationReviewWorker = optimizationReviewWorker;
    this.chiefOrchestrator = chiefOrchestrator;
    this.health = health;
    this.runJournal = runJournal;
    this.lockNamespace = checkedLockPart(lockNamespace, 'lock namespace');
    this.lockKey = checkedLockPart(lockKey, 'lock key');
  }

  async runOnce() {
    const client = await this.pool.connect();
    let acquired = false;
    let result = null;
    let runError = null;
    const startedAt = new Date();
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
      const stageFailures = [];
      const stage = async (name, work) => {
        const started = performance.now();
        try {
          const value = await work();
          return { ok: true, value };
        } catch (error) {
          stageFailures.push({
            stage: name,
            code: safeControlPlaneErrorCode(error),
          });
          return { ok: false, errorCode: safeControlPlaneErrorCode(error) };
        } finally {
          stageMs[name] = Math.round((performance.now() - started) * 1000) / 1000;
        }
      };
      let journalRun = null;
      let historyErrorCode = null;
      let orphanStage = { ok: true, value: null };
      let predecessorFailed = false;
      const skippedStages = [];
      if (this.runJournal !== null) {
        if (typeof this.runJournal.recoverOrphaned === 'function') {
          orphanStage = await stage(
            'runJournalRecovery',
            () => this.runJournal.recoverOrphaned(),
          );
        }
        try {
          journalRun = await this.runJournal.start(startedAt);
        } catch (error) {
          historyErrorCode = safeControlPlaneErrorCode(
            error,
            'CONTROL_PLANE_RUN_HISTORY_UNAVAILABLE',
          );
        }
      }

      const sequentialStage = async (name, work) => {
        if (predecessorFailed) {
          skippedStages.push(name);
          return {
            ok: false,
            skipped: true,
            errorCode: 'CONTROL_PLANE_PREDECESSOR_FAILED',
          };
        }
        const outcome = await stage(name, work);
        if (!outcome.ok) predecessorFailed = true;
        return outcome;
      };

      let credentialStage = { ok: true, value: null };
      if (this.credentialWatchdog !== null) {
        credentialStage = await stage(
          'credentialRefresh',
          () => this.credentialWatchdog.runOnce(),
        );
        if (
          credentialStage.ok
          && credentialStage.value?.ok === false
        ) {
          credentialStage = {
            ok: false,
            errorCode: 'CREDENTIAL_EXPIRY_GUARD_FAILED',
            value: credentialStage.value,
          };
          stageFailures.push({
            stage: 'credentialRefresh',
            code: 'CREDENTIAL_EXPIRY_GUARD_FAILED',
          });
          predecessorFailed = true;
        } else if (
          credentialStage.ok
          && credentialStage.value?.degraded > 0
        ) {
          stageFailures.push({
            stage: 'credentialRefresh',
            code: 'CREDENTIAL_REFRESH_DEGRADED',
          });
        } else if (!credentialStage.ok) {
          predecessorFailed = true;
        }
      }

      const optimizationReviewStage =
        this.optimizationReviewWorker === null
          ? { ok: true, value: null }
          : await stage(
            'optimizationReview',
            () => this.optimizationReviewWorker.runOnce({
              workerId: 'control-plane-optimization-review',
            }),
          );

      const routedStage = this.businessWorker === null
        ? { ok: true, value: null }
        : await sequentialStage('businessRoute', () => this.businessWorker.runOnce());
      const recoveredStage = await sequentialStage(
        'toolRecover',
        () => this.toolFactory.recoverInterrupted(),
      );
      const receivedStage = await sequentialStage(
        'toolReceive',
        () => this.toolFactory.receiveQueuedDispatches(),
      );
      const executionStage = await sequentialStage(
        'toolExecute',
        () => this.toolFactory.executeOne(),
      );
      const deliveryStage = await sequentialStage(
        'toolDeliver',
        () => this.toolFactory.deliverResults(),
      );
      const ingestedStage = await sequentialStage(
        'operationsIngest',
        () => this.operationsWorker.ingestCurrentSignals(),
      );
      const handledStage = await sequentialStage(
        'operationsHandle',
        () => this.operationsWorker.runOnce({ ingest: false }),
      );
      const sourceStage = this.sourceWorker === null
        ? { ok: true, value: null }
        : await stage(
          'sourceRegistry',
          () => this.sourceWorker.runOnce(),
        );
      const schedulingStage = this.schedulingWorker === null
        ? { ok: true, value: null }
        : await stage(
          'scheduleRegistry',
          () => this.schedulingWorker.runOnce(),
        );
      const agentStage = this.agentWorker === null
        ? { ok: true, value: null }
        : await stage(
          'agentRegistry',
          () => this.agentWorker.runOnce(),
        );
      const intelligenceStage = this.intelligenceWorker === null
        ? { ok: true, value: null }
        : await stage(
          'intelligenceReview',
          () => this.intelligenceWorker.runOnce(),
        );
      const collaborationStage = this.collaborationWorker === null
        ? { ok: true, value: null }
        : await stage(
          'collaborationSync',
          () => this.collaborationWorker.runOnce(),
        );
      const observabilityStage = this.observabilityWorker === null
        ? { ok: true, value: null }
        : await stage(
          'observabilityCapture',
          () => this.observabilityWorker.runOnce(),
        );
      let healthStage = { ok: true, value: null };
      if (this.health !== null) {
        healthStage = await stage('healthSnapshot', () => this.health.snapshot());
      }
      const chiefStage = this.chiefOrchestrator === null
        ? { ok: true, value: null }
        : await stage(
          'chiefSupervision',
          () => this.chiefOrchestrator.supervise({
            stageFailures: structuredClone(stageFailures),
            execution: executionStage.ok ? executionStage.value : null,
            credentialWatch: credentialStage.ok
              ? credentialStage.value
              : credentialStage.value ?? null,
            optimizationReview: optimizationReviewStage.ok
              ? optimizationReviewStage.value
              : null,
            health: healthStage.ok ? healthStage.value : null,
            source: sourceStage.ok ? sourceStage.value : null,
            scheduling: schedulingStage.ok ? schedulingStage.value : null,
          }),
        );
      const chiefSupervision = chiefStage.ok
        ? chiefStage.value
        : {
          status: 'critical',
          code: 'CHIEF_ORCHESTRATOR_FAILED',
          errorCode: chiefStage.errorCode,
        };
      const ok = stageFailures.length === 0
        && chiefSupervision?.status !== 'critical';
      if (journalRun !== null) {
        try {
          await this.runJournal.finish({
            runId: journalRun.runId,
            status: ok ? 'succeeded' : 'failed',
            stageMs,
            stageFailures,
            finishedAt: new Date(),
          });
        } catch (error) {
          historyErrorCode = safeControlPlaneErrorCode(
            error,
            'CONTROL_PLANE_RUN_HISTORY_WRITE_FAILED',
          );
        }
      }
      result = {
        locked: true,
        processed: true,
        ok,
        status: ok ? 'succeeded' : 'failed',
        runId: journalRun?.runId ?? null,
        history: {
          recorded: journalRun !== null && historyErrorCode === null,
          errorCode: historyErrorCode,
        },
        runJournalRecovery: orphanStage.ok ? orphanStage.value : null,
        routed: routedStage.ok ? routedStage.value : null,
        recovered: recoveredStage.ok ? recoveredStage.value : null,
        received: receivedStage.ok ? receivedStage.value : null,
        execution: executionStage.ok ? executionStage.value : null,
        delivery: deliveryStage.ok ? deliveryStage.value : null,
        ingested: ingestedStage.ok ? ingestedStage.value : null,
        handled: handledStage.ok ? handledStage.value : null,
        source: sourceStage.ok ? sourceStage.value : null,
        scheduling: schedulingStage.ok ? schedulingStage.value : null,
        agent: agentStage.ok ? agentStage.value : null,
        intelligence: intelligenceStage.ok ? intelligenceStage.value : null,
        collaboration: collaborationStage.ok ? collaborationStage.value : null,
        observability: observabilityStage.ok ? observabilityStage.value : null,
        credentialWatch: credentialStage.ok
          ? credentialStage.value
          : credentialStage.value ?? {
            ok: false,
            code: 'CREDENTIAL_EXPIRY_GUARD_FAILED',
            errorCode: credentialStage.errorCode,
          },
        optimizationReview: optimizationReviewStage.ok
          ? optimizationReviewStage.value
          : {
            ok: false,
            code: 'OPTIMIZATION_REVIEW_STAGE_FAILED',
            errorCode: optimizationReviewStage.errorCode,
          },
        chiefSupervision,
        stageMs,
        stageFailures,
        skippedStages,
        health: healthStage.ok
          ? healthStage.value
          : {
            ok: false,
            code: 'CONTROL_PLANE_HEALTH_UNAVAILABLE',
            errorCode: healthStage.errorCode,
          },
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
