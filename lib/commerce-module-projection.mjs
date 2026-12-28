export const COMMERCE_MODULE_NAMES = Object.freeze([
  '选品与商品管理',
  '内容与素材生产',
  '广告投放',
  '订单与履约',
  '库存与供应链',
  '客服与售后',
  '财务与对账',
  '数据决策与风控',
]);

function safeCount(value) {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function nullableIso(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function selectOfficialAuthorizationState(row) {
  if (row?.auth_info_present !== true) {
    return 'unknown';
  }
  const status = String(row?.ad_auth_status ?? '').trim().toUpperCase();
  if (status === 'AUTHORIZED') return 'authorized';
  if (status === 'NORESPONSE') return 'no_response';
  return status === '' ? 'unknown' : 'other_official_status';
}

export function selectContentAuthorizationMetrics(row) {
  const source = row ?? {};
  return {
    latestRecordCount: safeCount(source.latest_record_count),
    authorizedCount: safeCount(source.authorized_count),
    noResponseCount: safeCount(source.no_response_count),
    unknownAuthCount: safeCount(source.unknown_auth_count),
    itemIdCount: safeCount(source.item_id_count),
    identityIdCount: safeCount(source.identity_id_count),
    latestObservedAt: nullableIso(source.latest_observed_at),
  };
}

export function selectFinanceCoverage(row) {
  const source = row ?? {};
  const statementCount = safeCount(source.statement_count);
  const transactionCount = safeCount(source.transaction_count);
  const unsettledCount = safeCount(source.unsettled_count);
  const paymentCount = safeCount(source.payment_count);
  return {
    statementCount,
    transactionCount,
    unsettledCount,
    paymentCount,
    totalSnapshotCount:
      statementCount + transactionCount + unsettledCount + paymentCount,
    latestFetchedAt: nullableIso(source.latest_fetched_at),
  };
}
