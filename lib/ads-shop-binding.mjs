import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildHotEvidenceIndex,
  evidenceHotIndexMatches,
} from './evidence-catalog.mjs';
import { projectRoot } from './runtime.mjs';
import { SG_ADS_ADVERTISER_ID } from './tiktok-ads-target.mjs';

export const ADS_SHOP_BINDING_REPORT_PATH =
  'reports/SG-ads-shop-binding-v1.json';
export const ADS_SHOP_BINDING_EVIDENCE_DIR =
  'reports/evidence/sg-ads-shop-binding';

const EVIDENCE_INDEX_PATH = 'context/evidence-index.json';
const BINDING_EVIDENCE_ID_PREFIX = 'EV-SG-ADS-SHOP-BINDING-';

const REQUIRED_STORE_LISTS = [
  'store_list_get',
  'gmv_max_store_list_get',
];

function normalizeId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

function uniqueSortedIds(values = []) {
  return [
    ...new Set(
      values
        .map(normalizeId)
        .filter((value) => value !== null),
    ),
  ].sort();
}

export function evaluateShopAdsBinding({
  shopId,
  advertiserId,
  officialLists = [],
  generatedAt = new Date().toISOString(),
  expectedAdvertiserId = null,
}) {
  const normalizedShopId = normalizeId(shopId);
  const normalizedAdvertiserId = normalizeId(advertiserId);
  const normalizedExpectedAdvertiserId = normalizeId(expectedAdvertiserId);
  const byTool = new Map();
  for (const row of officialLists) {
    const toolName = normalizeId(row.tool_name);
    if (!toolName) continue;
    byTool.set(toolName, row);
  }

  const blockReasons = [];
  if (!normalizedShopId) blockReasons.push('sg_shop_id_missing');
  if (!normalizedAdvertiserId) blockReasons.push('ads_advertiser_id_missing');
  if (
    normalizedExpectedAdvertiserId &&
    normalizedAdvertiserId &&
    normalizedAdvertiserId !== normalizedExpectedAdvertiserId
  ) {
    blockReasons.push('ads_advertiser_id_mismatch');
  }

  const lists = REQUIRED_STORE_LISTS.map((toolName) => {
    const row = byTool.get(toolName);
    const storeIds = uniqueSortedIds(row?.store_ids ?? []);
    const targetShopAuthorizedAdvertiserIds = uniqueSortedIds(
      row?.target_shop_authorized_advertiser_ids ?? [],
    );
    const fetchedAt = row?.fetched_at
      ? new Date(row.fetched_at).toISOString()
      : null;
    const evidenceAvailable = fetchedAt !== null;
    const shopPresent =
      normalizedShopId !== null && storeIds.includes(normalizedShopId);
    if (!evidenceAvailable) {
      blockReasons.push(`official_store_list_unavailable:${toolName}`);
    } else if (!shopPresent) {
      blockReasons.push(`sg_shop_not_in:${toolName}`);
    }
    const targetAdvertiserAuthorized =
      normalizedExpectedAdvertiserId &&
      targetShopAuthorizedAdvertiserIds.length > 0
        ? targetShopAuthorizedAdvertiserIds.includes(
            normalizedExpectedAdvertiserId,
          )
        : null;
    if (targetAdvertiserAuthorized === false) {
      blockReasons.push(
        `target_advertiser_not_authorized_for:${toolName}`,
      );
    }
    return {
      tool_name: toolName,
      fetched_at: fetchedAt,
      run_id: normalizeId(row?.run_id),
      store_ids: storeIds,
      target_shop_authorized_advertiser_ids:
        targetShopAuthorizedAdvertiserIds,
      target_advertiser_authorized: targetAdvertiserAuthorized,
      evidence_available: evidenceAvailable,
      shop_present: shopPresent,
    };
  });

  const s7Blocked =
    blockReasons.length > 0 ||
    lists.some(
      (item) => !item.evidence_available || item.shop_present !== true,
    );
  return {
    report_version: 'sg-ads-shop-binding-v1',
    generated_at: new Date(generatedAt).toISOString(),
    shop: {
      shop_id: normalizedShopId,
    },
    advertiser: {
      advertiser_id: normalizedAdvertiserId,
      expected_advertiser_id: normalizedExpectedAdvertiserId,
    },
    official_lists: lists,
    binding_status: s7Blocked ? 'blocked' : 'passed',
    s7_blocked: s7Blocked,
    block_reasons: s7Blocked ? [...new Set(blockReasons)] : [],
    policy:
      'Read-only official evidence. Missing membership blocks S7; no Ads-Shop binding or ad write is performed.',
  };
}

