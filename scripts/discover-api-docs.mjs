import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const outputPath = path.join(projectRoot, 'config', 'api-doc-search.json');
const endpoint =
  'https://api-partner-va.tiktokshop.com/api/v1/document/search?aid=359713&locale=en-US';
const queries = [
  'Get Shop Info',
  'Get Authorized Shops',
  'Get Product List',
  'Get Global Product List',
  'Get Order List',
  'Get Order Detail',
  'Get Return Records',
  'Search Returns',
  'Get Package Detail',
  'Get Finance',
  'Get Statements',
  'Get Payments',
  'Get Transactions',
  'Get Shop Analytics',
  'Get Best Selling',
  'Get Promotion',
  'Get Activity',
  'Get Account Health',
  'Get Category',
  'Get Inventory',
];

async function search(keyword) {
  let response;
  let payload;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        keyword,
        pagination: { page: 1, size: 50 },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) {
      payload = await response.json();
      break;
    }
    if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 5) {
      throw new Error(`${keyword}: HTTP ${response.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
  }
  if (!response?.ok || !payload) {
    throw new Error(`${keyword}: no API response`);
  }
  if (payload?.code !== 0) {
    throw new Error(`${keyword}: API ${payload?.code} ${payload?.message || ''}`);
  }
  return {
    keyword,
    total: payload.data?.total ?? 0,
    documents: (payload.data?.document_list ?? [])
      .filter((item) => item.document_id && item.title)
      .map((item) => ({
        documentId: item.document_id,
        title: String(item.title).replace(/<[^>]+>/g, ''),
        path: item.document_path || '',
        docType: item.doc_type ?? null,
      }))
      .slice(0, 25),
  };
}

const results = new Array(queries.length);
let nextIndex = 0;
async function worker() {
  while (nextIndex < queries.length) {
    const index = nextIndex;
    nextIndex += 1;
    results[index] = await search(queries[index]);
  }
}

await Promise.all(Array.from({ length: 2 }, () => worker()));
const output = {
  discoveredAtUtc: new Date().toISOString(),
  searches: results,
};
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
console.log(
  JSON.stringify({
    outputPath,
    queries: results.length,
    documentCounts: results.map((item) => ({
      keyword: item.keyword,
      returned: item.documents.length,
      total: item.total,
    })),
  }),
);
