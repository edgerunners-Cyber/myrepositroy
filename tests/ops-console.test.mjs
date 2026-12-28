import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderOpsConsoleHtml,
  selectAdsWorkflowProjection,
  selectApprovalRecord,
  selectIdentityCollectionRun,
  selectIncrementalCollectionStates,
  selectOfficialAccountRow,
  selectWmsProjection,
} from '../lib/ops-console.mjs';
import {
  COMMERCE_MODULE_NAMES,
  selectContentAuthorizationMetrics,
  selectFinanceCoverage,
  selectOfficialAuthorizationState,
} from '../lib/commerce-module-projection.mjs';

test('authorization state stays unknown without an official auth_info object', () => {
  assert.equal(
    selectOfficialAuthorizationState({
      auth_info_present: false,
      ad_auth_status: 'AUTHORIZED',
    }),
    'unknown',
  );
  assert.equal(
    selectOfficialAuthorizationState({
      auth_info_present: true,
      ad_auth_status: 'AUTHORIZED',
    }),
    'authorized',
  );
  assert.equal(
    selectOfficialAuthorizationState({
      auth_info_present: true,
      ad_auth_status: 'NORESPONSE',
    }),
    'no_response',
  );
  assert.equal(
    selectOfficialAuthorizationState({
      auth_info_present: true,
      ad_auth_status: null,
    }),
    'unknown',
  );
});

test('content authorization metrics are allowlisted and exclude raw fields', () => {
  const selected = selectContentAuthorizationMetrics({
    latest_record_count: '7',
    authorized_count: '2',
    no_response_count: '1',
    unknown_auth_count: '4',
    item_id_count: '6',
    identity_id_count: '3',
    latest_observed_at: '2026-12-28T01:00:00Z',
    raw_payload: 'SECRET_PAYLOAD',
    url: 'SECRET_MEDIA_URL',
    poster_url: 'SECRET_POSTER_URL',
    signature: 'SECRET_SIGNATURE',
  });
  assert.deepEqual(Object.keys(selected).sort(), [
    'authorizedCount',
    'identityIdCount',
    'itemIdCount',
    'latestObservedAt',
    'latestRecordCount',
    'noResponseCount',
    'unknownAuthCount',
  ]);
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
});

test('finance coverage keeps counts and time only', () => {
  const selected = selectFinanceCoverage({
    statement_count: '2',
    transaction_count: '3',
    unsettled_count: '4',
    payment_count: '5',
    latest_fetched_at: '2026-12-28T01:00:00Z',
    net_amount_minor: 'SECRET_AMOUNT',
    payload: 'SECRET_PAYLOAD',
  });
  assert.deepEqual(Object.keys(selected).sort(), [
    'latestFetchedAt',
    'paymentCount',
    'statementCount',
    'totalSnapshotCount',
    'transactionCount',
    'unsettledCount',
  ]);
  assert.equal(selected.totalSnapshotCount, 14);
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
});

test('ops console official account projection excludes sensitive account fields', () => {
  const selected = selectOfficialAccountRow({
    advertiser_id: 'advertiser-1',
    currency: 'USD',
    timezone: 'Asia/Ho_Chi_Minh',
    display_timezone: 'Asia/Ho_Chi_Minh',
    account_status: 'STATUS_ENABLE',
    fetched_at: '2026-12-25T00:00:00Z',
    name: 'SECRET_NAME',
    email: 'SECRET_EMAIL',
    company: 'SECRET_COMPANY',
    license_url: 'SECRET_SIGNED_URL',
  });
  assert.deepEqual(Object.keys(selected).sort(), [
    'advertiserId',
    'currency',
    'displayTimeZone',
    'fetchedAt',
    'status',
    'timeZone',
  ]);
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
});

test('ops console incremental states keep only SG authorized Ads account', () => {
  const selected = selectIncrementalCollectionStates([
    {
      scope_key: 'metadata:advertiser_info_get:7528350747533623314',
      advertiser_id: '7528350747533623314',
      tool_name: 'advertiser_info_get',
      last_attempt_at: '2026-12-25T08:54:37.687Z',
      last_success_at: '2026-12-25T08:54:37.687Z',
      last_reconcile_success_at: '2026-12-25T08:54:37.686Z',
      last_success_business_date: '2026-12-25',
      last_window_start: '2026-12-19',
      last_window_end: '2026-12-25',
      last_run_id: 'run-1',
      consecutive_failures: 0,
      has_last_error: false,
    },
    {
      scope_key: 'metadata:advertiser_info_get:7504950952621948935',
      advertiser_id: '7504950952621948935',
      tool_name: 'advertiser_info_get',
      last_attempt_at: null,
      last_success_at: null,
      last_reconcile_success_at: null,
      last_success_business_date: null,
      last_window_start: null,
      last_window_end: null,
      last_run_id: null,
      consecutive_failures: 0,
      has_last_error: false,
    },
  ]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].advertiserId, '7528350747533623314');
  assert.equal(JSON.stringify(selected).includes('7504950952621948935'), false);
});