export async function queryShopAdsBindingEvidence(pool) {
  const expectedAdvertiserId = SG_ADS_ADVERTISER_ID;
  const shopResult = await pool.query(
    `SELECT shop_id
       FROM meta.authorized_shop
      WHERE selected
        AND region = 'SG'`,
  );
  if (shopResult.rows.length !== 1) {
    throw new Error(
      `expected one selected SG shop, found ${shopResult.rows.length}`,
    );
  }
  const advertiserResult = await pool.query(
    `SELECT NULLIF(BTRIM(v.payload->>'advertiser_id'), '') AS advertiser_id
       FROM ads.official_record_version AS v
       JOIN meta.ingestion_run AS r
         ON r.run_id = v.run_id
        AND r.status = 'succeeded'
        AND r.metadata->>'advertiser_id' = $1
      WHERE v.tool_name = 'advertiser_info_get'
        AND v.payload->>'advertiser_id' = $1
      ORDER BY v.fetched_at DESC
      LIMIT 1`,
    [expectedAdvertiserId],
  );
  const listsResult = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (v.tool_name)
              v.tool_name, v.fetched_at, v.run_id
         FROM ads.official_record_version AS v
         JOIN meta.ingestion_run AS r
           ON r.run_id = v.run_id
          AND r.status = 'succeeded'
          AND r.metadata->>'advertiser_id' = $2
        WHERE v.tool_name = ANY($1::text[])
          AND (
            v.payload->>'advertiser_id' IS NULL
            OR v.payload->>'advertiser_id' = $2
          )
        ORDER BY v.tool_name, v.fetched_at DESC, v.run_id DESC
     )
     SELECT v.tool_name,
            l.fetched_at,
            l.run_id::text AS run_id,
            array_agg(
              DISTINCT NULLIF(BTRIM(v.payload->>'store_id'), '')
            ) FILTER (
              WHERE NULLIF(BTRIM(v.payload->>'store_id'), '') IS NOT NULL
            ) AS store_ids,
            array_agg(
              DISTINCT NULLIF(
                BTRIM(
                  CASE
                    WHEN v.payload->>'store_id' = $3
                      THEN v.payload->'exclusive_authorized_advertiser_info'
                        ->>'advertiser_id'
                  END
                ),
                ''
              )
            ) FILTER (
              WHERE NULLIF(
                BTRIM(
                  CASE
                    WHEN v.payload->>'store_id' = $3
                      THEN v.payload->'exclusive_authorized_advertiser_info'
                        ->>'advertiser_id'
                  END
                ),
                ''
              ) IS NOT NULL
            ) AS target_shop_authorized_advertiser_ids
       FROM latest AS l
       JOIN ads.official_record_version AS v
         ON v.tool_name = l.tool_name
        AND v.fetched_at = l.fetched_at
        AND v.run_id = l.run_id
      GROUP BY v.tool_name, l.fetched_at, l.run_id
      ORDER BY v.tool_name`,
    [REQUIRED_STORE_LISTS, expectedAdvertiserId, shopResult.rows[0].shop_id],
  );
  return {
    shopId: shopResult.rows[0].shop_id,
    advertiserId: advertiserResult.rows[0]?.advertiser_id ?? null,
    expectedAdvertiserId,
    officialLists: listsResult.rows,
  };
}

export async function buildShopAdsBinding(pool, generatedAt) {
  const evidence = await queryShopAdsBindingEvidence(pool);
  return evaluateShopAdsBinding({
    ...evidence,
    generatedAt,
  });
}

export async function writeShopAdsBindingReport({
  pool,
  outputPath = path.join(projectRoot, ADS_SHOP_BINDING_REPORT_PATH),
  generatedAt = new Date().toISOString(),
} = {}) {
  if (!pool) throw new Error('PostgreSQL pool is required');
  const report = await buildShopAdsBinding(pool, generatedAt);
  const target = path.resolve(outputPath);
  const relativePath = path.relative(projectRoot, target);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error('binding report output must stay inside project root');
  }
  try {
    const existing = JSON.parse(await fs.readFile(target, 'utf8'));
    const comparableReport = structuredClone(report);
    const comparableExisting = structuredClone(existing);
    delete comparableReport.generated_at;
    delete comparableExisting.generated_at;
    if (JSON.stringify(comparableReport) === JSON.stringify(comparableExisting)) {
      return {
        output_path: ADS_SHOP_BINDING_REPORT_PATH,
        binding_status: existing.binding_status,
        s7_blocked: existing.s7_blocked,
        block_reasons: existing.block_reasons,
      };
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary =
    `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(
    temporary,
    `${JSON.stringify(report, null, 2)}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    },
  );
  await fs.rename(temporary, target);
  return {
    output_path: ADS_SHOP_BINDING_REPORT_PATH,
    binding_status: report.binding_status,
    s7_blocked: report.s7_blocked,
    block_reasons: report.block_reasons,
  };
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function assertBindingReportShape(report) {
  const toolNames = new Set(
    (report.official_lists ?? []).map((item) => item.tool_name),
  );
  const assertions = [
    [
      report.report_version === 'sg-ads-shop-binding-v1',
      'binding report version mismatch',
    ],
    [
      Boolean(report.shop?.shop_id && report.advertiser?.advertiser_id),
      'binding report is missing shop or advertiser id',
    ],
    [
      REQUIRED_STORE_LISTS.every((toolName) => toolNames.has(toolName)),
      'binding report is missing a required official store list',
    ],
    [
      typeof report.s7_blocked === 'boolean' &&
        ((report.s7_blocked === true &&
          Array.isArray(report.block_reasons) &&
          report.block_reasons.length > 0) ||
          (report.s7_blocked === false &&
            Array.isArray(report.block_reasons) &&
            report.block_reasons.length === 0)),
      'binding report block decision is inconsistent',
    ],
  ];
  for (const [passed, message] of assertions) {
    if (!passed) throw new Error(message);
  }
  return assertions.length;
}

function nextBindingEvidenceId(evidence) {
  const highest = evidence.reduce((max, item) => {
    if (!String(item?.id ?? '').startsWith(BINDING_EVIDENCE_ID_PREFIX)) {
      return max;
    }
    const value = Number(
      String(item.id).slice(BINDING_EVIDENCE_ID_PREFIX.length),
    );
    return Number.isInteger(value) ? Math.max(max, value) : max;
  }, 0);
  return `${BINDING_EVIDENCE_ID_PREFIX}${String(highest + 1).padStart(3, '0')}`;
}

async function writeImmutableSnapshot(target, bytes, expectedSha256) {
  try {
    await fs.writeFile(target, bytes, {
      encoding: null,
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const existing = await fs.readFile(target);
    if (sha256(existing) !== expectedSha256) {
      throw new Error(
        `immutable binding evidence hash mismatch: ${target}`,
      );
    }
  }
}

async function writeEvidenceHotLayer(indexPath, index) {
  const hotPath = path.join(path.dirname(indexPath), 'evidence-hot.json');
  let existing = null;
  try {
    existing = JSON.parse(await fs.readFile(hotPath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  if (existing && evidenceHotIndexMatches(index, existing)) {
    return;
  }
  const hotIndex = buildHotEvidenceIndex(index);
  const temporaryPath =
    `${hotPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(
    temporaryPath,
    `${JSON.stringify(hotIndex, null, 2)}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    },
  );
  await fs.rename(temporaryPath, hotPath);
}

export async function registerShopAdsBindingEvidence({
  reportPath = path.join(projectRoot, ADS_SHOP_BINDING_REPORT_PATH),
  evidenceIndexPath = path.join(projectRoot, EVIDENCE_INDEX_PATH),
} = {}) {
  const bytes = await fs.readFile(path.resolve(reportPath));
  const report = JSON.parse(new TextDecoder().decode(bytes));
  const assertionCount = assertBindingReportShape(report);
  const reportSha256 = sha256(bytes);
  const snapshotRelativePath = `${ADS_SHOP_BINDING_EVIDENCE_DIR}/${reportSha256}.json`;
  const snapshotPath = path.join(projectRoot, snapshotRelativePath);
  await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
  await writeImmutableSnapshot(snapshotPath, bytes, reportSha256);

  const indexPath = path.resolve(evidenceIndexPath);
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
  if (!Array.isArray(index.evidence)) {
    throw new Error('context/evidence-index.json evidence must be an array');
  }
  const existingActive = index.evidence.find(
    (item) =>
      item?.status === 'active' &&
      item.sha256 === reportSha256 &&
      item.path === snapshotRelativePath,
  );
  if (existingActive) {
    await writeEvidenceHotLayer(indexPath, index);
    return {
      changed: false,
      evidence_id: existingActive.id,
      evidence_path: snapshotRelativePath,
      sha256: reportSha256,
    };
  }

  const evidenceId = nextBindingEvidenceId(index.evidence);
  const now = new Date().toISOString();
  const bindingByTool = new Map(
    (report.official_lists ?? []).map((item) => [item.tool_name, item]),
  );
  const evidence = index.evidence.map((item) => {
    if (
      item?.status === 'active' &&
      String(item.id ?? '').startsWith(BINDING_EVIDENCE_ID_PREFIX)
    ) {
      return {
        ...item,
        status: 'superseded',
        superseded_by: evidenceId,
      };
    }
    return item;
  });
  evidence.push({
    id: evidenceId,
    kind: 'report',
    status: 'active',
    path: snapshotRelativePath,
    sha256: reportSha256,
    size_bytes: bytes.length,
    report_version: report.report_version,
    generated_at: report.generated_at,
    data_as_of: {
      shop_id: report.shop.shop_id,
      advertiser_id: report.advertiser.advertiser_id,
      store_list_fetched_at:
        bindingByTool.get('store_list_get')?.fetched_at ?? null,
      gmv_max_store_list_fetched_at:
        bindingByTool.get('gmv_max_store_list_get')?.fetched_at ?? null,
    },
    validation: {
      status: 'passed',
      assertion_count: assertionCount,
      command: 'npm run ads:shop-binding',
      verified_at: now,
    },
    summary:
      'SG Shop 与官方 Ads Store list 绑定不可变快照；绑定检查只读，不授权广告写入',
  });
  const updatedIndex = {
    ...index,
    updated_at: now,
    evidence,
  };
  const temporaryIndexPath =
    `${indexPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(
    temporaryIndexPath,
    `${JSON.stringify(updatedIndex, null, 2)}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    },
  );
  await fs.rename(temporaryIndexPath, indexPath);
  await writeEvidenceHotLayer(indexPath, updatedIndex);
  return {
    changed: true,
    evidence_id: evidenceId,
    evidence_path: snapshotRelativePath,
    sha256: reportSha256,
  };
}
