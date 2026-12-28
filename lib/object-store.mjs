import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePlatformDirectories,
  paths,
  platformRoot,
} from './runtime.mjs';

const sensitiveKeyPattern =
  /(token|secret|password|authorization|signature|cookie)/i;

function sanitizeParameters(parameters = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(parameters)) {
    if (key === 'sign' || key === 'access_token' || sensitiveKeyPattern.test(key)) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function writeImmutable(target, bytes) {
  if (fs.existsSync(target)) {
    const current = fs.readFileSync(target);
    const currentHash = crypto.createHash('sha256').update(current).digest('hex');
    const desiredHash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (currentHash !== desiredHash) {
      throw new Error(`Immutable object hash mismatch: ${target}`);
    }
    return;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = path.join(
    paths.runtime,
    `${path.basename(target)}.${crypto.randomUUID()}.tmp`,
  );
  const handle = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(handle, bytes);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }

  try {
    fs.linkSync(temporary, target);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function storeResponseObject({
  bytes,
  endpoint,
  method,
  query,
  body,
  httpStatus,
  apiCode,
  apiMessage,
  requestId,
  fetchedAtUtc,
  durationMs,
  attempt,
  runId,
  region,
  shopId,
  source,
}) {
  ensurePlatformDirectories();
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
  const objectRelativePath = path.join(
    'objects',
    'sha256',
    sha256.slice(0, 2),
    sha256.slice(2, 4),
    `${sha256}.body`,
  );
  const objectPath = path.join(platformRoot, objectRelativePath);
  writeImmutable(objectPath, payload);

  const eventId = crypto.randomUUID();
  const fetchedDate = new Date(fetchedAtUtc);
  const manifestPath = path.join(
    paths.manifests,
    String(fetchedDate.getUTCFullYear()),
    String(fetchedDate.getUTCMonth() + 1).padStart(2, '0'),
    String(fetchedDate.getUTCDate()).padStart(2, '0'),
    `${eventId}.json`,
  );
  const metadata = {
    eventId,
    objectSha256: sha256,
    objectPath: objectRelativePath.replaceAll('\\', '/'),
    byteSize: payload.length,
    fetchedAtUtc,
    durationMs,
    attempt,
    runId,
    region,
    shopId: shopId ?? null,
    source: source ?? null,
    request: {
      method,
      endpoint,
      query: sanitizeParameters(query),
      body: body ?? null,
    },
    response: {
      httpStatus,
      apiCode: apiCode ?? null,
      apiMessage: apiMessage ?? null,
      requestId: requestId ?? null,
    },
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`);
  writeImmutable(manifestPath, manifestBytes);

  return {
    ...metadata,
    manifestPath,
  };
}