test('ops console approval projection excludes approval text and personal fields', () => {
  const selected = selectApprovalRecord({
    label: '开投审批',
    recordPath: 'pilot/SG-AD-PILOT-001/approval-record.json',
    fileSha256: 'b'.repeat(64),
    parameterCardSha256: 'a'.repeat(64),
    record: {
      status: 'pending',
      approved_by: 'SECRET_APPROVER',
      approval_text: 'SECRET_APPROVAL_TEXT',
      notes: 'SECRET_NOTE',
      approved_parameter_card_sha256: null,
      launch_limits: {
        currency: 'SGD',
        authorized_max_cash_spend_minor: '5000',
      },
    },
  });
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
  assert.equal(selected.bindsCurrentParameterCard, false);
  assert.equal(selected.currency, 'SGD');
});

test('ops console Identity projection exposes progress without unrelated fields', () => {
  const selected = selectIdentityCollectionRun({
    run_id: 'identity-run-1',
    command: 'identity-command',
    status: 'running',
    started_at: '2026-12-25T00:00:00Z',
    completed_at: null,
    error_present: false,
    discovered_identity_count: 58,
    attempted_identity_count: 48,
    success_response_count: 920,
    failed_response_count: 0,
    latest_response_at: '2026-12-25T00:29:24Z',
    secret: 'SECRET_FIELD',
  });
  assert.deepEqual(selected, {
    runId: 'identity-run-1',
    command: 'identity-command',
    status: 'running',
    startedAt: '2026-12-25T00:00:00.000Z',
    completedAt: null,
    duration: '-',
    errorPresent: false,
    discoveredIdentityCount: 58,
    attemptedIdentityCount: 48,
    successResponseCount: 920,
    failedResponseCount: 0,
    latestResponseAt: '2026-12-25T00:29:24.000Z',
  });
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
});

