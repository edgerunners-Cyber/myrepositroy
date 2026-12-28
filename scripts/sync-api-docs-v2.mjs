import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const treePath = path.join(projectRoot, 'references', 'api-doc-tree-v2.json');
const outputDir = path.join(projectRoot, 'references', 'api-docs-v2', 'by-id');
const indexPath = path.join(projectRoot, 'references', 'api-docs-v2', 'catalog.json');
const detailBase =
  'https://api-partner-va.tiktokshop.com/api/v1/document/detail';
const tree = JSON.parse(fs.readFileSync(treePath, 'utf8'));
const targets = tree.nodes.filter(
  (node) => node.is_api_doc && !node.is_dir && node.document_id,
);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchDocument(node) {
  const target = path.join(outputDir, `${node.document_id}.json`);
  if (fs.existsSync(target)) {
    const cached = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (cached?.content) {
      return cached;
    }
  }

  const url = new URL(detailBase);
  url.searchParams.set('document_id', node.document_id);
  url.searchParams.set('workspace_id', '3');
  url.searchParams.set('aid', '359713');
  url.searchParams.set('locale', 'en-US');

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (attempt === 5) {
        throw new Error(`${node.document_id}: transport ${error?.name || 'failed'}`);
      }
      await wait(1000 * attempt);
      continue;
    }

    if (!response.ok) {
      if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 5) {
        await wait(1200 * attempt);
        continue;
      }
      throw new Error(`${node.document_id}: HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (payload?.code !== 0 || !payload?.data) {
      throw new Error(
        `${node.document_id}: API ${payload?.code ?? 'unknown'} ${payload?.message || ''}`.trim(),
      );
    }

    const document = payload.data;
    const content = String(document.content ?? '');
    const record = {
      documentId: node.document_id,
      title: document.title ?? node.name,
      updateTime: document.update_time ?? node.update_time ?? null,
      documentPath: node.document_path ?? '',
      contentLength: content.length,
      content,
    };
    fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    return record;
  }
  throw new Error(`${node.document_id}: retry limit reached`);
}

fs.mkdirSync(outputDir, { recursive: true });
const catalog = [];
let cursor = 0;
let completed = 0;

async function worker() {
  while (cursor < targets.length) {
    const index = cursor;
    cursor += 1;
    const node = targets[index];
    const document = await fetchDocument(node);
    const headerPath = document.content.match(/^# Path:\s*(.+)$/m)?.[1]?.trim() ?? null;
    const headerMethod =
      document.content.match(/^# Method:\s*\[?([A-Z]+)\]?\s*$/m)?.[1] ?? null;
    catalog[index] = {
      documentId: node.document_id,
      title: node.name,
      path: headerPath,
      method: headerMethod,
      documentPath: node.document_path ?? '',
      updateTime: node.update_time ?? null,
      contentLength: document.contentLength,
      readOnlyCandidate:
        headerMethod === 'GET' ||
        /^Get |^List |^Search |^Query |^Retrieve /i.test(node.name),
    };
    completed += 1;
    if (completed % 25 === 0 || completed === targets.length) {
      console.log(JSON.stringify({ completed, total: targets.length }));
    }
    await wait(120);
  }
}

await Promise.all(Array.from({ length: 4 }, () => worker()));
const result = {
  fetchedAtUtc: new Date().toISOString(),
  sourceTree: tree.source,
  documentCount: catalog.length,
  catalog,
};
fs.writeFileSync(indexPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(
  JSON.stringify({
    outputPath: indexPath,
    documents: catalog.length,
    withMethod: catalog.filter((item) => item.method).length,
    readOnlyCandidates: catalog.filter((item) => item.readOnlyCandidate).length,
  }),
);
