import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../../runtime.mjs';

const MAGIC = Buffer.from('WMSRAW01', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_SECRET = 'raw-encryption-key';
const DEFAULT_ROOT = path.join(projectRoot, 'data', 'wms-encrypted');

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function toRelativePath(absolutePath) {
  return path
    .relative(projectRoot, absolutePath)
    .split(path.sep)
    .join('/');
}

function resolveInsideProject(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.includes('..') ||
    /^[a-z]+:\/\//i.test(relativePath)
  ) {
    throw new Error('Invalid encrypted WMS object path');
  }
  const absolutePath = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolutePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Encrypted WMS object path escapes project root');
  }
  return absolutePath;
}

export class EncryptedWmsRawStore {
  constructor({
    vault,
    storageRoot = DEFAULT_ROOT,
    keySecretName = KEY_SECRET,
  } = {}) {
    if (!vault || typeof vault.getSecret !== 'function') {
      throw new Error('Encrypted WMS raw store requires credential vault');
    }
    this.vault = vault;
    this.storageRoot = path.resolve(storageRoot);
    this.keySecretName = keySecretName;
    this.key = null;
  }

  encryptionKey() {
    if (this.key) {
      return this.key;
    }
    let encoded = this.vault.getSecret(this.keySecretName);
    if (!encoded) {
      encoded = crypto.randomBytes(32).toString('base64');
      this.vault.setSecret(this.keySecretName, encoded);
    }
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32) {
      throw new Error('WMS raw encryption key must be 32 bytes');
    }
    this.key = key;
    return key;
  }

  relativePathFor(plaintextSha256) {
    const absolutePath = path.join(
      this.storageRoot,
      'v1',
      plaintextSha256.slice(0, 2),
      `${plaintextSha256}.wmsenc`,
    );
    return toRelativePath(absolutePath);
  }

  encrypt(bytes, plaintextSha256) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encryptionKey(), iv);
    cipher.setAAD(Buffer.from(`WMSRAW:v1:${plaintextSha256}`, 'ascii'));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([MAGIC, iv, tag, ciphertext]);
  }

  decrypt(encrypted, plaintextSha256) {
    const minimumLength = MAGIC.length + IV_BYTES + TAG_BYTES;
    if (
      encrypted.length < minimumLength ||
      !encrypted.subarray(0, MAGIC.length).equals(MAGIC)
    ) {
      throw new Error('Invalid encrypted WMS raw object');
    }
    const ivStart = MAGIC.length;
    const tagStart = ivStart + IV_BYTES;
    const ciphertextStart = tagStart + TAG_BYTES;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey(),
      encrypted.subarray(ivStart, tagStart),
    );
    decipher.setAAD(Buffer.from(`WMSRAW:v1:${plaintextSha256}`, 'ascii'));
    decipher.setAuthTag(encrypted.subarray(tagStart, ciphertextStart));
    return Buffer.concat([
      decipher.update(encrypted.subarray(ciphertextStart)),
      decipher.final(),
    ]);
  }

  verifyPlaintext(bytes, plaintextSha256, expectedByteSize) {
    if (bytes.byteLength !== expectedByteSize) {
      throw new Error('Encrypted WMS raw object size mismatch');
    }
    if (sha256(bytes) !== plaintextSha256) {
      throw new Error('Encrypted WMS raw object hash mismatch');
    }
  }

  verifyExisting(absolutePath, plaintextSha256, expectedByteSize) {
    const existing = fs.readFileSync(absolutePath);
    const plaintext = this.decrypt(existing, plaintextSha256);
    this.verifyPlaintext(plaintext, plaintextSha256, expectedByteSize);
  }

  writeImmutable(relativePath, encryptedBytes, verification = {}) {
    const absolutePath = resolveInsideProject(relativePath);
    const derivedSha256 = path.basename(absolutePath).replace(/\.wmsenc$/, '');
    if (!/^[0-9a-f]{64}$/.test(derivedSha256)) {
      throw new Error('Invalid encrypted WMS object name');
    }
    const plaintextSha256 = verification.plaintextSha256 ?? derivedSha256;
    if (plaintextSha256 !== derivedSha256) {
      throw new Error('Encrypted WMS object path hash mismatch');
    }
    const plaintext = this.decrypt(encryptedBytes, plaintextSha256);
    const expectedByteSize =
      verification.expectedByteSize ?? plaintext.byteLength;
    this.verifyPlaintext(plaintext, plaintextSha256, expectedByteSize);

    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    if (fs.existsSync(absolutePath)) {
      this.verifyExisting(absolutePath, plaintextSha256, expectedByteSize);
      return false;
    }
    const temporaryPath = `${absolutePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, encryptedBytes, {
        flag: 'wx',
        mode: 0o600,
      });
      try {
        fs.linkSync(temporaryPath, absolutePath);
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw error;
        }
        this.verifyExisting(absolutePath, plaintextSha256, expectedByteSize);
      }
    } finally {
      if (fs.existsSync(temporaryPath)) {
        fs.unlinkSync(temporaryPath);
      }
    }
    return true;
  }

  async saveRawResponse(client, {
    providerCode,
    sourceAccountId,
    dataset,
    operationId,
    httpStatus,
    contentType = 'application/json',
    fetchedAt,
    bytes,
  }) {
    const rawBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const plaintextSha256 = sha256(rawBytes);
    const relativePath = this.relativePathFor(plaintextSha256);
    const encrypted = this.encrypt(rawBytes, plaintextSha256);
    this.writeImmutable(relativePath, encrypted, {
      plaintextSha256,
      expectedByteSize: rawBytes.byteLength,
    });

    const objectResult = await client.query(
      `INSERT INTO meta.source_object (
           sha256, object_rel_path, byte_size, content_type, immutable
       )
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (sha256) DO NOTHING
       RETURNING sha256, object_rel_path`,
      [plaintextSha256, relativePath, rawBytes.byteLength, contentType],
    );
    let object = objectResult.rows[0];
    if (!object) {
      const existing = await client.query(
        `SELECT sha256, object_rel_path
           FROM meta.source_object
          WHERE sha256 = $1`,
        [plaintextSha256],
      );
      object = existing.rows[0];
    }
    if (!object) {
      throw new Error('Failed to register encrypted WMS source object');
    }

    const rawResult = await client.query(
      `INSERT INTO wms_raw.object (
           provider_code, source_account_id, raw_object_sha256,
           dataset, operation_id, http_status, content_type, byte_size,
           encryption_algorithm, storage_rel_path, fetched_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               'aes-256-gcm', $9, $10)
       ON CONFLICT (
           provider_code, source_account_id, raw_object_sha256,
           operation_id, fetched_at
       ) DO NOTHING
       RETURNING raw_object_id`,
      [
        providerCode,
        sourceAccountId,
        plaintextSha256,
        dataset,
        operationId,
        httpStatus,
        contentType,
        rawBytes.byteLength,
        object.object_rel_path,
        fetchedAt,
      ],
    );
    let rawObjectId = rawResult.rows[0]?.raw_object_id ?? null;
    if (!rawObjectId) {
      const existing = await client.query(
        `SELECT raw_object_id
           FROM wms_raw.object
          WHERE provider_code = $1
            AND source_account_id = $2
            AND raw_object_sha256 = $3
            AND operation_id = $4
            AND fetched_at = $5`,
        [
          providerCode,
          sourceAccountId,
          plaintextSha256,
          operationId,
          fetchedAt,
        ],
      );
      rawObjectId = existing.rows[0]?.raw_object_id ?? null;
    }
    return {
      rawObjectId,
      rawObjectSha256: plaintextSha256,
      storageRelPath: object.object_rel_path,
      byteSize: rawBytes.byteLength,
      encryptionAlgorithm: 'aes-256-gcm',
    };
  }

  async saveEncryptedPayload(client, {
    sourceDomain,
    sourceAccountRef,
    dataset,
    operationId,
    sourceRef,
    httpStatus = 200,
    contentType = 'application/json',
    fetchedAt,
    bytes,
  }) {
    if (!['tiktok', 'wms'].includes(sourceDomain)) {
      throw new Error('Encrypted payload source domain invalid');
    }
    for (const [label, value] of Object.entries({
      sourceAccountRef,
      dataset,
      operationId,
      sourceRef,
    })) {
      if (typeof value !== 'string' || !value.trim() || value.length > 300) {
        throw new Error(`Encrypted payload ${label} invalid`);
      }
    }
    const rawBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const plaintextSha256 = sha256(rawBytes);
    const relativePath = this.relativePathFor(plaintextSha256);
    const encrypted = this.encrypt(rawBytes, plaintextSha256);
    this.writeImmutable(relativePath, encrypted, {
      plaintextSha256,
      expectedByteSize: rawBytes.byteLength,
    });

    const objectResult = await client.query(
      `INSERT INTO meta.source_object (
           sha256, object_rel_path, byte_size, content_type, immutable
       )
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (sha256) DO NOTHING
       RETURNING sha256, object_rel_path`,
      [plaintextSha256, relativePath, rawBytes.byteLength, contentType],
    );
    let object = objectResult.rows[0];
    if (!object) {
      const existing = await client.query(
        `SELECT sha256, object_rel_path
           FROM meta.source_object
          WHERE sha256 = $1`,
        [plaintextSha256],
      );
      object = existing.rows[0];
    }
    if (!object) {
      throw new Error('Failed to register encrypted payload object');
    }

    const inserted = await client.query(
      `INSERT INTO wms.encrypted_payload (
           source_domain, source_account_ref, dataset, operation_id,
           source_ref, raw_object_sha256, byte_size, content_type,
           encryption_algorithm, storage_rel_path, fetched_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               'aes-256-gcm', $9, $10)
       ON CONFLICT (
           source_domain, source_account_ref, dataset, operation_id,
           source_ref, raw_object_sha256
       ) DO NOTHING
       RETURNING payload_id, raw_object_sha256, byte_size, storage_rel_path`,
      [
        sourceDomain,
        sourceAccountRef,
        dataset,
        operationId,
        sourceRef,
        plaintextSha256,
        rawBytes.byteLength,
        contentType,
        object.object_rel_path,
        fetchedAt,
      ],
    );
    let payload = inserted.rows[0];
    if (!payload) {
      const existing = await client.query(
        `SELECT payload_id, raw_object_sha256, byte_size, storage_rel_path
           FROM wms.encrypted_payload
          WHERE source_domain = $1
            AND source_account_ref = $2
            AND dataset = $3
            AND operation_id = $4
            AND source_ref = $5
            AND raw_object_sha256 = $6`,
        [
          sourceDomain,
          sourceAccountRef,
          dataset,
          operationId,
          sourceRef,
          plaintextSha256,
        ],
      );
      payload = existing.rows[0];
    }
    if (!payload) {
      throw new Error('Failed to register encrypted payload');
    }
    return {
      payloadId: String(payload.payload_id),
      payloadSha256: payload.raw_object_sha256,
      storageRelPath: payload.storage_rel_path,
      byteSize: Number(payload.byte_size),
      encryptionAlgorithm: 'aes-256-gcm',
    };
  }

  async readEncryptedPayload(client, payloadId) {
    const result = await client.query(
      `SELECT raw_object_sha256, byte_size, storage_rel_path
         FROM wms.encrypted_payload
        WHERE payload_id = $1`,
      [payloadId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Encrypted payload not registered');
    }
    const absolutePath = resolveInsideProject(row.storage_rel_path);
    const encrypted = fs.readFileSync(absolutePath);
    const plaintext = this.decrypt(encrypted, row.raw_object_sha256);
    if (sha256(plaintext) !== row.raw_object_sha256) {
      throw new Error('Encrypted payload hash mismatch');
    }
    if (plaintext.byteLength !== Number(row.byte_size)) {
      throw new Error('Encrypted payload size mismatch');
    }
    return plaintext;
  }

  async readRawResponse(client, rawObjectId) {
    const result = await client.query(
      `SELECT r.raw_object_sha256, r.byte_size, r.storage_rel_path
         FROM wms_raw.object r
        WHERE r.raw_object_id = $1`,
      [rawObjectId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Encrypted WMS raw object not registered');
    }
    const absolutePath = resolveInsideProject(row.storage_rel_path);
    const encrypted = fs.readFileSync(absolutePath);
    const plaintext = this.decrypt(encrypted, row.raw_object_sha256);
    if (sha256(plaintext) !== row.raw_object_sha256) {
      throw new Error('Encrypted WMS raw object hash mismatch');
    }
    if (plaintext.byteLength !== Number(row.byte_size)) {
      throw new Error('Encrypted WMS raw object size mismatch');
    }
    return plaintext;
  }
}
