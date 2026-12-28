import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = path.join(projectRoot, 'references', 'api-doc-tree-v2.json');
const endpoint =
  'https://api-partner-va.tiktokshop.com/api/v1/document/tree?workspace_id=3&aid=359713&locale=en-US';

let response;
let payload;
for (let attempt = 1; attempt <= 5; attempt += 1) {
  response = await fetch(endpoint, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(60_000),
  });
  if (response.ok) {
    payload = await response.json();
    break;
  }
  if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 5) {
    throw new Error(`document tree: HTTP ${response.status}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
}

if (payload?.code !== 0 || !payload?.data) {
  throw new Error(
    `document tree: API ${payload?.code ?? 'unknown'} ${payload?.message || ''}`.trim(),
  );
}

const nodes = payload.data.document_tree ?? [];
const result = {
  fetchedAtUtc: new Date().toISOString(),
  source: endpoint,
  nodeCount: nodes.length,
  apiDocumentCount: nodes.filter((node) => node.is_api_doc).length,
  nodes,
};
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(
  JSON.stringify({
    outputPath,
    nodeCount: result.nodeCount,
    apiDocumentCount: result.apiDocumentCount,
  }),
);