test('ops console WMS projection is allowlisted and keeps latest sync modes separate', () => {
  const selected = selectWmsProjection({
    accounts: [{
      total_count: '2',
      enabled_count: '1',
      api_key: 'SECRET_API_KEY',
    }],
    datasets: [{
      dataset: 'wms.inventory_balance_current_v1',
      row_count: '4',
      payload: 'SECRET_PAYLOAD',
    }],
    latestSync: [{
      run_id: 'full-1',
      dataset: null,
      status: 'succeeded',
      sync_mode: 'full',
      complete_pagination: true,
      page_count: '10',
      request_count: '10',
      record_count: '50',
      raw_response: 'SECRET_RESPONSE',
    }, {
      run_id: 'detail-1',
      dataset: 'item',
      status: 'partial',
      sync_mode: 'detail_refresh',
      complete_pagination: false,
      page_count: '3',
      request_count: '4',
      record_count: '3',
      failed_count: '1',
      raw_response: 'SECRET_RESPONSE',
    }],
    detailProgress: [
      { status: 'succeeded', count: '7' },
      { status: 'running', count: '2' },
      { status: 'failed', count: '1' },
    ],
    mappingCounts: [{
      sku_proposed_count: '12',
      sku_approved_count: '3',
      warehouse_proposed_count: '2',
      warehouse_approved_count: '1',
      authority_proposed_count: '4',
      authority_approved_count: '1',
      order_link_proposed_count: '6',
      order_link_approved_count: '0',
      package_link_proposed_count: '8',
      package_link_approved_count: '0',
      evidence_text: 'SECRET_EVIDENCE',
    }],
    reconciliation: {
      reconciliation_run_id: 'reconcile-1',
      reconciliation_kind: 'inventory',
      status: 'succeeded',
      matched_count: '8',
      difference_count: '3',
      unmatched_count: '1',
      raw_result: 'SECRET_RESULT',
    },
    webhookDeliveries: [
      { status: 'failed', count: '1' },
      { status: 'processing', count: '2' },
    ],
    webhookActions: [
      { status: 'queued', count: '3' },
      { status: 'completed', count: '4' },
    ],
    latestMaintenance: {
      maintenance_run_id: 'maintenance-1',
      trigger_source: 'scheduled-15m',
      status: 'partial',
      started_at: '2026-12-28T04:50:00Z',
      completed_at: '2026-12-28T04:51:00Z',
      duration_ms: '60000',
      collection_summary: { ok: true, api_key: 'SECRET_API_KEY' },
      reconciliation_summary: { ok: true },
      health_summary: {
        findingCount: 1,
        detailBacklog: 2,
        rootMismatchDatasets: 0,
      },
      mapping_summary: {
        skuProposedCount: 12,
        orderProposedCount: 6,
        packageProposedCount: 8,
        backfilledCount: 120,
        coverage: {
          sku: {
            tiktok_total: 100,
            wms_total: 80,
            unique_candidates: 62,
            ambiguous_tiktok_records: 2,
            ambiguous_wms_records: 3,
            unmatched_tiktok_records: 36,
            unmatched_wms_records: 15,
            approved: 0,
            approved_target_missing: 0,
            secret_business_id: 'SECRET_BUSINESS_ID',
          },
          order: {
            tiktok_total: 200,
            wms_total: 180,
            unique_candidates: 70,
            ambiguous_tiktok_records: 1,
            ambiguous_wms_records: 2,
            unmatched_tiktok_records: 129,
            unmatched_wms_records: 108,
            approved: 0,
            approved_target_missing: 0,
          },
          package: {
            tiktok_total: 210,
            wms_total: 190,
            unique_candidates: 90,
            ambiguous_tiktok_records: 4,
            ambiguous_wms_records: 5,
            unmatched_tiktok_records: 116,
            unmatched_wms_records: 95,
            approved: 0,
            approved_target_missing: 0,
          },
          return: {
            tiktok_total: 12,
            wms_total: 11,
            direct_candidates: 0,
            approved: 0,
            approved_target_missing: 0,
          },
          inventoryAuthority: {
            inventory_warehouses: 9,
            covered_warehouses: 4,
            proposed: 3,
            approved: 0,
            rejected: 1,
            retired: 0,
          },
          receipt_address: 'SECRET_ADDRESS',
        },
        raw_payload: 'SECRET_PAYLOAD',
      },
      error_summary: null,
      raw_payload: 'SECRET_PAYLOAD',
    },
    openWorkOrders: [{
      work_order_id: 'order-1',
      severity: 'P1',
      category: 'run_failure',
      title: 'WMS maintenance failed',
      status: 'open',
      detected_at: '2026-12-28T04:51:00Z',
      last_seen_at: '2026-12-28T04:51:00Z',
      occurrence_count: '2',
      evidence: 'SECRET_EVIDENCE',
    }],
  });

  assert.equal(selected.accounts.enabled, 1);
  assert.equal(selected.datasets[0].rowCount, 4);
  assert.equal(selected.latestSnapshot.runId, 'full-1');
  assert.equal(selected.latestSnapshot.completePagination, true);
  assert.equal(selected.latestDetail.runId, 'detail-1');
  assert.equal(selected.latestDetail.failedCount, 1);
  assert.equal(selected.detailProgress.total, 10);
  assert.equal(selected.skuMappings.proposed, 12);
  assert.equal(selected.warehouseMappings.proposed, 2);
  assert.equal(selected.authority.proposed, 4);
  assert.equal(selected.orderLinks.proposed, 6);
  assert.equal(selected.packageLinks.proposed, 8);
  assert.equal(selected.connectionCoverage.sku.unique_candidates, 62);
  assert.equal(selected.connectionCoverage.order.unique_candidates, 70);
  assert.equal(selected.connectionCoverage.package.unique_candidates, 90);
  assert.equal(selected.connectionCoverage.inventoryAuthority.missing_warehouses, 5);
  assert.equal(selected.latestMaintenance.mapping.backfilledCount, 120);
  assert.equal(selected.reconciliation.differenceCount, 3);
  assert.equal(selected.webhookDeliveries.total, 3);
  assert.equal(selected.webhookActions.total, 7);
  assert.equal(selected.latestMaintenance.status, 'partial');
  assert.equal(selected.latestMaintenance.collectionOk, true);
  assert.equal(selected.latestMaintenance.detailBacklog, 2);
  assert.equal(selected.openWorkOrders[0].severity, 'P1');
  assert.equal(selected.openWorkOrders[0].occurrenceCount, 2);
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
});

