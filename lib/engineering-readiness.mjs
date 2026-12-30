export const REQUIRED_READINESS_EVIDENCE = Object.freeze([
  ['EV-SELFHOSTED-GATES-001', 'selfhosted'],
  ['EV-BACKUP-HEALTH-001', 'durability'],
  ['EV-BACKUP-RETENTION-001', 'durability'],
  ['EV-ENG-LOAD-EXTREME-001', 'capacity'],
  ['EV-ENG-SOAK-LONG-001', 'resilience'],
  ['EV-ENG-MULTINODE-SOAK-001', 'resilience'],
  ['EV-ENG-NODE-FAILOVER-001', 'resilience'],
  ['EV-ENG-POSTGRES-HA-FAILOVER-001', 'resilience'],
  ['EV-ENG-HA-CONSENSUS-001', 'resilience'],
  ['EV-ENG-PAGINATION-FAULTS-001', 'resilience'],
  ['EV-INTERNAL-COMMERCE-TOOLS-{date}-001', 'business_tools'],
  ['EV-SG-ORDER-FRESHNESS-{date}-001', 'data_quality'],
  ['EV-SG-DAILY-BRIEF-{date}-001', 'reporting'],
]);

export const DECLARED_PRODUCTION_BLOCKERS = Object.freeze([
  {
    code: 'production_distributed_ha',
    title: '生产跨机分布式 HA 共识与真实网络分区未部署',
    impact: '隔离主备、fencing、文件 quorum 和两小时多进程长稳已通过，但当前主机不足以验证跨物理机分区。',
  },
  {
    code: 'external_write_authorization',
    title: '真实外部写入缺少逐动作授权',
    impact: '广告和 WMS 写合同已实现，真实写入次数仍为 0。',
  },
  {
    code: 'customer_service_scope',
    title: '客服接口缺少官方授权 scope',
    impact: '官方返回 105005，且客服范围继续冻结。',
  },
  {
    code: 'finance_cost_profit',
    title: '真实成本、到账和利润数据未接入',
    impact: '平台结算贡献不能视为利润。',
  },
  {
    code: 'historical_price_backfill',
    title: '历史订单价格明细回补暂停',
    impact: '按用户要求暂停，不继续请求旧订单价格明细。',
  },
]);

function count(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

export function evaluateEngineeringReadiness({
  evidence = [],
  runtime = {},
  blockers = DECLARED_PRODUCTION_BLOCKERS,
} = {}) {
  const evidenceChecks = evidence.every(
    (item) => item.present === true && item.fresh === true && item.reportOk === true,
  );
  const streamCounts = runtime.streams ?? {};
  const workOrders = runtime.workOrders ?? {};
  const source = runtime.source ?? {};
  const schedule = runtime.schedule ?? {};
  const checks = {
    required_evidence_fresh_and_passed: evidenceChecks,
    no_failed_or_stale_streams:
      count(streamCounts.failed) === 0
      && count(streamCounts.stale) === 0
      && count(streamCounts.late) === 0,
    expected_never_streams_bounded: count(streamCounts.never) <= 2,
    no_open_p0_or_p1_work_orders:
      count(workOrders.p0) === 0 && count(workOrders.p1) === 0,
    open_p2_work_orders_bounded: count(workOrders.p2) <= 1,
    source_runtime_healthy:
      count(source.failed24h) === 0
      && count(source.externalWriteRuns) === 0,
    schedule_runtime_healthy:
      count(schedule.outcomeUnknown) === 0
      && count(schedule.externalWriteRuns) === 0
      && count(schedule.executorUnavailable) === 0,
    latest_maintenance_succeeded: runtime.maintenance?.latestStatus === 'succeeded',
  };
  const dimensions = {
    durability: evidence
      .filter((item) => item.category === 'durability')
      .every((item) => item.present && item.fresh && item.reportOk),
    resilience: evidence
      .filter((item) => ['resilience', 'capacity'].includes(item.category))
      .every((item) => item.present && item.fresh && item.reportOk),
    business_tools: evidence
      .filter((item) => item.category === 'business_tools')
      .every((item) => item.present && item.fresh && item.reportOk),
    data_quality: evidence
      .filter((item) => ['data_quality', 'reporting'].includes(item.category))
      .every((item) => item.present && item.fresh && item.reportOk),
  };
  const currentScopeReady = Object.values(checks).every(Boolean);
  const readiness = {
    current_sg_scope_ready: currentScopeReady,
    production_distributed_ha_ready: false,
    production_external_write_ready: false,
    customer_service_ready: false,
    finance_profit_ready: false,
  };
  const status = currentScopeReady
    ? 'ready_for_current_scope_with_declared_blockers'
    : 'not_ready';
  return {
    status,
    ok: currentScopeReady,
    checks,
    dimensions,
    readiness,
    declared_blockers: blockers,
  };
}
