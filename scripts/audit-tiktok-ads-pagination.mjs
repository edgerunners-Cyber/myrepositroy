import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';

function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

function withoutPagination(args) {
  const copy = { ...(args ?? {}) };
  delete copy.page;
  delete copy.page_size;
  delete copy.page_token;
  delete copy.cursor;
  return canonical(copy);
}

try {
  const responses = await withTransaction(async (client) =>
    client.query(
      `SELECT r.run_id::text,
              r.endpoint,
              r.query_params,
              r.object_sha256,
              s.object_rel_path
       FROM meta.api_response r
       JOIN meta.source_object s ON s.sha256 = r.object_sha256
       JOIN meta.ingestion_run i ON i.run_id = r.run_id
       WHERE r.source_name LIKE 'tiktok_ads_official_mcp:%'
         AND r.api_code = 0
         AND i.command IN (
           'node scripts/collect-tiktok-ads-official.mjs',
           'node scripts/collect-tiktok-ads-official-supplement.mjs',
           'node scripts/collect-tiktok-ads-official-gaps.mjs'
         )
       ORDER BY r.run_id, r.endpoint, r.fetched_at`,
    ),
  );

  const groups = new Map();
  for (const response of responses.rows) {
    const absolutePath = path.resolve(platformRoot, response.object_rel_path);
    if (!absolutePath.startsWith(`${platformRoot}${path.sep}`)) {
      throw new Error(`Object path escapes platform root: ${response.object_rel_path}`);
    }
    const parsed = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
    const pageInfo = parsed?.data?.page_info;
    if (
      !pageInfo ||
      typeof pageInfo !== 'object' ||
      Array.isArray(pageInfo) ||
      pageInfo.total_page === undefined
    ) {
      continue;
    }
    const args = withoutPagination(response.query_params);
    const signature = JSON.stringify(args);
    const key = `${response.endpoint}|${signature}`;
    if (!groups.has(key)) {
      groups.set(key, {
        runIds: new Set(),
        endpoint: response.endpoint,
        args,
        pagesSeen: new Set(),
        totalPages: new Set(),
        pageSizes: new Set(),
        totalNumbers: new Set(),
        responseCount: 0,
      });
    }
    const group = groups.get(key);
    group.runIds.add(response.run_id);
    group.responseCount += 1;
    if (Number.isFinite(Number(pageInfo.page))) {
      group.pagesSeen.add(Number(pageInfo.page));
    }
    if (Number.isFinite(Number(pageInfo.total_page))) {
      group.totalPages.add(Number(pageInfo.total_page));
    }
    if (Number.isFinite(Number(pageInfo.page_size))) {
      group.pageSizes.add(Number(pageInfo.page_size));
    }
    if (Number.isFinite(Number(pageInfo.total_number))) {
      group.totalNumbers.add(Number(pageInfo.total_number));
    }
  }

  const rows = [...groups.values()].map((group) => {
    const maxTotalPage = Math.max(0, ...group.totalPages);
    const missingPages = [];
    for (let page = 1; page <= maxTotalPage; page += 1) {
      if (!group.pagesSeen.has(page)) {
        missingPages.push(page);
      }
    }
    return {
      runIds: [...group.runIds],
      endpoint: group.endpoint,
      args: group.args,
      responseCount: group.responseCount,
      pagesSeen: [...group.pagesSeen].sort((left, right) => left - right),
      pageSizes: [...group.pageSizes].sort((left, right) => left - right),
      totalPages: [...group.totalPages].sort((left, right) => left - right),
      totalNumbers: [...group.totalNumbers].sort((left, right) => left - right),
      missingPages,
      complete: missingPages.length === 0,
    };
  });
  const incomplete = rows.filter((row) => !row.complete);
  process.stdout.write(
    `${JSON.stringify({
      ok: incomplete.length === 0,
      pageInfoGroups: rows.length,
      incompleteGroups: incomplete.length,
      incomplete,
    })}\n`,
  );
  if (incomplete.length > 0) {
    process.exitCode = 1;
  }
} finally {
  await closePool();
}