test('ops console Ads workflow projection is allowlisted and normalizes PostgreSQL booleans', () => {
  const selected = selectAdsWorkflowProjection({
    plans: [{
      plan_id: 'plan-1',
      operation: 'gmv_max_create',
      state: 'approved',
      execution_state: 'unknown',
      external_campaign_id: 'campaign-1',
      cash_cap_minor: '5000',
      approval_id: 'approval-1',
      approved_cap_minor: '5000',
      approved_at: '2026-12-25T01:00:00Z',
      expires_at: '2026-12-26T01:00:00Z',
      has_execution_error: 'true',
      created_at: '2026-12-25T00:00:00Z',
      updated_at: '2026-12-25T02:00:00Z',
      parameters: 'SECRET_PLAN_PARAMETERS',
      last_error: 'SECRET_EXECUTION_ERROR',
    }],
    dailyReports: [{
      report_id: 'daily-1',
      report_sha256: 'a'.repeat(64),
      plan_id: 'plan-1',
      campaign_id: 'campaign-1',
      business_date: '2026-12-25T00:00:00Z',
      decision: 'stop_required',
      observed_cash_spend_minor: '5000',
      stop_plan_id: 'stop-plan-1',
      created_at: '2026-12-26T00:00:00Z',
      raw_response: 'SECRET_DAILY_RESPONSE',
    }],
    weeklyReports: [{
      weekly_report_id: 'weekly-1',
      weekly_report_sha256: 'b'.repeat(64),
      plan_id: 'plan-1',
      campaign_id: 'campaign-1',
      period_start: '2026-12-19T00:00:00Z',
      period_end: '2026-12-25T00:00:00Z',
      decision: 'reconcile_required',
      cash_status: 'reconcile_required',
      verified_cash_total_minor: null,
      days_present: '6',
      gaps: ['cash_day_missing:2026-12-25'],
      created_at: '2026-12-26T00:00:00Z',
      rationale: 'SECRET_WEEKLY_RATIONALE',
    }],
    controlRequests: [{
      control_request_id: 'control-1',
      control_request_sha256: 'c'.repeat(64),
      plan_id: 'plan-1',
      campaign_id: 'campaign-1',
      weekly_report_id: 'weekly-1',
      action: 'prepare_stop',
      materialized_stop_plan_id: 'stop-plan-1',
      approval_is_write_authorization: 'false',
      materialization_supported_after_approval: 'true',
      planned_official_tool: 'campaign_gmv_max_status_update',
      planned_operation_status: 'DISABLE',
      policy_blockers: ['live_execution_disabled'],
      requested_at: '2026-12-26T01:00:00Z',
      review_id: 'review-1',
      review_decision: 'approve',
      reviewed_at: '2026-12-26T02:00:00Z',
      created_at: '2026-12-26T01:00:00Z',
      parameters: 'SECRET_CONTROL_PARAMETERS',
      requested_by: 'SECRET_REQUESTER',
    }],
    controlReviews: [{
      review_id: 'review-1',
      review_sha256: 'd'.repeat(64),
      control_request_id: 'control-1',
      action: 'prepare_stop',
      decision: 'approve',
      approval_is_write_authorization: 'true',
      reviewed_at: '2026-12-26T02:00:00Z',
      created_at: '2026-12-26T02:00:00Z',
      note: 'SECRET_REVIEW_NOTE',
      reviewed_by: 'SECRET_REVIEWER',
    }],
  });

  assert.equal(selected.plans[0].cashCapMinor, 5000);
  assert.equal(selected.plans[0].hasExecutionError, true);
  assert.equal(selected.dailyReports[0].decision, 'stop_required');
  assert.equal(selected.dailyReports[0].observedCashSpendMinor, 5000);
  assert.equal(selected.weeklyReports[0].cashStatus, 'reconcile_required');
  assert.equal(selected.weeklyReports[0].verifiedCashTotalMinor, null);
  assert.equal(selected.weeklyReports[0].daysPresent, 6);
  assert.equal(
    selected.controlRequests[0].approvalIsWriteAuthorization,
    false,
  );
  assert.equal(
    selected.controlRequests[0].materializationSupportedAfterApproval,
    true,
  );
  assert.equal(selected.controlReviews[0].approvalIsWriteAuthorization, true);
  assert.deepEqual(Object.keys(selected.plans[0]).sort(), [
    'approvalId',
    'approvedAt',
    'approvedCapMinor',
    'campaignId',
    'cashCapMinor',
    'createdAt',
    'executionState',
    'expiresAt',
    'hasExecutionError',
    'operation',
    'planId',
    'state',
    'updatedAt',
  ]);
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);
});

test('ops console is read-only, escapes text and preserves currency conflict', () => {
  const html = renderOpsConsoleHtml({
    generatedAt: '2026-12-25T00:00:00Z',
    status: {
      streamCounts: { fresh: 0 },
      workOrderCounts: { open: 0, p0: 0, p1: 0, p2: 0, p3: 0 },
      lastMaintenanceRun: null,
    },
    streams: [{
      streamKey: '<script>alert(1)</script>',
      dataset: 'test',
      status: 'fresh',
      lastObservedAt: null,
      ageSeconds: 0,
      slaSeconds: 60,
      rowCount: 1,
      integrityOk: true,
      integrityFindingCount: 0,
      collectorScript: null,
    }],
    openWorkOrders: [],
    changes24h: [],
    recentRuns: [],
    incrementalStates: [],
    officialAdsAccount: {
      advertiserId: 'advertiser-1',
      currency: 'USD',
      timeZone: 'Asia/Ho_Chi_Minh',
      displayTimeZone: null,
      status: 'STATUS_ENABLE',
      fetchedAt: '2026-12-25T00:00:00Z',
    },
    approvals: [{
      label: '开投审批',
      recordPath: 'pilot/approval.json',
      fileSha256: 'b'.repeat(64),
      stage: 'launch',
      status: 'pending',
      approvedParameterCardSha256: null,
      bindsCurrentParameterCard: false,
      currency: 'SGD',
      authorizedMaxCashSpendMinor: '5000',
    }],
    parameterCard: {
      path: 'pilot/parameter-card.json',
      sha256: 'a'.repeat(64),
    },
    currencyConflicts: [{
      approval: '开投审批',
      recordPath: 'pilot/approval.json',
      approvalCurrency: 'SGD',
      officialCurrency: 'USD',
    }],
  });
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  assert.equal(html.includes('币种冲突，尚未解决'), true);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<button'), false);
  assert.equal(html.includes('不支持批准、修改预算、创建、启用、暂停或停投广告'), true);
  assert.equal(html.includes('http://127.0.0.1:3210/'), true);
  assert.equal(html.includes('受控操作台'), true);
});

