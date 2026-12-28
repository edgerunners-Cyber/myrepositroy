import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';

function shape(value, depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      first: value.length > 0 ? shape(value[0], depth + 1) : null,
    };
  }
  if (typeof value === 'object') {
    if (depth >= 5) return 'object';
    const entries = Object.entries(value);
    const visible = entries.slice(0, 40);
    return {
      type: 'object',
      fieldCount: entries.length,
      fields: Object.fromEntries(
        visible.map(([key, child]) => [key, shape(child, depth + 1)]),
      ),
      omittedFields: Math.max(0, entries.length - visible.length),
    };
  }
  return typeof value;
}

const argumentsList = process.argv.slice(2);
const countsOnly = argumentsList.includes('--counts-only');
const apiTools = argumentsList.includes('--api-tools');
const toolDefinitions = argumentsList.includes('--tool-definitions');
const fieldInventory = argumentsList.includes('--field-inventory');
const requested = new Set(
  argumentsList.filter((value) => !value.startsWith('--')),
);

try {
  if (fieldInventory) {
    const fields = await withTransaction(async (client) =>
      client.query(
        `SELECT record_type, key, count(*)::int AS records
         FROM ads.official_record_version
         CROSS JOIN LATERAL jsonb_object_keys(payload) AS key
         WHERE ($1::text[] = '{}'::text[] OR record_type = ANY($1::text[]))
         GROUP BY record_type, key
         ORDER BY record_type, key`,
        [Array.from(requested)],
      ),
    );
    for (const field of fields.rows) {
      process.stdout.write(
        `FIELD ${JSON.stringify({
          recordType: field.record_type,
          field: field.key,
          records: field.records,
        })}\n`,
      );
    }
    const nestedFields = await withTransaction(async (client) =>
      client.query(
        `SELECT record_type, section_name, field_key, count(*)::int AS records
         FROM ads.official_record_version
         CROSS JOIN LATERAL jsonb_each(
           CASE
             WHEN jsonb_typeof(payload) = 'object' THEN payload
             ELSE '{}'::jsonb
           END
         ) AS section(section_name, section_value)
         CROSS JOIN LATERAL jsonb_object_keys(section_value) AS field_key
         WHERE jsonb_typeof(section_value) = 'object'
           AND ($1::text[] = '{}'::text[] OR record_type = ANY($1::text[]))
         GROUP BY record_type, section_name, field_key
         ORDER BY record_type, section_name, field_key`,
        [Array.from(requested)],
      ),
    );
    for (const field of nestedFields.rows) {
      process.stdout.write(
        `NESTED_FIELD ${JSON.stringify({
          recordType: field.record_type,
          section: field.section_name,
          field: field.field_key,
          records: field.records,
        })}\n`,
      );
    }
  }

  if (toolDefinitions) {
    const definitions = await withTransaction(async (client) =>
      client.query(
        `SELECT DISTINCT ON (a.query_params->>'name')
                a.query_params->>'name' AS name, a.query_params->>'tool_name' AS tool_name,
                a.query_params, a.object_sha256, s.object_rel_path, a.fetched_at
         FROM meta.api_response AS a
         JOIN meta.source_object AS s ON s.sha256 = a.object_sha256
         WHERE a.source_name = 'tiktok_ads_official_mcp:tool_get'
           AND a.http_status = 200
         ORDER BY a.query_params->>'name', a.fetched_at DESC`,
      ),
    );
    for (const definition of definitions.rows) {
      const selectedName = definition.name || definition.tool_name;
      const absolutePath = path.resolve(platformRoot, definition.object_rel_path);
      if (!absolutePath.startsWith(`${platformRoot}${path.sep}`)) {
        throw new Error(`Source object escaped platform root: ${definition.object_sha256}`);
      }
      const parsed = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
      const officialList = Array.isArray(parsed) ? parsed : [];
      for (const official of officialList) {
        if (
          requested.size > 0 &&
          !requested.has(official?.name) &&
          !requested.has('all')
        ) {
          continue;
        }
        process.stdout.write(
          `${JSON.stringify({
            name: official?.name ?? selectedName,
            officialDescription:
              typeof official?.description === 'string'
                ? official.description
                : null,
            officialInputFields:
              official?.inputSchema?.properties &&
              typeof official.inputSchema.properties === 'object'
                ? Object.keys(official.inputSchema.properties)
                : null,
          })}\n`,
        );
      }
    }
  }

  if (apiTools) {
    const apiToolRows = await withTransaction(async (client) =>
      client.query(
        `SELECT split_part(endpoint, '/', -1) AS tool_name,
                source_name, http_status, api_code, count(*)::int AS responses
         FROM meta.api_response
         WHERE source_name LIKE 'tiktok_ads_official_mcp:%'
         GROUP BY split_part(endpoint, '/', -1), source_name,
                  http_status, api_code
         ORDER BY tool_name, source_name, http_status, api_code`,
      ),
    );
    for (const row of apiToolRows.rows) {
      process.stdout.write(`${JSON.stringify(row)}\n`);
    }
  }

  const counts = await withTransaction(async (client) =>
    client.query(
      `SELECT tool_name, record_type, count(*)::int AS rows,
              count(DISTINCT record_key)::int AS record_keys
       FROM ads.official_record_version
       GROUP BY tool_name, record_type
       ORDER BY tool_name, record_type`,
    ),
  );
  process.stdout.write('COUNTS\n');
  for (const row of counts.rows) {
    process.stdout.write(`${JSON.stringify(row)}\n`);
  }
  if (countsOnly) {
    process.exitCode = 0;
  } else {
    const recordTypes = counts.rows
      .map((row) => row.record_type)
      .filter((value, index, values) => values.indexOf(value) === index)
      .filter((value) => requested.size === 0 || requested.has(value));

    for (const recordType of recordTypes) {
      const samples = await withTransaction(async (client) =>
        client.query(
          `SELECT v.tool_name, v.record_key, v.fetched_at, v.payload,
                  v.run_id::text, v.source_object_sha256,
                  a.query_params
           FROM ads.official_record_version AS v
           JOIN LATERAL (
             SELECT query_params
             FROM meta.api_response
             WHERE object_sha256 = v.source_object_sha256
               AND run_id = v.run_id
             ORDER BY fetched_at
             LIMIT 1
           ) AS a ON true
           WHERE record_type = $1
           ORDER BY v.fetched_at DESC, v.record_hash
           LIMIT 2`,
          [recordType],
        ),
      );
      for (const sample of samples.rows) {
        process.stdout.write(
          `SHAPE ${JSON.stringify({
            recordType,
            toolName: sample.tool_name,
            recordKey: sample.record_key,
            fetchedAt: sample.fetched_at,
            requestShape: shape(sample.query_params),
            shape: shape(sample.payload),
          })}\n`,
        );
      }
    }
  }
} finally {
  await closePool();
}
