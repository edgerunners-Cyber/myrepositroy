import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const backupArgumentIndex = process.argv.indexOf('--backup');
if (backupArgumentIndex < 0 || !process.argv[backupArgumentIndex + 1]) {
  throw new Error('Usage: verify-object-backup.mjs --backup <directory>');
}
const backupPath = path.resolve(process.argv[backupArgumentIndex + 1]);
const siblingManifestPath = `${backupPath}.manifest.json`;
const embeddedManifestPath = path.join(backupPath, 'backup-manifest.json');
let manifestPath = null;
for (const candidate of [siblingManifestPath, embeddedManifestPath]) {
  try {
    if ((await fs.stat(candidate)).isFile()) {
      manifestPath = candidate;
      break;
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}
if (!manifestPath) {
  throw new Error(
    `Object backup manifest missing: ${siblingManifestPath} or ${embeddedManifestPath}`,
  );
}
const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
if (manifest.artifact_type !== 'directory') {
  throw new Error('Fast verifier expects a directory snapshot');
}
if (manifest.archive !== path.basename(backupPath)) {
  throw new Error('Object backup manifest archive name mismatch');
}

async function listFiles(root) {
  const output = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile()) {
        output.push(entryPath);
      }
    }
  }
  return output;
}

const objectsRoot = path.join(backupPath, 'objects', 'sha256');
const manifestsRoot = path.join(backupPath, 'manifests', 'responses');
const objectFiles = (await listFiles(objectsRoot))
  .filter((file) => file.endsWith('.body'));
const responseManifestFiles = (await listFiles(manifestsRoot))
  .filter((file) => file.endsWith('.json'));

let nextObject = 0;
let verifiedObjects = 0;
let hashFailures = 0;
let totalObjectBytes = 0;
const concurrency = 32;

async function verifyWorker() {
  while (nextObject < objectFiles.length) {
    const file = objectFiles[nextObject];
    nextObject += 1;
    const body = await fs.readFile(file);
    const actualHash = crypto.createHash('sha256').update(body).digest('hex');
    const expectedHash = path.basename(file, '.body').toLowerCase();
    totalObjectBytes += body.byteLength;
    if (actualHash === expectedHash) {
      verifiedObjects += 1;
    } else {
      hashFailures += 1;
    }
  }
}

await Promise.all(
  Array.from({ length: Math.min(concurrency, objectFiles.length) }, verifyWorker),
);
const ok = (
  hashFailures === 0 &&
  objectFiles.length === manifest.object_files &&
  totalObjectBytes === manifest.object_bytes &&
  responseManifestFiles.length === manifest.response_manifest_files
);
console.log(JSON.stringify({
  ok,
  artifact_type: 'directory',
  objects_restored: objectFiles.length,
  objects_verified: verifiedObjects,
  object_hash_failures: hashFailures,
  object_bytes: totalObjectBytes,
  response_manifests_restored: responseManifestFiles.length,
  manifest_source: manifestPath === siblingManifestPath ? 'sibling' : 'embedded',
}));
if (!ok) {
  process.exitCode = 1;
}