function renderStatusModel({
  identityStatus = 'ok',
  identityRunStatus = 'succeeded',
  bindingBlocked = true,
  historicalOnlyCount = 2,
  workflow = undefined,
  contentAuthorization = undefined,
  financeCoverage = undefined,
  wms = undefined,
} = {}) {
  return renderOpsConsoleHtml({
    generatedAt: '2026-12-25T00:00:00Z',
    status: {
      streamCounts: { fresh: 1 },
      workOrderCounts: { open: 0, p0: 0, p1: 0, p2: 0, p3: 0 },
      lastMaintenanceRun: null,
    },
    streams: [{
      streamKey: 'shop.sg.skus',
      dataset: 'product_skus',
      status: 'fresh',
      lastObservedAt: '2026-12-25T00:00:00Z',
      ageSeconds: 0,
      slaSeconds: 60,
      rowCount: 10,
      integrityOk: true,
      integrityFindingCount: 0,
      collectorScript: null,
      integrityDetails: {
        identity: {
          official_order_identity_sku_count: 4,
          current_catalog_sku_count: 3,
          historical_order_only_sku_count: historicalOnlyCount,
          multiple_product_id_conflict_count: 0,
          missing_product_id_count: 0,
          missing_sku_id_count: 0,
          identity_conflict_count: 0,
        },
        findings: {
          sku_identity_missing_product_id: 0,
          sku_identity_missing_sku_id: 0,
          sku_identity_multiple_product_ids: 0,
        },
        hardConflictSamples: [],
      },
    }],
    openWorkOrders: [],
    changes24h: [],
    recentRuns: [],
    incrementalStates: [],
    officialAdsAccount: null,
    identityCollection: {
      runId: 'identity-run-1',
      status: identityRunStatus,
      startedAt: '2026-12-25T00:00:00Z',
      completedAt: identityRunStatus === 'running'
        ? null
        : '2026-12-25T00:01:00Z',
      duration: identityRunStatus === 'running' ? '-' : '60.0s',
      errorPresent: identityRunStatus === 'failed',
      discoveredIdentityCount: 58,
      attemptedIdentityCount: 48,
      successResponseCount: 920,
      failedResponseCount: 0,
      latestResponseAt: '2026-12-25T00:29:24Z',
    },
    shopAdsBinding: {
      available: true,
      reportPath: 'reports/SG-ads-shop-binding-v1.json',
      shop: { shop_id: 'shop-sg' },
      advertiser: { advertiser_id: 'advertiser-1' },
      official_lists: [
        {
          tool_name: 'store_list_get',
          fetched_at: '2026-12-25T00:00:00Z',
          store_ids: ['other-store'],
          shop_present: false,
        },
        {
          tool_name: 'gmv_max_store_list_get',
          fetched_at: '2026-12-25T00:00:00Z',
          store_ids: ['other-store'],
          shop_present: false,
        },
      ],
      binding_status: bindingBlocked ? 'blocked' : 'passed',
      s7_blocked: bindingBlocked,
      block_reasons: bindingBlocked
        ? ['sg_shop_not_in:store_list_get']
        : [],
    },
    approvals: [],
    parameterCard: {
      path: 'pilot/parameter-card.json',
      sha256: 'a'.repeat(64),
    },
    currencyConflicts: [],
    workflow,
    contentAuthorization,
    financeCoverage,
    wms,
  });
}

test('ops console renders ok as normal and failed as bad', () => {
  const html = renderStatusModel({
    identityRunStatus: 'failed',
  });
  assert.equal(html.includes('<span class="badge ok">ok</span>'), true);
  assert.equal(html.includes('<span class="badge bad">failed</span>'), true);
});

test('ops console explicitly blocks S7 when SG Shop is absent from official lists', () => {
  const html = renderStatusModel({ bindingBlocked: true });
  assert.equal(html.includes('SG Shop 与官方 Ads Store list 绑定未通过，S7 已阻断'), true);
  assert.equal(html.includes('sg_shop_not_in:store_list_get'), true);
});

