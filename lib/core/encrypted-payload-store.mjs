import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../runtime.mjs';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAXIMUM_BYTES = 5 * 1024 * 1024;
const STORAGE_LAYERS = Object.freeze({
  core: {
    table: 'meta.encrypted_payload',
    objectTable: 'meta.source_object',
    keySecretName: 'core-encrypted-payload-key',
    storageRoot: path.join(projectRoot, 'data', 'core-encrypted'),
    magic: Buffer.from('COREENC1', 'ascii'),
    suffix: '.coreenc',
    aadPrefix: 'COREENC:v1',
    allowedDomains: [
      'tiktok_customer_service',
      'tiktok_order',
      'tiktok_fulfillment',
    ],
  },
  business: {
    table: 'business_platform.encrypted_payload',
    objectTable: 'business_platform.object',
    keySecretName: 'business-platform-encrypted-payload-key',
    storageRoot: path.join(projectRoot, 'data', 'business-platform-encrypted'),
    magic: Buffer.from('BPENC001', 'ascii'),
    suffix: '.bpenc',
    aadPrefix: 'BUSINESSPLATFORM:v1',
    allowedDomains: [
      'data_platform_signal',
      'external_command',
      'external_ticket',
      'business_card',
      'business_dispatch',
      'business_approval',
    ],
  },
  toolFactory: {
    table: 'tool_factory.encrypted_payload',
    objectTable: 'tool_factory.object',
    keySecretName: 'tool-factory-encrypted-payload-key',
    storageRoot: path.join(projectRoot, 'data', 'tool-factory-encrypted'),
    magic: Buffer.from('TFENC001', 'ascii'),
    suffix: '.tfenc',
    aadPrefix: 'TOOLFACTORY:v1',
    allowedDomains: [
      'business_dispatch',
      'tool_plan',
      'tool_response',
      'tool_readback',
      'tool_audit',
    ],
  },
});

const TABLE_LAYERS = new Map(
  Object.entries(STORAGE_LAYERS).map(([name, layer]) => [layer.table, name]),
);

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function requireReference(value, label) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 300 ||
    /[\u0000-\u001f]/.test(value)
  ) {
    throw new Error(`Encrypted payload ${label} invalid`);
  }
}

function relativePathFor(root, plaintextSha256, suffix) {
  const absolute = path.join(
    root,
    'v1',
    plaintextSha256.slice(0, 2),
    `${plaintextSha256}${suffix}`,
  );
  return path.relative(projectRoot, absolute).split(path.sep).join('/');
}

function resolveInsideProject(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.includes('..') ||
    /^[a-z]+:\/\//i.test(relativePath)
  ) {
    throw new Error('Invalid encrypted payload path');
  }
  const absolute = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Encrypted payload path escapes project root');
  }
  return absolute;
}

export class CoreEncryptedPayloadStore {
  constructor({
    vault,
    storageRoot,
    keySecretName,
    table = 'meta.encrypted_payload',
    objectTable,
    allowedDomains,
  } = {}) {
    if (!vault || typeof vault.getSecret !== 'function') {
      throw new Error('Encrypted payload store requires credential vault');
    }
    const layerName = TABLE_LAYERS.get(table);
    if (!layerName) {
      throw new Error('Encrypted payload table invalid');
    }
    const layer = STORAGE_LAYERS[layerName];
    if (
      storageRoot !== undefined &&
      path.resolve(storageRoot) !== path.resolve(layer.storageRoot)
    ) {
      throw new Error('Encrypted payload storage root is fixed by layer');
    }
    if (
      keySecretName !== undefined &&
      keySecretName !== layer.keySecretName
    ) {
      throw new Error('Encrypted payload key is fixed by layer');
    }
    if (objectTable !== undefined && objectTable !== layer.objectTable) {
      throw new Error('Encrypted payload object table invalid for storage layer');
    }
    this.vault = vault;
    this.storageRoot = layer.storageRoot;
    this.keySecretName = layer.keySecretName;
    this.table = table;
    this.objectTable = layer.objectTable;
    this.magic = layer.magic;
    this.suffix = layer.suffix;
    this.aadPrefix = layer.aadPrefix;
    this.allowedDomains = new Set(
      allowedDomains === undefined ? layer.allowedDomains : allowedDomains,
    );
    if (
      this.allowedDomains.size === 0 ||
      [...this.allowedDomains].some(
        (domain) =>
          typeof domain !== 'string' ||
          !layer.allowedDomains.includes(domain),
      )
    ) {
      throw new Error('Encrypted payload domains invalid');
    }
    this.key = null;
  }

