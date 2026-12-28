import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const catalogPath = path.join(
  projectRoot,
  'references',
  'api-docs-v2',
  'catalog.json',
);
const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
let registered = 0;

await withTransaction(async (client) => {
  for (const item of catalog.catalog) {
    const seconds = Number(item.updateTime);
    const updatedAt = Number.isFinite(seconds) && seconds > 0
      ? new Date(seconds * 1000)
      : null;
    const result = await client.query(
      `INSERT INTO meta.api_document
         (document_id, title, api_path, http_method, document_path,
          source_updated_at, content_length, read_only_candidate, catalog_synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (document_id) DO UPDATE SET
         title = EXCLUDED.title,
         api_path = EXCLUDED.api_path,
         http_method = EXCLUDED.http_method,
         document_path = EXCLUDED.document_path,
         source_updated_at = EXCLUDED.source_updated_at,
         content_length = EXCLUDED.content_length,
         read_only_candidate = EXCLUDED.read_only_candidate,
         catalog_synced_at = now()`,
      [
        item.documentId,
        item.title,
        item.path,
        item.method,
        item.documentPath,
        updatedAt,
        item.contentLength,
        item.readOnlyCandidate,
      ],
    );
    registered += result.rowCount;
  }
});

console.log(
  JSON.stringify({
    documents: catalog.catalog.length,
    registered,
  }),
);
await closePool();