test('ops console warns that a running Identity collection is not failed', () => {
  const html = renderStatusModel({
    identityRunStatus: 'running',
    bindingBlocked: false,
  });
  assert.equal(html.includes('Identity 视频采集正在运行'), true);
  assert.equal(html.includes('Identity 视频采集失败'), false);
  assert.equal(html.includes('<span class="badge warn">running</span>'), true);
  assert.equal(html.includes('<dt>已尝试身份</dt><dd>48 / 58</dd>'), true);
  assert.equal(html.includes('<dt>成功响应</dt><dd>920</dd>'), true);
  assert.equal(html.includes('<dt>失败响应</dt><dd>0</dd>'), true);
});

test('ops console shows failed Identity collection and expected historical-only policy', () => {
  const html = renderStatusModel({
    identityRunStatus: 'failed',
    historicalOnlyCount: 101,
  });
  assert.equal(html.includes('Identity 视频采集失败'), true);
  assert.equal(html.includes('仅官方订单历史可见、当前目录没有的 SKU 属于预期历史身份'), true);
  assert.equal(html.includes('101'), true);
});

test('ops console renders Ads workflow states and never treats approval as write authorization', () => {
  const workflow = selectAdsWorkflowProjection({
    plans: [{
      plan_id: 'plan-unknown',
      operation: 'gmv_max_create',
      state: 'approved',
      execution_state: 'unknown',
      campaign_id: 'campaign-1',
      cash_cap_minor: '5000',
      approval_id: 'approval-1',
      has_execution_error: 'true',
    }],
    dailyReports: [{
      report_id: 'daily-stop',
      campaign_id: 'campaign-1',
      business_date: '2026-12-25',
      decision: 'stop_required',
      observed_cash_spend_minor: '5000',
      stop_plan_id: 'stop-plan-1',
      report_sha256: 'a'.repeat(64),
    }],
    weeklyReports: [{
      weekly_report_id: 'weekly-partial',
      campaign_id: 'campaign-1',
      period_start: '2026-12-19',
      period_end: '2026-12-25',
      decision: 'reconcile_required',
      cash_status: 'reconcile_required',
      verified_cash_total_minor: null,
      days_present: '6',
      gaps: ['cash_day_missing:2026-12-25'],
    }],
    controlRequests: [{
      control_request_id: 'control-stop',
      campaign_id: 'campaign-1',
      action: 'prepare_stop',
      materialized_stop_plan_id: 'stop-plan-1',
      approval_is_write_authorization: 'false',
      planned_official_tool: 'campaign_gmv_max_status_update',
      planned_operation_status: 'DISABLE',
      policy_blockers: ['live_execution_disabled'],
      review_decision: 'approve',
    }, {
      control_request_id: 'control-boundary-error',
      campaign_id: 'campaign-1',
      action: 'budget_change',
      approval_is_write_authorization: 'true',
      planned_official_tool: 'campaign_update',
      policy_blockers: ['budget_change_not_supported'],
      review_decision: 'approve',
    }],
  });
  const html = renderStatusModel({ workflow, bindingBlocked: false });

  assert.equal(html.includes('plan-unknown'), true);
  assert.equal(html.includes('<span class="badge bad">unknown</span>'), true);
  assert.equal(html.includes('<span class="badge bad">stop_required</span>'), true);
  assert.equal(
    html.includes('<span class="badge warn">reconcile_required</span>'),
    true,
  );
  assert.equal(html.includes('campaign_gmv_max_status_update / DISABLE'), true);
  assert.equal(html.includes('审批写授权边界异常'), true);
  assert.equal(html.includes('不承认其为写授权'), true);
  assert.equal(html.includes('<span class="badge bad">边界异常</span>'), true);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<button'), false);
});

