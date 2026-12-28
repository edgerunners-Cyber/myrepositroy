import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const outputDir = path.join(projectRoot, 'references', 'api-docs-v2');
const baseUrl =
  'https://api-partner-va.tiktokshop.com/api/v1/document/detail';

const targets = [
  ['shop.authorized-202309', '6507ead7b99d5302be949ba9'],
  ['guide.sign-request', '678e3a3d4ddec3030b238faf'],
  ['guide.common-parameters', '678e3a4278f4c20311b8b57e'],
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchDocument(id, attempt) {
  const url = new URL(baseUrl);
  url.searchParams.set('document_id', id);
  url.searchParams.set('aid', '359713');
  url.searchParams.set('locale', 'en-US');
  url.searchParams.set('workspace_id', '3');

  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    if (attempt >= 5) {
      throw new Error(`${id}: transport ${error?.name || 'failed'}`);
    }
    await sleep(1_500 * attempt);
    return fetchDocument(id, attempt + 1);
  }

  if (!response.ok) {
    if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 5) {
      await sleep(1_500 * attempt);
      return fetchDocument(id, attempt + 1);
    }
    throw new Error(`${id}: HTTP ${response.status}`);
  }

  const payload = await response.json();
  if (payload?.code !== 0 || !payload?.data) {
    throw new Error(
      `${id}: API ${payload?.code ?? 'unknown'} ${payload?.message || ''}`.trim(),
    );
  }
  return payload.data;
}

fs.mkdirSync(outputDir, { recursive: true });
const results = [];

for (const [name, id] of targets) {
  const document = await fetchDocument(id, 1);
  const content = String(document.content ?? '');
  const firstLine = content.split(/\r?\n/, 1)[0] || '';
  const record = {
    name,
    id,
    title: document.title ?? '',
    updateTime: document.update_time ?? null,
    firstLine,
    contentLength: content.length,
    content,
  };
  fs.writeFileSync(
    path.join(outputDir, `${name}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
    'utf8',
  );
  results.push({
    name,
    id,
    title: record.title,
    firstLine,
    contentLength: content.length,
  });
  console.log(JSON.stringify(results.at(-1)));
  await sleep(350);
}

fs.writeFileSync(
  path.join(outputDir, 'index.json'),
  `${JSON.stringify({ fetchedAtUtc: new Date().toISOString(), documents: results }, null, 2)}\n`,
  'utf8',
);