  encryptionKey() {
    if (this.key) return this.key;
    let encoded = this.vault.getSecret(this.keySecretName);
    if (!encoded) {
      encoded = crypto.randomBytes(32).toString('base64');
      this.vault.setSecret(this.keySecretName, encoded);
    }
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32) {
      throw new Error('Encrypted payload key must be 32 bytes');
    }
    this.key = key;
    return key;
  }

  encrypt(bytes, plaintextSha256) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encryptionKey(), iv);
    cipher.setAAD(Buffer.from(`${this.aadPrefix}:${plaintextSha256}`, 'ascii'));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return Buffer.concat([
      this.magic,
      iv,
      cipher.getAuthTag(),
      ciphertext,
    ]);
  }

  decrypt(encrypted, plaintextSha256) {
    const minimumLength = this.magic.length + IV_BYTES + TAG_BYTES;
    if (
      encrypted.length < minimumLength ||
      !encrypted.subarray(0, this.magic.length).equals(this.magic)
    ) {
      throw new Error('Invalid encrypted payload object');
    }
    const ivStart = this.magic.length;
    const tagStart = ivStart + IV_BYTES;
    const ciphertextStart = tagStart + TAG_BYTES;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey(),
      encrypted.subarray(ivStart, tagStart),
    );
    decipher.setAAD(Buffer.from(`${this.aadPrefix}:${plaintextSha256}`, 'ascii'));
    decipher.setAuthTag(encrypted.subarray(tagStart, ciphertextStart));
    return Buffer.concat([
      decipher.update(encrypted.subarray(ciphertextStart)),
      decipher.final(),
    ]);
  }

  writeObject(relativePath, bytes, plaintextSha256) {
    const absolute = resolveInsideProject(relativePath);
    const existing = fs.existsSync(absolute)
      ? this.decrypt(fs.readFileSync(absolute), plaintextSha256)
      : null;
    if (existing) {
      if (sha256(existing) !== plaintextSha256) {
        throw new Error('Existing encrypted payload hash mismatch');
      }
      return;
    }

    const encrypted = this.encrypt(bytes, plaintextSha256);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    const temporary = `${absolute}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600 });
      try {
        fs.linkSync(temporary, absolute);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const persisted = this.decrypt(
          fs.readFileSync(absolute),
          plaintextSha256,
        );
        if (sha256(persisted) !== plaintextSha256) {
          throw new Error('Concurrent encrypted payload hash mismatch');
        }
      }
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  async save(client, {
    sourceDomain,
    sourceAccountRef,
    dataset,
    operationId,
    sourceRef,
    contentType = 'application/json',
    fetchedAt,
    bytes,
  }) {
    if (!this.allowedDomains.has(sourceDomain)) {
      throw new Error('Encrypted payload source domain invalid');
    }
    requireReference(sourceAccountRef, 'sourceAccountRef');
    requireReference(dataset, 'dataset');
    requireReference(operationId, 'operationId');
    requireReference(sourceRef, 'sourceRef');
    if (!Number.isFinite(Date.parse(fetchedAt))) {
      throw new Error('Encrypted payload fetchedAt invalid');
    }
    const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (raw.byteLength > MAXIMUM_BYTES) {
      throw new Error('Encrypted payload exceeds size limit');
    }
    const plaintextSha256 = sha256(raw);
    const relativePath = relativePathFor(
      this.storageRoot,
      plaintextSha256,
      this.suffix,
    );
    this.writeObject(relativePath, raw, plaintextSha256);

    const objectResult = await client.query(
      `INSERT INTO ${this.objectTable} (
           sha256, object_rel_path, byte_size, content_type, immutable
       )
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (sha256) DO NOTHING
       RETURNING sha256`,
      [plaintextSha256, relativePath, raw.byteLength, contentType],
    );
    const object = objectResult.rows[0]
      ?? (await client.query(
        `SELECT sha256 FROM ${this.objectTable} WHERE sha256 = $1`,
        [plaintextSha256],
      )).rows[0];
    if (!object) {
      throw new Error('Failed to register encrypted payload source object');
    }

    const inserted = await client.query(
      `INSERT INTO ${this.table} (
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
        raw.byteLength,
        contentType,
        relativePath,
        fetchedAt,
      ],
    );
    let payload = inserted.rows[0];
    if (!payload) {
      payload = (await client.query(
        `SELECT payload_id, raw_object_sha256, byte_size, storage_rel_path
           FROM ${this.table}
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
      )).rows[0];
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

  async read(client, payloadId) {
    const row = (await client.query(
      `SELECT raw_object_sha256, byte_size, storage_rel_path
         FROM ${this.table}
        WHERE payload_id = $1`,
      [payloadId],
    )).rows[0];
    if (!row) throw new Error('Encrypted payload not registered');
    const plaintext = this.decrypt(
      fs.readFileSync(resolveInsideProject(row.storage_rel_path)),
      row.raw_object_sha256,
    );
    if (
      sha256(plaintext) !== row.raw_object_sha256 ||
      plaintext.byteLength !== Number(row.byte_size)
    ) {
      throw new Error('Encrypted payload integrity check failed');
    }
    return plaintext;
  }
}