test('ops console puts full commerce modules before alerts and folds clean details', () => {
  const html = renderStatusModel({
    bindingBlocked: false,
    contentAuthorization: selectContentAuthorizationMetrics({
      latest_record_count: 9,
      authorized_count: 2,
      no_response_count: 1,
      unknown_auth_count: 6,
      item_id_count: 7,
      identity_id_count: 3,
      latest_observed_at: '2026-12-28T01:00:00Z',
    }),
    financeCoverage: selectFinanceCoverage({
      statement_count: 1,
      transaction_count: 2,
      unsettled_count: 3,
      payment_count: 4,
      latest_fetched_at: '2026-12-28T02:00:00Z',
    }),
  });
  const overviewStart = html.indexOf('<section class="panel" id="flow-overview">');
  const overviewEnd = html.indexOf('</section>', overviewStart);
  const overview = html.slice(overviewStart, overviewEnd);
  assert.ok(html.indexOf('电商全流程模块') < html.indexOf('现在需要处理'));
  assert.ok(html.indexOf('现在需要处理') < html.indexOf('模块明细'));
  assert.ok(overviewStart >= 0 && overviewEnd > overviewStart);
  for (const moduleName of COMMERCE_MODULE_NAMES) {
    assert.equal(overview.includes(moduleName), true);
  }
  assert.equal((overview.match(/<article class="module /g) ?? []).length, 8);
  assert.equal(overview.includes('商品与库存'), false);
  assert.equal(overview.includes('订单与售后'), false);
  assert.equal(overview.includes('履约与物流'), false);
  assert.equal(overview.includes('财务核对'), false);
  assert.equal(overview.includes('数据运维与审批'), false);
  assert.equal(overview.includes('9 条最新授权事实；AUTHORIZED 2'), true);
  assert.equal(overview.includes('未知授权 6'), true);
  assert.equal(overview.includes('10 个官方平台财务快照'), true);
  assert.equal(overview.includes('不代表广告资格'), true);
  assert.equal(
    html.includes('真实采购成本、人工、仓储、银行到账、现金净消耗与净利润保持 NULL'),
    true,
  );
  assert.equal(html.includes('平台结算不等于真实利润'), true);
  assert.equal(html.includes('内容授权投影'), true);
  assert.equal(html.includes('官方平台财务覆盖'), true);
  assert.equal(html.includes('未知授权不等于未授权'), true);
  assert.equal(html.includes('审批记录不等于写授权'), true);
  assert.equal(html.includes('<summary>广告投放控制工作流（只读）'), true);
  assert.equal(html.includes('<details class="detail" open>'), false);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<button'), false);
});

test('ops console renders WMS read-only projection and excludes sensitive fields', () => {
  const wms = selectWmsProjection({
    accounts: [{ total_count: '1', enabled_count: '1' }],
    datasets: [
      { dataset: 'wms.item_current_v1', row_count: '2' },
      { dataset: 'wms.inventory_balance_current_v1', row_count: '1' },
    ],
    latestSync: [{
      run_id: 'full-1',
      status: 'succeeded',
      sync_mode: 'full',
      complete_pagination: true,
    }, {
      run_id: 'detail-1',
      dataset: 'item',
      status: 'succeeded',
      sync_mode: 'detail_refresh',
      complete_pagination: true,
    }],
    detailProgress: [
      { status: 'succeeded', count: '8' },
      { status: 'running', count: '1' },
    ],
    mappingCounts: [{
      sku_proposed_count: '12',
      sku_approved_count: '3',
      warehouse_proposed_count: '2',
      warehouse_approved_count: '1',
      authority_proposed_count: '4',
      authority_approved_count: '1',
      order_link_proposed_count: '6',
      order_link_approved_count: '0',
      package_link_proposed_count: '8',
      package_link_approved_count: '0',
      evidence_text: 'SECRET_EVIDENCE',
    }],
    reconciliation: {
      reconciliation_run_id: 'reconcile-1',
      reconciliation_kind: 'inventory',
      status: 'succeeded',
      matched_count: '8',
      difference_count: '3',
      unmatched_count: '1',
      raw_result: 'SECRET_RESULT',
    },
    webhookDeliveries: [{ status: 'processed', count: '5' }],
    webhookActions: [{ status: 'completed', count: '4' }],
    latestMaintenance: {
      maintenance_run_id: 'maintenance-1',
      trigger_source: 'scheduled-15m',
      status: 'succeeded',
      started_at: '2026-12-28T04:50:00Z',
      completed_at: '2026-12-28T04:51:00Z',
      duration_ms: '60000',
      collection_summary: { ok: true },
      reconciliation_summary: { ok: true },
      health_summary: {
        findingCount: 0,
        detailBacklog: 0,
        rootMismatchDatasets: 0,
      },
      mapping_summary: {
        skuProposedCount: 12,
        orderProposedCount: 6,
        packageProposedCount: 8,
        backfilledCount: 120,
        coverage: {
          sku: {
            tiktok_total: 100,
            wms_total: 80,
            unique_candidates: 62,
            ambiguous_tiktok_records: 2,
            ambiguous_wms_records: 3,
            unmatched_tiktok_records: 36,
            unmatched_wms_records: 15,
            approved: 0,
            approved_target_missing: 0,
          },
          order: {
            tiktok_total: 200,
            wms_total: 180,
            unique_candidates: 70,
            ambiguous_tiktok_records: 1,
            ambiguous_wms_records: 2,
            unmatched_tiktok_records: 129,
            unmatched_wms_records: 108,
            approved: 0,
            approved_target_missing: 0,
          },
          package: {
            tiktok_total: 210,
            wms_total: 190,
            unique_candidates: 90,
            ambiguous_tiktok_records: 4,
            ambiguous_wms_records: 5,
            unmatched_tiktok_records: 116,
            unmatched_wms_records: 95,
            approved: 0,
            approved_target_missing: 0,
          },
          return: {
            tiktok_total: 12,
            wms_total: 11,
            direct_candidates: 0,
            approved: 0,
            approved_target_missing: 0,
          },
          inventoryAuthority: {
            inventory_warehouses: 9,
            covered_warehouses: 4,
            proposed: 3,
            approved: 0,
            rejected: 1,
            retired: 0,
          },
          recipient_phone: 'SECRET_PHONE',
        },
        raw_output: 'SECRET_OUTPUT',
      },
      error_summary: null,
    },
  });
  const html = renderStatusModel({ bindingBlocked: false, wms });

  assert.equal(html.includes('WMS 1/1 已接入；当前视图 3 行'), true);
  assert.match(html, /<details class="detail" ?>\s*<summary>WMS 仓库只读投影/);
  assert.equal(html.includes('TikTok 与 WMS 库存分账保存，不自动求和'), true);
  assert.equal(html.includes('wms.inventory_balance_current_v1'), true);
  assert.equal(html.includes('差异</dt><dd>3</dd>'), true);
  assert.equal(html.includes('未匹配</dt><dd>1</dd>'), true);
  assert.equal(html.includes('最近自动维护'), true);
  assert.equal(html.includes('只读对账成功'), true);
  assert.equal(html.includes('触发来源</dt><dd>scheduled-15m</dd>'), true);
  assert.equal(html.includes('无 WMS 未关闭工单'), true);
  assert.equal(html.includes('SKU 精确映射'), true);
  assert.equal(html.includes('订单外部记录'), true);
  assert.equal(html.includes('包裹外部记录'), true);
  assert.equal(html.includes('连接覆盖（最新维护）'), true);
  assert.equal(html.includes('库存权威覆盖'), true);
  assert.equal(html.includes('审核证据'), false);
  assert.equal(JSON.stringify(wms).includes('SECRET'), false);
  assert.equal(html.includes('SECRET_'), false);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<button'), false);
});

test('ops console opens WMS projection when detail refresh or webhook fails', () => {
  const wms = selectWmsProjection({
    accounts: [{ total_count: '1', enabled_count: '1' }],
    latestSync: [{
      run_id: 'full-1',
      status: 'succeeded',
      sync_mode: 'full',
      complete_pagination: true,
    }],
    detailProgress: [{ status: 'failed', count: '1' }],
    webhookDeliveries: [{ status: 'failed', count: '1' }],
  });
  const html = renderStatusModel({
    bindingBlocked: false,
    wms,
  });

  assert.match(html, /<details class="detail" open>\s*<summary>WMS 仓库只读投影/);
  assert.equal(html.includes('<span class="module-badge critical">需处理</span>'), true);
});

test('ops console uses live inventory authority coverage over stale maintenance summary', () => {
  const wms = selectWmsProjection({
    latestMaintenance: {
      maintenance_run_id: 'maintenance-before-approval',
      status: 'succeeded',
      mapping_summary: {
        coverage: {
          inventoryAuthority: {
            inventory_warehouses: 1,
            covered_warehouses: 0,
            proposed: 1,
            approved: 0,
          },
        },
      },
    },
    authorityCoverage: {
      inventory_warehouses: 1,
      covered_warehouses: 1,
      proposed: 0,
      approved: 1,
      rejected: 0,
      retired: 0,
    },
  });

  assert.deepEqual(wms.connectionCoverage.inventoryAuthority, {
    inventory_warehouses: 1,
    covered_warehouses: 1,
    proposed: 0,
    approved: 1,
    rejected: 0,
    retired: 0,
    missing_warehouses: 0,
  });
});

test('ops console surfaces WMS maintenance failure and isolated work order', () => {
  const wms = selectWmsProjection({
    accounts: [{ total_count: '1', enabled_count: '1' }],
    latestMaintenance: {
      maintenance_run_id: 'maintenance-failed',
      trigger_source: 'scheduled-15m',
      status: 'failed',
      started_at: '2026-12-28T04:50:00Z',
      completed_at: '2026-12-28T04:50:05Z',
      duration_ms: '5000',
      collection_summary: { ok: false },
      reconciliation_summary: { ok: false },
      health_summary: {},
      error_summary: 'WMS_AUTH_FAILED',
    },
    openWorkOrders: [{
      work_order_id: 'order-wms',
      severity: 'P1',
      category: 'run_failure',
      title: 'WMS 自动维护任务失败',
      status: 'open',
      last_seen_at: '2026-12-28T04:50:05Z',
      occurrence_count: 1,
    }],
  });
  const html = renderStatusModel({ bindingBlocked: false, wms });

  assert.equal(html.includes('WMS 最近维护失败'), true);
  assert.equal(html.includes('1 个 WMS 工单未关闭'), true);
  assert.equal(html.includes('WMS 自动维护任务失败'), true);
  assert.match(html, /<details class="detail" open>\s*<summary>WMS 仓库只读投影/);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<button'), false);
});

test('ops console keeps blocking exceptions open without adding write controls', () => {
  const html = renderStatusModel({ bindingBlocked: true });
  assert.equal(html.includes('<span class="module-badge critical">需处理</span>'), true);
  assert.equal(html.includes('<details class="detail" open>'), true);
  assert.equal(html.includes('SG Shop 与官方 Ads Store list 绑定未通过，S7 已阻断'), true);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<button'), false);
});
