import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';

const needle = 'refresh_token';
const summary = new Map();

function record(bucket, sample) {
  const entry = summary.get(bucket) ?? { count: 0, sample };
  entry.count += 1;
  summary.set(bucket, entry);
}

function walk(value, location, endpoints, fieldName = '') {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower.includes(`${needle}=`)) {
      const mediaField = fieldName === 'poster_url' || fieldName === 'profile_image';
      const bucket = mediaField
        ? 'official_media_url'
        : `string:${endpoints}:${location.replace(/\[\d+\]/g, '[]')}`;
      record(bucket, location.replace(/\[\d+\]/g, '[]'));
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => walk(child, `${location}[${index}]`, endpoints, fieldName));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key.toLowerCase().includes(needle)) {
        record(`key:${endpoints}:${location}.${key}`, `${location}.${key}`);
      }
      walk(child, `${location}.${key}`, endpoints, key);
    }
  }
}

try {
  const objects = await withTransaction(async (client) =>
    client.query(
      `SELECT s.object_rel_path, s.sha256,
              string_agg(DISTINCT coalesce(r.endpoint, ''), ',') AS endpoints
       FROM meta.source_object s
       JOIN meta.api_response r ON r.object_sha256 = s.sha256
       WHERE s.sha256 NOT IN (
         SELECT object_sha256 FROM meta.api_response
         WHERE endpoint = 'mcp://tiktok_ads/identity_video_get'
       )
       GROUP BY s.object_rel_path, s.sha256
       ORDER BY s.sha256`,
    ),
  );
  for (const object of objects.rows) {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(platformRoot, object.object_rel_path), 'utf8'),
    );
    walk(parsed, '$', object.endpoints);
  }
  for (const [bucket, entry] of [...summary.entries()].sort()) {
    process.stdout.write(`${bucket} count=${entry.count} sample=${JSON.stringify(entry.sample)}\n`);
  }
} finally {
  await closePool();
}
