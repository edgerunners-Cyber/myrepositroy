const ROUTES = Object.freeze({
  data_platform_anomaly: Object.freeze({
    cardType: 'data_quality',
    route: 'data_platform_maintenance',
    policyCode: 'data_platform.anomaly.v1',
    requiresApproval: false,
    riskBySeverity: Object.freeze({
      info: 'low',
      warning: 'medium',
      error: 'high',
      critical: 'blocked',
    }),
    summary: 'Data platform anomaly requires maintenance review',
  }),
  data_platform_daily_report: Object.freeze({
    cardType: 'daily_review',
    route: 'human_review',
    policyCode: 'data_platform.daily_report.v1',
    requiresApproval: false,
    riskBySeverity: Object.freeze({
      info: 'low',
      warning: 'low',
      error: 'medium',
      critical: 'high',
    }),
    summary: 'Daily data report is ready for human review',
  }),
});

function checkedLimit(value) {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('Business platform worker limit must be 1..200');
  }
  return limit;
}

export class BusinessPlatformWorker {
  constructor({ pool, business }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Business platform worker requires PostgreSQL pool');
    }
    if (
      !business
      || typeof business.createCard !== 'function'
    ) {
      throw new Error('Business platform worker requires business service');
    }
    this.pool = pool;
    this.business = business;
  }

  routeOne(row) {
    const definition = ROUTES[row.source_type];
    if (!definition) {
      throw new Error('Business platform signal has no routing rule');
    }
    return this.business.createCard({
      signalId: row.signal_id,
      cardType: definition.cardType,
      riskLevel: definition.riskBySeverity[row.severity],
      policyCode: definition.policyCode,
      route: definition.route,
      requiresApproval: definition.requiresApproval,
      payload: {
        schemaVersion: 'routed-signal.v1',
        sourceType: row.source_type,
        signalId: String(row.signal_id),
        severity: row.severity,
        sourcePayloadSha256: row.payload_sha256,
      },
      summary: definition.summary,
    });
  }

  async runOnce({ limit = 50 } = {}) {
    const maximum = checkedLimit(limit);
    const sourceTypes = Object.keys(ROUTES);
    const received = (await this.pool.query(
      `SELECT signal_id, source_type, severity, payload_sha256, received_at
         FROM business_platform.signal
        WHERE status = 'received'
          AND source_type = ANY($1::text[])
        ORDER BY received_at, signal_id
        LIMIT $2`,
      [sourceTypes, maximum],
    )).rows;
    const routed = [];
    const failed = [];

    for (const row of received) {
      try {
        const card = await this.routeOne(row);
        routed.push({
          signalId: String(row.signal_id),
          cardId: String(card.cardId),
          duplicate: card.duplicate === true,
        });
      } catch (error) {
        failed.push({
          signalId: String(row.signal_id),
          code: typeof error?.code === 'string'
            && /^[A-Z0-9_]{3,40}$/.test(error.code)
            ? error.code
            : 'BUSINESS_CARD_ROUTE_FAILED',
        });
      }
    }

    return {
      inspected: received.length,
      routed: routed.length,
      failed: failed.length,
      cards: routed,
      failures: failed,
    };
  }
}

export const BUSINESS_SIGNAL_ROUTES = ROUTES;
