const OUTCOMES = new Set(['succeeded', 'blocked', 'outcome_unknown']);

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function fixedResult(outcome, readbackConfirmed = false) {
  return {
    workflow_outcome: outcome,
    readback_confirmed: readbackConfirmed,
  };
}

export class WorkflowExecutionRuntime {
  constructor({ requests, outbox = null, executors }) {
    if (!requests) throw new Error('Workflow runtime requires request service');
    if (!plainObject(executors)) {
      throw new Error('Workflow runtime executors invalid');
    }
    this.requests = requests;
    this.outbox = outbox;
    this.executors = executors;
  }

  async finishUnknown(claim, errorCode) {
    return this.requests.finishRequest({
      requestId: claim.requestId,
      leaseToken: claim.leaseToken,
      outcome: 'outcome_unknown',
      result: fixedResult('outcome_unknown'),
      errorCode,
    });
  }

  async executeNext({
    workerId,
    leaseSeconds,
    nodeCodes = null,
  } = {}) {
    const claim = await this.requests.claimNext({
      workerId,
      ...(leaseSeconds === undefined ? {} : { leaseSeconds }),
      nodeCodes,
    });
    if (!claim) return null;
    const executor = this.executors[claim.nodeCode];
    if (!executor || typeof executor.execute !== 'function') {
      const finished = await this.requests.finishRequest({
        requestId: claim.requestId,
        leaseToken: claim.leaseToken,
        outcome: 'blocked',
        result: fixedResult('blocked'),
        errorCode: 'WORKFLOW_EXECUTOR_NOT_CONFIGURED',
      });
      return {
        ...finished,
        readbackConfirmed: false,
        deliveryQueued: false,
      };
    }

    let execution;
    try {
      execution = await executor.execute(claim);
    } catch (error) {
      const definitelyNotStarted =
        error?.definiteFailure === true
        && error?.externalWriteState === 'not_started';
      if (definitelyNotStarted) {
        const blocked = await this.requests.finishRequest({
          requestId: claim.requestId,
          leaseToken: claim.leaseToken,
          outcome: 'blocked',
          result: fixedResult('blocked'),
          errorCode: 'WORKFLOW_EXECUTION_PREFLIGHT_BLOCKED',
        });
        return {
          ...blocked,
          readbackConfirmed: false,
          deliveryQueued: false,
        };
      }
      const unknown = await this.finishUnknown(
        claim,
        'WORKFLOW_EXECUTION_OUTCOME_UNKNOWN',
      );
      return {
        ...unknown,
        readbackConfirmed: false,
        deliveryQueued: false,
      };
    }

    if (!plainObject(execution) || !OUTCOMES.has(execution.outcome)) {
      const unknown = await this.finishUnknown(
        claim,
        'WORKFLOW_EXECUTOR_RESULT_INVALID',
      );
      return {
        ...unknown,
        readbackConfirmed: false,
        deliveryQueued: false,
      };
    }

    let outcome = execution.outcome;
    let readbackConfirmed = false;
    let errorCode = execution.errorCode ?? null;
    if (outcome === 'succeeded') {
      if (typeof executor.readback !== 'function') {
        outcome = 'outcome_unknown';
        errorCode = 'WORKFLOW_READBACK_NOT_CONFIGURED';
      } else {
        try {
          const readback = await executor.readback({
            request: claim,
            execution,
          });
          readbackConfirmed = readback?.confirmed === true;
        } catch {
          readbackConfirmed = false;
        }
        if (!readbackConfirmed) {
          outcome = 'outcome_unknown';
          errorCode = 'WORKFLOW_READBACK_UNCONFIRMED';
        }
      }
    }

    if (outcome !== 'succeeded') readbackConfirmed = false;
    const safeResult = plainObject(execution.result)
      ? {
        ...execution.result,
        workflow_outcome: outcome,
        readback_confirmed: outcome === 'succeeded'
          ? readbackConfirmed
          : false,
      }
      : fixedResult(outcome, readbackConfirmed);
    let finished;
    try {
      finished = await this.requests.finishRequest({
        requestId: claim.requestId,
        leaseToken: claim.leaseToken,
        outcome,
        result: safeResult,
        errorCode,
      });
    } catch {
      const unknown = await this.finishUnknown(
        claim,
        'WORKFLOW_RESULT_SERIALIZATION_BLOCKED',
      );
      return {
        ...unknown,
        readbackConfirmed: false,
        deliveryQueued: false,
      };
    }

    let deliveryQueued = false;
    if (this.outbox) {
      const delivery = plainObject(execution.delivery)
        ? execution.delivery
        : null;
      const targetRecordId = delivery?.targetRecordId
        ?? (claim.sourceKind === 'feishu_bitable' ? claim.sourceRef : null);
      if (targetRecordId) {
        try {
          await this.outbox.enqueueDelivery({
            requestId: claim.requestId,
            targetRecordId,
            safeFields: delivery?.safeFields ?? {
              'Request State': outcome,
              ...(errorCode ? { 'Error Code': errorCode } : {}),
            },
            projectionRef: delivery?.projectionRef ?? null,
          });
          deliveryQueued = true;
        } catch {
          deliveryQueued = false;
        }
      }
    }
    return {
      ...finished,
      readbackConfirmed,
      deliveryQueued,
    };
  }
}
