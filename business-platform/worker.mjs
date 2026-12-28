const MAXIMUM_BATCH_SIZE = 200;
const SHOP_ID = /^\d{1,30}$/;
const REFERENCE_ID = /^(?:\d{1,30}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const ROUTE_RESULT_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;

const ANOMALY_RISK = Object.freeze({
  info: 'low',
  warning: 'medium',
  error: 'high',
  critical: 'blocked',
});
const REVIEW_RISK = Object.freeze({
  info: 'low',
  warning: 'low',
  error: 'medium',
  critical: 'high',
});
const TICKET_RISK = Object.freeze({
  info: 'low',
  warning: 'medium',
  error: 'high',
  critical: 'blocked',
});

const OPERATOR_COMMANDS = Object.freeze({
  'customer.review': Object.freeze({
    cardType: 'customer_request',
    summary: 'Operator requested customer-service review',
  }),
  'order.review': Object.freeze({
    cardType: 'order_exception',
    summary: 'Operator requested order exception review',
  }),
  'warehouse.review': Object.freeze({
    cardType: 'warehouse_operation',
    summary: 'Operator requested warehouse operation review',
  }),
  'data.review': Object.freeze({
    cardType: 'data_quality',
    summary: 'Operator requested data quality review',
  }),
  'daily.review': Object.freeze({
    cardType: 'daily_review',
    summary: 'Operator requested daily business review',
  }),
});

const ROUTES = Object.freeze({
  data_platform_anomaly: Object.freeze({
    cardType: 'data_quality',
    route: 'data_platform_maintenance',
    policyCode: 'data_platform.anomaly.v1',
    requiresApproval: false,
    riskBySeverity: ANOMALY_RISK,
    summary: 'Data platform anomaly requires maintenance review',
  }),
  data_platform_daily_report: Object.freeze({
    cardType: 'daily_review',
    route: 'human_review',
    policyCode: 'data_platform.daily_report.v1',
    requiresApproval: false,
    riskBySeverity: REVIEW_RISK,
    summary: 'Daily data report is ready for human review',
  }),
  external_command: Object.freeze({
    schemaVersion: 'operator-command.v1',
    route: 'human_review',
    requiresApproval: false,
  }),
  data_ticket: Object.freeze({
    schemaVersion: 'data-ticket.v1',
    cardType: 'data_quality',
    route: 'human_review',
    policyCode: 'business.ticket.data.v1',
    requiresApproval: false,
    riskBySeverity: TICKET_RISK,
    summary: 'Data ticket is ready for human review',
  }),
  exception_ticket: Object.freeze({
    schemaVersion: 'exception-ticket.v1',
    cardType: 'order_exception',
    route: 'human_review',
    policyCode: 'business.ticket.exception.v1',
    requiresApproval: false,
    riskBySeverity: TICKET_RISK,
    summary: 'Exception ticket is ready for human review',
  }),
  tool_result: Object.freeze({
    schemaVersion: 'tool-result.v1',
    cardType: 'data_quality',
    route: 'human_review',
    policyCode: 'business.tool_result.review.v1',
    requiresApproval: false,
    riskBySeverity: TICKET_RISK,
    summary: 'Tool result requires human review',
  }),
});

function checkedLimit(value) {
  const limit = Number(value);
  if (
    !Number.isInteger(limit)
    || limit < 1
    || limit > MAXIMUM_BATCH_SIZE
  ) {
    throw new Error(
      `Business platform worker limit must be 1..${MAXIMUM_BATCH_SIZE}`,
    );
  }
  return limit;
}

function ignored(code = 'BUSINESS_SIGNAL_UNSUPPORTED_SCHEMA') {
  return { action: 'ignored', code };
}

function failed(code) {
  return { action: 'failed', code };
}

function routedSignalPayload(signal) {
  return {
    schemaVersion: 'routed-signal.v1',
    sourceType: signal.sourceType,
    signalId: String(signal.signalId),
    severity: signal.severity,
    sourcePayloadSha256: signal.payloadSha256,
  };
}

function routeOperatorCommand(signal, payload) {
  const definition = ROUTES.external_command;
  if (payload.schemaVersion !== definition.schemaVersion) {
    return ignored();
  }
  if (
    typeof payload.command !== 'string'
    || !Object.hasOwn(OPERATOR_COMMANDS, payload.command)
    || typeof payload.shopId !== 'string'
    || !SHOP_ID.test(payload.shopId)
    || typeof payload.referenceId !== 'string'
    || !REFERENCE_ID.test(payload.referenceId)
  ) {
    return failed('BUSINESS_SIGNAL_OPERATOR_COMMAND_INVALID');
  }
  if (signal.shopId === null || signal.shopId !== payload.shopId) {
    return failed('BUSINESS_SIGNAL_SHOP_SCOPE_INVALID');
  }
  const command = OPERATOR_COMMANDS[payload.command];
  return {
    action: 'card',
    cardType: command.cardType,
    riskLevel: 'low',
    policyCode: `operator.command.v1.${payload.command}`,
    route: 'human_review',
    requiresApproval: false,
    payload: {
      schemaVersion: definition.schemaVersion,
      command: payload.command,
      shopId: payload.shopId,
      referenceId: payload.referenceId,
    },
    summary: command.summary,
  };
}

export function routeBusinessSignal({ signal, payload }) {
  const definition = Object.hasOwn(ROUTES, signal.sourceType)
    ? ROUTES[signal.sourceType]
    : null;
  if (!definition) {
    return ignored('BUSINESS_SIGNAL_UNSUPPORTED_SOURCE');
  }
  if (signal.sourceType === 'external_command') {
    return routeOperatorCommand(signal, payload);
  }
  if (
    Object.hasOwn(definition, 'schemaVersion')
    && payload.schemaVersion !== definition.schemaVersion
  ) {
    return ignored();
  }
  return {
    action: 'card',
    cardType: definition.cardType,
    riskLevel: definition.riskBySeverity[signal.severity] ?? 'blocked',
    policyCode: definition.policyCode,
    route: definition.route,
    requiresApproval: definition.requiresApproval,
    payload: routedSignalPayload(signal),
    summary: definition.summary,
  };
}

function safeFailureCode(error, fallback = 'BUSINESS_SIGNAL_ROUTE_FAILED') {
  return typeof error?.code === 'string'
    && ROUTE_RESULT_CODE.test(error.code)
    ? error.code
    : fallback;
}

function safeResultCode(value, fallback = 'BUSINESS_SIGNAL_ROUTE_FAILED') {
  return typeof value === 'string' && ROUTE_RESULT_CODE.test(value)
    ? value
    : fallback;
}

export class BusinessPlatformWorker {
  constructor({ pool, business }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Business platform worker requires PostgreSQL pool');
    }
    if (!business || typeof business.routeSignal !== 'function') {
      throw new Error('Business platform worker requires business.routeSignal');
    }
    this.pool = pool;
    this.business = business;
  }

  async runOnce({ limit = 50 } = {}) {
    const maximum = checkedLimit(limit);
    const received = (await this.pool.query(
      `SELECT signal_id, source_type, shop_id, severity,
              payload_sha256, received_at
         FROM business_platform.signal
        WHERE status = 'received'
        ORDER BY received_at, signal_id
        LIMIT $1`,
      [maximum],
    )).rows;
    const cards = [];
    const failures = [];
    let routed = 0;
    let ignoredCount = 0;
    let failedCount = 0;
    let duplicates = 0;

    for (const row of received) {
      const signalId = String(row.signal_id);
      try {
        const result = await this.business.routeSignal(
          row.signal_id,
          routeBusinessSignal,
        );
        if (result.outcome === 'carded' || result.outcome === 'already_carded') {
          routed += 1;
          const duplicate = result.outcome === 'already_carded'
            || result.duplicate === true;
          if (duplicate) duplicates += 1;
          cards.push({
            signalId,
            cardId: String(result.cardId),
            duplicate,
          });
        } else if (
          result.outcome === 'ignored'
          || (
            result.outcome === 'already_terminal'
            && result.status === 'ignored'
          )
        ) {
          ignoredCount += 1;
        } else if (
          result.outcome === 'failed'
          || (
            result.outcome === 'already_terminal'
            && result.status === 'failed'
          )
        ) {
          failedCount += 1;
          failures.push({
            signalId,
            code: safeResultCode(
              result.code,
              'BUSINESS_SIGNAL_PREVIOUSLY_FAILED',
            ),
          });
        } else {
          failedCount += 1;
          failures.push({
            signalId,
            code: 'BUSINESS_SIGNAL_ROUTE_RESULT_INVALID',
          });
        }
      } catch (error) {
        failedCount += 1;
        failures.push({
          signalId,
          code: safeFailureCode(error),
        });
      }
    }

    let approvalExpiry = null;
    if (typeof this.business.expireDueApprovals === 'function') {
      approvalExpiry = await this.business.expireDueApprovals({
        limit: maximum,
      });
    }

    return {
      inspected: received.length,
      routed,
      ignored: ignoredCount,
      failed: failedCount,
      duplicates,
      cards,
      failures,
      ...(approvalExpiry === null ? {} : { approvalExpiry }),
    };
  }
}

export const BUSINESS_SIGNAL_ROUTES = ROUTES;
