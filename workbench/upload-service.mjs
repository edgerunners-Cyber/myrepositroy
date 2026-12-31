import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import readXlsxFile from 'read-excel-file/node';

import {
  CoreDpapiCredentialVault,
} from '../lib/core/dpapi-credential-vault.mjs';
import {
  CoreEncryptedPayloadStore,
} from '../lib/core/encrypted-payload-store.mjs';
import { paths } from '../lib/runtime.mjs';
import {
  runExternalWorkflow,
} from '../tool-factory/external-workflow-runtime.mjs';
import {
  prepareTapIntakeRequests,
} from '../workflow-platform/tap-intake.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHOP_CODE = /^[A-Z0-9_-]{3,64}$/;
const PRODUCT_ID = /^[0-9]{1,30}$/;
const CAMPAIGN_ID = /^[0-9]{1,32}$/;
const RECORD_ID = /^[A-Za-z0-9_.:-]{1,300}$/;
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const MAX_TAP_ROWS = 2_000;
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const DEFAULT_STORAGE_CHUNK_BYTES = 4 * 1024 * 1024;
const SUPPORTED_WORKFLOWS = new Set(['tap_link_export', 'auto_listing']);
const TAP_EXTENSIONS = new Set(['.csv', '.xlsx', '.xlsm', '.json']);
const LISTING_PACKAGE_EXTENSIONS = new Set([
  '.xlsx',
  '.xlsm',
  '.json',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.txt',
]);
const MIME_TYPES = Object.freeze({
  '.csv': new Set([
    'text/csv',
    'application/csv',
    'application/vnd.ms-excel',
    'text/plain',
    'application/octet-stream',
    '',
  ]),
  '.xlsx': new Set([
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/octet-stream',
    '',
  ]),
  '.xlsm': new Set([
    'application/vnd.ms-excel.sheet.macroenabled.12',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/octet-stream',
    '',
  ]),
  '.json': new Set([
    'application/json',
    'text/json',
    'text/plain',
    'application/octet-stream',
    '',
  ]),
  '.zip': new Set([
    'application/zip',
    'application/x-zip-compressed',
    'application/octet-stream',
    '',
  ]),
});

const ZIP_SIGNATURES = new Set([
  0x04034b50,
  0x06054b50,
]);

export const WORKBENCH_UPLOAD_LIMITS = Object.freeze({
  maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
  maxTapRows: MAX_TAP_ROWS,
  maxZipEntries: MAX_ZIP_ENTRIES,
  maxZipUncompressedBytes: MAX_ZIP_UNCOMPRESSED_BYTES,
  maxZipEntryBytes: MAX_ZIP_ENTRY_BYTES,
});

export class WorkbenchUploadValidationError extends Error {
  constructor(message, code = 'WORKBENCH_UPLOAD_INVALID', httpStatus = 400) {
    super(message);
    this.name = 'WorkbenchUploadValidationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function safeErrorCode(value, fallback) {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/gu, '_')
    .replace(/^_+/u, '')
    .slice(0, 120);
  return SAFE_ERROR_CODE.test(normalized) ? normalized : fallback;
}

function safeDetail(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value)
    .replace(
      /\b(access[_-]?token|refresh[_-]?token|token|password|secret|cookie|authorization|sign)=([^&\s]+)/giu,
      '$1=[redacted]',
    )
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 500);
  return normalized || null;
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new WorkbenchUploadValidationError(
    'Uploaded file bytes must be a Buffer or Uint8Array',
    'WORKBENCH_UPLOAD_BYTES_INVALID',
  );
}

function safeFilename(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 255 || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new WorkbenchUploadValidationError(
      'Upload filename is invalid',
      'WORKBENCH_UPLOAD_FILENAME_INVALID',
    );
  }
  const normalized = raw.replaceAll('\\', '/');
  const name = path.posix.basename(normalized);
  if (
    !name
    || name === '.'
    || name === '..'
    || /[<>:"/\\|?*]/u.test(name)
  ) {
    throw new WorkbenchUploadValidationError(
      'Upload filename is invalid',
      'WORKBENCH_UPLOAD_FILENAME_INVALID',
    );
  }
  return name;
}

function checkedMimeType(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized.length > 120 || /[\u0000-\u001f]/u.test(normalized)) {
    throw new WorkbenchUploadValidationError(
      'Upload MIME type is invalid',
      'WORKBENCH_UPLOAD_MIME_INVALID',
    );
  }
  return normalized;
}

function startsWithZipSignature(bytes) {
  if (bytes.length < 4) return false;
  return ZIP_SIGNATURES.has(bytes.readUInt32LE(0));
}

function decodeUtf8(bytes, code, label) {
  try {
    return new TextDecoder('utf-8', { fatal: true })
      .decode(bytes)
      .replace(/^\ufeff/u, '');
  } catch {
    throw new WorkbenchUploadValidationError(
      `${label} is not valid UTF-8`,
      code,
    );
  }
}

function normalizeHeaderName(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, '');
}

function normalizedExtension(filename) {
  return path.extname(filename).toLowerCase();
}

function validateFileEnvelope({
  workflowCode,
  filename,
  mimeType,
  bytes,
  maximumBytes,
}) {
  const sourceFilename = safeFilename(filename);
  const extension = normalizedExtension(sourceFilename);
  const checkedMime = checkedMimeType(mimeType);
  const raw = asBuffer(bytes);
  if (raw.byteLength < 1) {
    throw new WorkbenchUploadValidationError(
      'Uploaded file is empty',
      'WORKBENCH_UPLOAD_EMPTY',
    );
  }
  if (raw.byteLength > maximumBytes) {
    throw new WorkbenchUploadValidationError(
      `Uploaded file exceeds ${maximumBytes} bytes`,
      'WORKBENCH_UPLOAD_TOO_LARGE',
      413,
    );
  }
  const allowedExtensions = workflowCode === 'tap_link_export'
    ? TAP_EXTENSIONS
    : new Set(['.zip']);
  if (!allowedExtensions.has(extension)) {
    throw new WorkbenchUploadValidationError(
      `Upload extension is not supported for ${workflowCode}`,
      'WORKBENCH_UPLOAD_EXTENSION_INVALID',
    );
  }
  const allowedMimes = MIME_TYPES[extension];
  if (!allowedMimes || !allowedMimes.has(checkedMime)) {
    throw new WorkbenchUploadValidationError(
      'Upload MIME type does not match the file extension',
      'WORKBENCH_UPLOAD_MIME_INVALID',
    );
  }
  if (extension === '.zip' || extension === '.xlsx' || extension === '.xlsm') {
    if (!startsWithZipSignature(raw)) {
      throw new WorkbenchUploadValidationError(
        'Spreadsheet or package is not a valid ZIP container',
        'WORKBENCH_UPLOAD_ZIP_INVALID',
      );
    }
  }
  return {
    filename: sourceFilename,
    extension,
    mimeType: checkedMime || 'application/octet-stream',
    bytes: raw,
  };
}

export function parseCsv(text) {
  const source = String(text ?? '').replace(/^\ufeff/u, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let justClosedQuote = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field.length === 0 && !justClosedQuote) {
      inQuotes = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
      justClosedQuote = false;
    } else if (character === '\r' || character === '\n') {
      if (character === '\r' && source[index + 1] === '\n') index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      justClosedQuote = false;
    } else {
      if (justClosedQuote) {
        throw new WorkbenchUploadValidationError(
          'CSV contains characters after a closing quote',
          'WORKBENCH_TAP_CSV_INVALID',
        );
      }
      field += character;
    }
  }
  if (inQuotes) {
    throw new WorkbenchUploadValidationError(
      'CSV contains an unclosed quoted field',
      'WORKBENCH_TAP_CSV_INVALID',
    );
  }
  if (field.length > 0 || row.length > 0 || justClosedQuote) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function fieldValueFromObject(object, aliases) {
  const keys = Object.keys(object ?? {});
  for (const key of keys) {
    if (aliases.has(normalizeHeaderName(key))) return object[key];
  }
  return undefined;
}

function resolveTapColumns(header) {
  const aliases = new Map([
    ['shopcode', 'shopCode'],
    ['shop', 'shopCode'],
    ['storecode', 'shopCode'],
    ['productid', 'productId'],
    ['pid', 'productId'],
    ['recordid', 'recordId'],
    ['rowid', 'recordId'],
    ['campaignid', 'campaignId'],
  ]);
  const columns = {};
  for (const [index, value] of header.entries()) {
    const canonical = aliases.get(normalizeHeaderName(value));
    if (!canonical) continue;
    if (Object.hasOwn(columns, canonical)) {
      throw new WorkbenchUploadValidationError(
        `TAP table contains duplicate column mapping: ${canonical}`,
        'WORKBENCH_TAP_COLUMNS_DUPLICATE',
      );
    }
    columns[canonical] = index;
  }
  if (columns.shopCode === undefined || columns.productId === undefined) {
    throw new WorkbenchUploadValidationError(
      'TAP table requires Shop Code and Product ID columns',
      'WORKBENCH_TAP_COLUMNS_MISSING',
    );
  }
  return columns;
}

function rawRowsFromMatrix(matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) {
    throw new WorkbenchUploadValidationError(
      'TAP table is empty',
      'WORKBENCH_TAP_TABLE_EMPTY',
    );
  }
  const columns = resolveTapColumns(matrix[0]);
  const rawRows = [];
  for (let index = 1; index < matrix.length; index += 1) {
    const row = Array.isArray(matrix[index]) ? matrix[index] : [];
    const shopCode = row[columns.shopCode];
    const productId = row[columns.productId];
    const recordId = columns.recordId === undefined
      ? undefined
      : row[columns.recordId];
    const campaignId = columns.campaignId === undefined
      ? undefined
      : row[columns.campaignId];
    if (
      [shopCode, productId, recordId, campaignId]
        .every((value) => value === null || value === undefined || value === '')
    ) {
      continue;
    }
    rawRows.push({
      rowNumber: index + 1,
      shopCode,
      productId,
      recordId,
      campaignId,
    });
  }
  return rawRows;
}

function rawRowsFromJson(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new WorkbenchUploadValidationError(
      'TAP JSON is invalid',
      'WORKBENCH_TAP_JSON_INVALID',
    );
  }
  let items;
  if (Array.isArray(document)) {
    items = document;
  } else if (plainObject(document)) {
    items = document.products ?? document.rows;
  }
  if (!Array.isArray(items)) {
    throw new WorkbenchUploadValidationError(
      'TAP JSON requires a list or products/rows array',
      'WORKBENCH_TAP_JSON_INVALID',
    );
  }
  const shopAliases = new Set(['shopcode', 'shop', 'storecode']);
  const productAliases = new Set(['productid', 'pid']);
  const recordAliases = new Set(['recordid', 'rowid']);
  const campaignAliases = new Set(['campaignid']);
  return items
    .map((item, index) => {
      if (!plainObject(item)) {
        return {
          rowNumber: index + 1,
          shopCode: '',
          productId: '',
          recordId: undefined,
          campaignId: undefined,
          malformed: true,
        };
      }
      return {
        rowNumber: index + 1,
        shopCode: fieldValueFromObject(item, shopAliases),
        productId: fieldValueFromObject(item, productAliases),
        recordId: fieldValueFromObject(item, recordAliases),
        campaignId: fieldValueFromObject(item, campaignAliases),
        malformed: false,
      };
    });
}

function normalizeTextCell(value, { identifier = false } = {}) {
  if (value === null || value === undefined) return { text: '' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { text: '', error: 'TAP_CELL_NUMBER_INVALID' };
    }
    if (identifier && !Number.isSafeInteger(value)) {
      return { text: '', error: 'TAP_IDENTIFIER_PRECISION_LOST' };
    }
    return { text: String(value) };
  }
  if (typeof value === 'string') {
    return { text: value.normalize('NFKC').trim() };
  }
  if (typeof value === 'boolean') {
    return { text: String(value) };
  }
  return { text: '', error: 'TAP_CELL_TYPE_INVALID' };
}

function optionalCampaign(value) {
  if (value === null || value === undefined || value === '') return null;
  const checked = normalizeTextCell(value, { identifier: true });
  if (checked.error) {
    throw new WorkbenchUploadValidationError(
      'Campaign ID contains an invalid or precision-lost value',
      checked.error,
    );
  }
  if (!checked.text) return null;
  if (!CAMPAIGN_ID.test(checked.text)) {
    throw new WorkbenchUploadValidationError(
      'Campaign ID must contain 1 to 32 digits',
      'WORKBENCH_TAP_CAMPAIGN_ID_INVALID',
    );
  }
  return checked.text;
}

function commissionRate(value) {
  const numeric = typeof value === 'string' && /^\d+$/u.test(value.trim())
    ? Number(value.trim())
    : value;
  if (
    typeof numeric !== 'number'
    || !Number.isSafeInteger(numeric)
    || numeric < 100
    || numeric > 10_000
  ) {
    throw new WorkbenchUploadValidationError(
      'TAP commission rate must be an integer from 100 to 10000',
      'WORKBENCH_TAP_RATE_INVALID',
    );
  }
  return numeric;
}

export function normalizeTapRows({
  rawRows,
  fields,
  batchId,
  rowLimit = MAX_TAP_ROWS,
}) {
  if (!Array.isArray(rawRows)) {
    throw new WorkbenchUploadValidationError(
      'TAP rows must be an array',
      'WORKBENCH_TAP_ROWS_INVALID',
    );
  }
  if (rawRows.length > rowLimit) {
    throw new WorkbenchUploadValidationError(
      `TAP input exceeds ${rowLimit} rows`,
      'WORKBENCH_TAP_ROW_LIMIT',
      413,
    );
  }
  if (!plainObject(fields)) {
    throw new WorkbenchUploadValidationError(
      'Upload fields must be an object',
      'WORKBENCH_UPLOAD_FIELDS_INVALID',
    );
  }
  const rate = commissionRate(fields.rate ?? fields.creatorCommissionRate);
  const requestedCampaign = optionalCampaign(
    fields.campaignId ?? fields.creatorCampaignId,
  );
  const rows = rawRows.map((raw) => {
    const recordIdText = normalizeTextCell(raw.recordId);
    const defaultRecordId = `upload:${batchId}:row:${raw.rowNumber}`;
    return {
      rowNumber: raw.rowNumber,
      shopCode: '',
      productId: '',
      campaignId: null,
      recordId:
        recordIdText.text && RECORD_ID.test(recordIdText.text)
          ? recordIdText.text
          : defaultRecordId,
      status: 'accepted',
      errorCode: null,
      detail: null,
      requestId: null,
    };
  });

  const distinctCampaigns = new Set();
  for (let index = 0; index < rawRows.length; index += 1) {
    const raw = rawRows[index];
    const row = rows[index];
    if (raw.malformed) {
      row.status = 'blocked';
      row.errorCode = 'TAP_ROW_MALFORMED';
      row.detail = 'Row is not an object';
      continue;
    }
    const shop = normalizeTextCell(raw.shopCode);
    const product = normalizeTextCell(raw.productId, { identifier: true });
    const campaign = normalizeTextCell(raw.campaignId, { identifier: true });
    row.shopCode = shop.text.normalize('NFKC').toUpperCase();
    row.productId = product.text;
    if (shop.error) {
      row.status = 'blocked';
      row.errorCode = shop.error;
      row.detail = 'Shop Code value is invalid';
    } else if (!SHOP_CODE.test(row.shopCode)) {
      row.status = 'blocked';
      row.errorCode = 'TAP_SHOP_CODE_INVALID';
      row.detail = 'Shop Code is missing or invalid';
    } else if (product.error) {
      row.status = 'blocked';
      row.errorCode = product.error;
      row.detail = 'Product ID lost numeric precision or has an invalid type';
    } else if (!PRODUCT_ID.test(row.productId)) {
      row.status = 'blocked';
      row.errorCode = 'TAP_PRODUCT_ID_INVALID';
      row.detail = 'Product ID must contain 1 to 30 digits';
    } else if (campaign.error) {
      row.status = 'blocked';
      row.errorCode = campaign.error;
      row.detail = 'Campaign ID lost numeric precision or has an invalid type';
    } else if (campaign.text) {
      if (!CAMPAIGN_ID.test(campaign.text)) {
        row.status = 'blocked';
        row.errorCode = 'TAP_CAMPAIGN_ID_INVALID';
        row.detail = 'Campaign ID must contain 1 to 32 digits';
      } else {
        row.campaignId = campaign.text;
        distinctCampaigns.add(campaign.text);
      }
    }
  }

  let campaignId = requestedCampaign;
  if (campaignId === null && distinctCampaigns.size === 1) {
    campaignId = [...distinctCampaigns][0];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (row.status !== 'accepted') continue;
      if (row.campaignId !== campaignId) {
        row.status = 'blocked';
        row.errorCode = 'TAP_CAMPAIGN_ID_MISSING';
        row.detail = 'Every row must use the same Campaign ID when one is supplied';
      }
    }
  } else if (campaignId === null && distinctCampaigns.size > 1) {
    for (const row of rows) {
      if (row.status === 'accepted' && row.campaignId) {
        row.status = 'blocked';
        row.errorCode = 'TAP_CAMPAIGN_ID_INCONSISTENT';
        row.detail = 'Select one Campaign ID for the whole upload batch';
      }
    }
  } else if (campaignId !== null) {
    for (const row of rows) {
      if (
        row.status === 'accepted'
        && row.campaignId !== null
        && row.campaignId !== campaignId
      ) {
        row.status = 'blocked';
        row.errorCode = 'TAP_CAMPAIGN_ID_CONFLICT';
        row.detail = 'Row Campaign ID conflicts with the selected Campaign ID';
      }
    }
  }

  const seen = new Set();
  for (const row of rows) {
    if (row.status !== 'accepted') continue;
    const key = `${row.shopCode}:${row.productId}`;
    if (seen.has(key)) {
      row.status = 'blocked';
      row.errorCode = 'TAP_DUPLICATE_ROW';
      row.detail = 'Duplicate Shop Code and Product ID in this file';
    } else {
      seen.add(key);
    }
  }
  return {
    rows,
    validRows: rows.filter((row) => row.status === 'accepted'),
    rate,
    campaignId,
  };
}

function checkedZipEntryPath(rawName) {
  if (
    typeof rawName !== 'string'
    || !rawName
    || rawName.length > 255
    || rawName.includes('\u0000')
  ) {
    throw new WorkbenchUploadValidationError(
      'ZIP entry name is invalid',
      'WORKBENCH_ZIP_ENTRY_INVALID',
    );
  }
  const normalized = rawName.replaceAll('\\', '/');
  if (
    normalized.startsWith('/')
    || /^[A-Za-z]:\//u.test(normalized)
    || normalized.includes('//')
  ) {
    throw new WorkbenchUploadValidationError(
      'ZIP entry path is absolute or ambiguous',
      'WORKBENCH_ZIP_PATH_UNSAFE',
    );
  }
  const directory = normalized.endsWith('/');
  const body = directory ? normalized.slice(0, -1) : normalized;
  const segments = body.split('/');
  if (
    segments.length === 0
    || segments.some((segment) =>
      !segment
      || segment === '.'
      || segment === '..'
      || segment.length > 180)
  ) {
    throw new WorkbenchUploadValidationError(
      'ZIP entry contains an unsafe path segment',
      'WORKBENCH_ZIP_PATH_UNSAFE',
    );
  }
  return { normalized, directory };
}

export function inspectZipEntries(bytes, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxTotalUncompressed = MAX_ZIP_UNCOMPRESSED_BYTES,
  maxEntryUncompressed = MAX_ZIP_ENTRY_BYTES,
} = {}) {
  if (!startsWithZipSignature(bytes)) {
    throw new WorkbenchUploadValidationError(
      'File is not a ZIP package',
      'WORKBENCH_ZIP_INVALID',
    );
  }
  if (bytes.length < 22) {
    throw new WorkbenchUploadValidationError(
      'ZIP package is incomplete',
      'WORKBENCH_ZIP_INVALID',
    );
  }
  let eocd = -1;
  const minimum = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) {
    throw new WorkbenchUploadValidationError(
      'ZIP central directory was not found',
      'WORKBENCH_ZIP_INVALID',
    );
  }
  const diskNumber = bytes.readUInt16LE(eocd + 4);
  const centralDisk = bytes.readUInt16LE(eocd + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocd + 8);
  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  if (
    diskNumber !== 0
    || centralDisk !== 0
    || entriesOnDisk !== totalEntries
    || totalEntries > maxEntries
    || centralOffset + centralSize > bytes.length
  ) {
    throw new WorkbenchUploadValidationError(
      'ZIP package structure exceeds safe limits',
      totalEntries > maxEntries
        ? 'WORKBENCH_ZIP_ENTRY_LIMIT'
        : 'WORKBENCH_ZIP_INVALID',
    );
  }
  const entries = [];
  let offset = centralOffset;
  let totalUncompressed = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new WorkbenchUploadValidationError(
        'ZIP central directory entry is invalid',
        'WORKBENCH_ZIP_INVALID',
      );
    }
    const flags = bytes.readUInt16LE(offset + 8);
    const uncompressed = bytes.readUInt32LE(offset + 24);
    const compressed = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    if (
      uncompressed === 0xffffffff
      || compressed === 0xffffffff
      || offset + 46 + nameLength + extraLength + commentLength > bytes.length
    ) {
      throw new WorkbenchUploadValidationError(
        'ZIP64 or truncated entry is not supported',
        'WORKBENCH_ZIP_INVALID',
      );
    }
    if (
      uncompressed > maxEntryUncompressed
      || totalUncompressed + uncompressed > maxTotalUncompressed
    ) {
      throw new WorkbenchUploadValidationError(
        'ZIP uncompressed content exceeds safe limits',
        'WORKBENCH_ZIP_SIZE_LIMIT',
        413,
      );
    }
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const rawName = nameBytes.toString((flags & 0x0800) ? 'utf8' : 'latin1');
    const checked = checkedZipEntryPath(rawName);
    entries.push({
      name: checked.normalized,
      directory: checked.directory,
      compressedBytes: compressed,
      uncompressedBytes: uncompressed,
    });
    totalUncompressed += uncompressed;
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return {
    entries,
    entryCount: entries.length,
    fileEntryCount: entries.filter((entry) => !entry.directory).length,
    totalUncompressedBytes: totalUncompressed,
  };
}

function listingPackageSummary(bytes) {
  const inspected = inspectZipEntries(bytes);
  const fileEntries = inspected.entries.filter((entry) => !entry.directory);
  const disallowed = fileEntries.filter((entry) => {
    const extension = path.extname(entry.name).toLowerCase();
    return !LISTING_PACKAGE_EXTENSIONS.has(extension);
  });
  if (disallowed.length > 0) {
    throw new WorkbenchUploadValidationError(
      `Listing package contains unsupported files: ${disallowed.slice(0, 3).map((entry) => path.basename(entry.name)).join(', ')}`,
      'WORKBENCH_LISTING_PACKAGE_FILE_TYPE',
    );
  }
  const workbookCount = fileEntries.filter((entry) =>
    ['.xlsx', '.xlsm'].includes(path.extname(entry.name).toLowerCase()))
    .length;
  if (workbookCount !== 1) {
    throw new WorkbenchUploadValidationError(
      'Listing package must contain exactly one XLSX or XLSM workbook',
      'WORKBENCH_LISTING_PACKAGE_WORKBOOK_COUNT',
    );
  }
  return {
    entryCount: inspected.entryCount,
    fileEntryCount: inspected.fileEntryCount,
    workbookCount,
    totalUncompressedBytes: inspected.totalUncompressedBytes,
    entries: fileEntries.slice(0, 100).map((entry) => ({
      name: entry.name,
      bytes: entry.uncompressedBytes,
    })),
  };
}

function safeRowDetail(value) {
  return safeDetail(value);
}

function rowKey(shopCode, productId) {
  return `${String(shopCode ?? '').toUpperCase()}:${String(productId ?? '')}`;
}

function stateToRowStatus(state) {
  if (state === 'queued') return 'queued';
  if (state === 'awaiting_approval') return 'awaiting_approval';
  return 'failed';
}

export class WorkbenchUploadService {
  constructor({
    pool,
    encryptedStore = undefined,
    workflowRequests = null,
    runWorkflow = runExternalWorkflow,
    prepareRequests = prepareTapIntakeRequests,
    authorizedShopCodes = null,
    clock = () => new Date(),
    id = () => crypto.randomUUID(),
    tempRoot = path.join(paths.runtime, 'workbench-uploads'),
    maximumUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    storageChunkBytes = DEFAULT_STORAGE_CHUNK_BYTES,
  } = {}) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Workbench upload service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.encryptedStore = encryptedStore ?? new CoreEncryptedPayloadStore({
      vault: new CoreDpapiCredentialVault(),
      table: 'tool_factory.encrypted_payload',
    });
    this.workflowRequests = workflowRequests
      ?? new WorkflowRequestService({ pool });
    this.runWorkflow = runWorkflow;
    this.prepareRequests = prepareRequests;
    this.authorizedShopCodes = authorizedShopCodes instanceof Set
      ? new Set(authorizedShopCodes)
      : null;
    this.clock = clock;
    this.id = id;
    this.tempRoot = path.resolve(tempRoot);
    if (
      !Number.isSafeInteger(maximumUploadBytes)
      || maximumUploadBytes < 1
      || maximumUploadBytes > DEFAULT_MAX_UPLOAD_BYTES
    ) {
      throw new Error('Workbench upload byte limit invalid');
    }
    if (
      !Number.isSafeInteger(storageChunkBytes)
      || storageChunkBytes < 1
      || storageChunkBytes > 4 * 1024 * 1024
    ) {
      throw new Error('Workbench upload storage chunk size invalid');
    }
    this.maximumUploadBytes = maximumUploadBytes;
    this.storageChunkBytes = storageChunkBytes;
  }

  nowIso() {
    const value = new Date(this.clock());
    if (!Number.isFinite(value.getTime())) {
      throw new Error('Workbench upload clock invalid');
    }
    return value.toISOString();
  }

  async storeOriginal({
    actorMemberId,
    batchId,
    filename,
    mimeType,
    bytes,
    fetchedAt,
  }) {
    const sourceAccountRef = `workbench-upload:${actorMemberId}`;
    const chunks = [];
    for (
      let offset = 0, index = 0;
      offset < bytes.length;
      offset += this.storageChunkBytes, index += 1
    ) {
      const chunk = bytes.subarray(
        offset,
        Math.min(offset + this.storageChunkBytes, bytes.length),
      );
      const envelopeHeader = Buffer.from(
        `WBUP1\n${batchId}\n${index}\n`,
        'utf8',
      );
      const stored = await this.encryptedStore.save(this.pool, {
        sourceDomain: 'tool_audit',
        sourceAccountRef,
        dataset: 'workbench.upload.original',
        operationId: 'workbench.upload.store',
        sourceRef: `${batchId}:chunk:${index}`,
        contentType: 'application/octet-stream',
        fetchedAt,
        bytes: Buffer.concat([envelopeHeader, chunk]),
      });
      chunks.push({
        payloadId: stored.payloadId,
        envelopeHeaderBytes: envelopeHeader.length,
        bytes: chunk.byteLength,
        sha256: sha256Hex(chunk),
      });
    }
    const manifest = {
      schemaVersion: 'workbench-upload-storage.v1',
      kind: 'encrypted_chunks',
      filename,
      mimeType,
      byteSize: bytes.length,
      fileSha256: sha256Hex(bytes),
      chunks,
    };
    const storedManifest = await this.encryptedStore.save(this.pool, {
      sourceDomain: 'tool_audit',
      sourceAccountRef,
      dataset: 'workbench.upload.manifest',
      operationId: 'workbench.upload.store',
      sourceRef: `${batchId}:manifest`,
      contentType: 'application/json',
      fetchedAt,
      bytes: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
    });
    return `encrypted-manifest:${storedManifest.payloadId}`;
  }

  async insertBatch({
    batchId,
    actorMemberId,
    workflowCode,
    filename,
    mimeType,
    byteSize,
    fileSha256,
    storageRef,
    status,
    summary,
    errorCode,
    createdAt,
    completedAt = null,
  }) {
    await this.pool.query(
      `INSERT INTO workbench.upload_batch (
           batch_id, actor_member_id, workflow_code, source_filename,
           mime_type, byte_size, file_sha256, storage_ref, status,
           summary, error_code, created_at, updated_at, completed_at
       )
       VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10::jsonb, $11, $12, $12, $13
       )`,
      [
        batchId,
        actorMemberId,
        workflowCode,
        filename,
        mimeType,
        byteSize,
        fileSha256,
        storageRef,
        status,
        JSON.stringify(summary ?? {}),
        errorCode,
        createdAt,
        completedAt,
      ],
    );
  }

  async finishBatch({
    batchId,
    status,
    summary,
    errorCode,
    updatedAt,
    completedAt,
  }) {
    await this.pool.query(
      `UPDATE workbench.upload_batch
          SET status = $2,
              summary = $3::jsonb,
              error_code = $4,
              updated_at = $5,
              completed_at = $6
        WHERE batch_id = $1`,
      [
        batchId,
        status,
        JSON.stringify(summary ?? {}),
        errorCode,
        updatedAt,
        completedAt,
      ],
    );
  }

  async insertRowResults(batchId, rows, createdAt) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    const payload = rows.map((row) => ({
      row_number: row.rowNumber,
      shop_code: SHOP_CODE.test(row.shopCode ?? '') ? row.shopCode : null,
      status: row.status,
      request_id: row.requestId ?? null,
      error_code: row.errorCode ?? null,
      detail: safeRowDetail(row.detail),
    }));
    await this.pool.query(
      `INSERT INTO workbench.upload_row_result (
           batch_id, row_number, shop_code, status, request_id,
           error_code, detail, created_at
       )
       SELECT $1, item.row_number, item.shop_code, item.status,
              item.request_id::uuid, item.error_code, item.detail,
              $3::timestamptz
         FROM jsonb_to_recordset($2::jsonb) AS item(
             row_number integer,
             shop_code text,
             status text,
             request_id text,
             error_code text,
             detail text
         )
       ON CONFLICT (batch_id, row_number) DO UPDATE SET
         shop_code = EXCLUDED.shop_code,
         status = EXCLUDED.status,
         request_id = EXCLUDED.request_id,
         error_code = EXCLUDED.error_code,
         detail = EXCLUDED.detail,
         created_at = EXCLUDED.created_at`,
      [batchId, JSON.stringify(payload), createdAt],
    );
  }

  async appendAudit({
    actorMemberId,
    action,
    batchId,
    metadata,
    createdAt,
  }) {
    await this.pool.query(
      `INSERT INTO workbench.audit_event (
           actor_member_id, action, target_type, target_id,
           metadata, created_at
       )
       VALUES ($1, $2, 'upload_batch', $3, $4::jsonb, $5)`,
      [
        actorMemberId,
        safeErrorCode(action, 'WORKBENCH_UPLOAD_EVENT'),
        batchId,
        JSON.stringify(metadata ?? {}),
        createdAt,
      ],
    );
  }

  async authorizedShops() {
    if (this.authorizedShopCodes !== null) {
      return new Set(this.authorizedShopCodes);
    }
    const rows = (await this.pool.query(
      `SELECT shop_code
         FROM workflow_platform.shop_authorization_profile
        WHERE credential_status = 'authorized'`,
    )).rows;
    return new Set(rows.map((row) => row.shop_code));
  }

  async parseTapUpload({ extension, bytes }) {
    let rawRows;
    if (extension === '.csv') {
      const text = decodeUtf8(
        bytes,
        'WORKBENCH_TAP_CSV_ENCODING_INVALID',
        'TAP CSV',
      );
      rawRows = rawRowsFromMatrix(parseCsv(text));
    } else if (extension === '.json') {
      const text = decodeUtf8(
        bytes,
        'WORKBENCH_TAP_JSON_ENCODING_INVALID',
        'TAP JSON',
      );
      rawRows = rawRowsFromJson(text);
    } else {
      inspectZipEntries(bytes);
      let matrix;
      try {
        matrix = await readXlsxFile(bytes);
      } catch {
        throw new WorkbenchUploadValidationError(
          'TAP XLSX worksheet could not be parsed',
          'WORKBENCH_TAP_XLSX_INVALID',
        );
      }
      rawRows = rawRowsFromMatrix(matrix);
    }
    return rawRows;
  }

  async runTapPlan({ validRows, batchId, rate, campaignId }) {
    await fs.mkdir(this.tempRoot, { recursive: true });
    const temporary = await fs.mkdtemp(path.join(this.tempRoot, 'tap-upload-'));
    const sourceFile = path.join(temporary, `pids-${batchId}.json`);
    try {
      await fs.writeFile(
        sourceFile,
        `${JSON.stringify({
          schema_version: 'workbench-tap-pids.v1',
          products: validRows.map((row) => ({
            shop_code: row.shopCode,
            product_id: row.productId,
            record_id: row.recordId,
            campaign_id: row.campaignId,
          })),
        }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      );
      const workflowRun = await this.runWorkflow('tap.plan', {
        sourceFile,
        options: {
          creator_commission_rate: rate,
          ...(campaignId ? { campaign_id: campaignId } : {}),
        },
      });
      let resultDocument = workflowRun?.resultDocument;
      if (!resultDocument) {
        if (typeof workflowRun?.resultPath !== 'string') {
          throw new Error('TAP plan result path missing');
        }
        resultDocument = JSON.parse(
          await fs.readFile(workflowRun.resultPath, 'utf8'),
        );
      }
      const authorizedShopCodes = await this.authorizedShops();
      const prepared = this.prepareRequests({
        workflowRun,
        resultDocument,
        authorizedShopCodes,
      });
      if (!plainObject(prepared) || !Array.isArray(prepared.requests)) {
        throw new Error('TAP intake preparation result invalid');
      }
      return { workflowRun, prepared };
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }

  bindPreparedRows(rows, prepared) {
    const byRecordId = new Map(rows.map((row) => [row.recordId, row]));
    const byShopProduct = new Map(rows.map((row) => [
      rowKey(row.shopCode, row.productId),
      row,
    ]));
    const findRow = (item, request = null) => {
      const recordId = item?.record_id
        ?? request?.plan?.sourceRowId
        ?? null;
      if (recordId && byRecordId.has(recordId)) {
        return byRecordId.get(recordId);
      }
      const shopCode = item?.shop_code
        ?? request?.request?.shop_code
        ?? null;
      const productId = item?.product_id
        ?? request?.request?.payload?.product_id
        ?? null;
      return byShopProduct.get(rowKey(shopCode, productId)) ?? null;
    };
    const requestRows = new Map();
    for (const request of prepared.requests) {
      const row = findRow(null, request);
      if (row) requestRows.set(row.rowNumber, request);
    }
    for (const blocked of prepared.blocked ?? []) {
      const row = findRow(blocked);
      if (row && row.status === 'accepted') {
        row.status = 'blocked';
        row.errorCode = safeErrorCode(
          blocked.reason,
          'TAP_PLAN_BLOCKED',
        );
        row.detail = 'TAP planning blocked this row';
      }
    }
    return requestRows;
  }

  summarizeRows(rows, prepared = null, workflowRun = null) {
    const counts = {
      total: rows.length,
      accepted: rows.filter((row) => row.status === 'accepted').length,
      blocked: rows.filter((row) => row.status === 'blocked').length,
      queued: rows.filter((row) => row.status === 'queued').length,
      awaitingApproval: rows.filter((row) =>
        row.status === 'awaiting_approval').length,
      duplicate: rows.filter((row) => row.status === 'duplicate').length,
      failed: rows.filter((row) => row.status === 'failed').length,
    };
    return {
      schemaVersion: 'workbench-upload-summary.v1',
      counts,
      planCandidates: prepared?.requestCount
        ?? prepared?.requests?.length
        ?? 0,
      workflowRunId: workflowRun?.runId ?? null,
      ruleVersion: workflowRun?.ruleVersion ?? null,
      externalWrites: 0,
    };
  }

  publicRows(rows) {
    return rows.slice(0, 200).map((row) => ({
      rowNumber: row.rowNumber,
      shopCode: row.shopCode || null,
      productId: row.productId || null,
      status: row.status,
      errorCode: row.errorCode,
      detail: row.detail,
      requestId: row.requestId,
    }));
  }

  async executeTapRows({
    rows,
    requestRows,
    actorMemberId,
    predecessorRequestId = null,
  }) {
    const createdRequests = [];
    for (const row of rows) {
      if (row.status === 'blocked') continue;
      const item = requestRows.get(row.rowNumber);
      if (!item) {
        row.status = 'blocked';
        row.errorCode = 'TAP_PLAN_NOT_CREATED';
        row.detail = 'No exact TAP plan was created for this row';
        continue;
      }
      try {
        const created = await this.workflowRequests.createRequest({
          request: item.request,
          actorId: actorMemberId,
          plan: item.plan,
          predecessorRequestId:
            createdRequests.length === 0 ? predecessorRequestId : null,
        });
        let state = created.state;
        if (created.duplicate) {
          const current = (await this.pool.query(
            `SELECT state
               FROM workflow_platform.request
              WHERE request_id = $1`,
            [created.requestId],
          )).rows[0];
          state = current?.state ?? null;
        } else if (state === 'draft') {
          state = (await this.workflowRequests.submitRequest({
            requestId: created.requestId,
            actorId: actorMemberId,
          })).state;
        }
        row.requestId = created.requestId;
        if (created.duplicate) {
          row.status = 'duplicate';
          row.detail = `Existing request state: ${state ?? 'unknown'}`;
        } else {
          row.status = stateToRowStatus(state);
          if (row.status === 'failed') {
            row.errorCode = 'TAP_REQUEST_STATE_UNEXPECTED';
            row.detail = `Unexpected request state: ${state ?? 'null'}`;
          }
        }
        createdRequests.push({
          rowNumber: row.rowNumber,
          shopCode: row.shopCode,
          productId: row.productId,
          requestId: created.requestId,
          duplicate: Boolean(created.duplicate),
          state,
        });
      } catch (error) {
        row.status = 'failed';
        row.errorCode = safeErrorCode(
          error?.code,
          'TAP_REQUEST_CREATE_FAILED',
        );
        row.detail = safeDetail(error?.message ?? 'TAP request creation failed');
      }
    }
    return createdRequests;
  }

  uploadStatusFromRows(rows, dryRun) {
    const counts = {
      accepted: rows.filter((row) => row.status === 'accepted').length,
      blocked: rows.filter((row) => row.status === 'blocked').length,
      queued: rows.filter((row) => row.status === 'queued').length,
      awaiting: rows.filter((row) => row.status === 'awaiting_approval').length,
      duplicate: rows.filter((row) => row.status === 'duplicate').length,
      failed: rows.filter((row) => row.status === 'failed').length,
    };
    if (dryRun) {
      return counts.accepted > 0 ? 'preview_ready' : 'blocked';
    }
    const progressed = counts.queued
      + counts.awaiting
      + counts.duplicate;
    if (progressed === 0) {
      return counts.failed > 0 ? 'failed' : 'blocked';
    }
    if (counts.blocked + counts.failed > 0) return 'partial';
    if (counts.queued > 0 && counts.awaiting === 0) return 'queued';
    if (counts.awaiting > 0 && counts.queued === 0) {
      return 'awaiting_approval';
    }
    if (counts.duplicate === progressed) return 'succeeded';
    return 'partial';
  }

  async upload({
    actorMemberId,
    workflowCode,
    filename,
    mimeType,
    bytes,
    fields = {},
    dryRun = true,
    predecessorRequestId = null,
  }) {
    const dryRunMode = dryRun === true;
    if (typeof actorMemberId !== 'string' || !UUID.test(actorMemberId)) {
      throw new WorkbenchUploadValidationError(
        'actorMemberId must be a UUID',
        'WORKBENCH_UPLOAD_ACTOR_INVALID',
        401,
      );
    }
    if (!SUPPORTED_WORKFLOWS.has(workflowCode)) {
      throw new WorkbenchUploadValidationError(
        'Upload workflow is not supported',
        'WORKBENCH_UPLOAD_WORKFLOW_INVALID',
      );
    }
    if (!plainObject(fields)) {
      throw new WorkbenchUploadValidationError(
        'Upload fields must be an object',
        'WORKBENCH_UPLOAD_FIELDS_INVALID',
      );
    }
    const predecessor = predecessorRequestId
      ?? fields.predecessorRequestId
      ?? null;
    if (predecessor !== null && !UUID.test(String(predecessor))) {
      throw new WorkbenchUploadValidationError(
        'predecessorRequestId must be a UUID',
        'WORKBENCH_UPLOAD_PREDECESSOR_INVALID',
      );
    }
    const envelope = validateFileEnvelope({
      workflowCode,
      filename,
      mimeType,
      bytes,
      maximumBytes: this.maximumUploadBytes,
    });
    const batchId = this.id();
    if (typeof batchId !== 'string' || !UUID.test(batchId)) {
      throw new Error('Workbench upload batch id invalid');
    }
    const fileSha256 = sha256Hex(envelope.bytes);
    const createdAt = this.nowIso();
    let storageRef = null;
    try {
      storageRef = await this.storeOriginal({
        actorMemberId,
        batchId,
        filename: envelope.filename,
        mimeType: envelope.mimeType,
        bytes: envelope.bytes,
        fetchedAt: createdAt,
      });
      await this.insertBatch({
        batchId,
        actorMemberId,
        workflowCode,
        filename: envelope.filename,
        mimeType: envelope.mimeType,
        byteSize: envelope.bytes.length,
        fileSha256,
        storageRef,
        status: 'validating',
        summary: {},
        errorCode: null,
        createdAt,
      });
    } catch (error) {
      const code = safeErrorCode(error?.code, 'WORKBENCH_UPLOAD_STORAGE_FAILED');
      if (!storageRef) {
        try {
          await this.insertBatch({
            batchId,
            actorMemberId,
            workflowCode,
            filename: envelope.filename,
            mimeType: envelope.mimeType,
            byteSize: envelope.bytes.length,
            fileSha256,
            storageRef: null,
            status: 'failed',
            summary: {},
            errorCode: code,
            createdAt,
            completedAt: createdAt,
          });
        } catch {
          // Preserve the original storage failure.
        }
      }
      throw error;
    }

    const baseResponse = {
      batchId,
      workflowCode,
      sourceFilename: envelope.filename,
      mimeType: envelope.mimeType,
      byteSize: envelope.bytes.length,
      fileSha256,
      dryRun: dryRunMode,
      predecessorRequestId: predecessor,
      externalWrites: 0,
    };

    if (workflowCode === 'auto_listing') {
      try {
        const listingPackage = listingPackageSummary(envelope.bytes);
        const summary = {
          schemaVersion: 'workbench-upload-summary.v1',
          listingPackage,
          phase: 'package_validated_intake_disabled',
        };
        const finishedAt = this.nowIso();
        await this.finishBatch({
          batchId,
          status: 'blocked',
          summary,
          errorCode: 'LISTING_PACKAGE_INTAKE_NOT_ENABLED',
          updatedAt: finishedAt,
          completedAt: finishedAt,
        });
        await this.appendAudit({
          actorMemberId,
          action: 'WORKBENCH_UPLOAD_BLOCKED',
          batchId,
          metadata: {
            workflowCode,
            errorCode: 'LISTING_PACKAGE_INTAKE_NOT_ENABLED',
            fileSha256,
          },
          createdAt: finishedAt,
        });
        return {
          ...baseResponse,
          ok: false,
          status: 'blocked',
          errorCode: 'LISTING_PACKAGE_INTAKE_NOT_ENABLED',
          message: 'Listing package validated, but listing intake is not enabled in this phase',
          rows: [],
          requests: [],
          summary,
        };
      } catch (error) {
        const code = safeErrorCode(
          error?.code,
          'LISTING_PACKAGE_INVALID',
        );
        const finishedAt = this.nowIso();
        await this.finishBatch({
          batchId,
          status: 'blocked',
          summary: {},
          errorCode: code,
          updatedAt: finishedAt,
          completedAt: finishedAt,
        });
        await this.appendAudit({
          actorMemberId,
          action: 'WORKBENCH_UPLOAD_BLOCKED',
          batchId,
          metadata: { workflowCode, errorCode: code, fileSha256 },
          createdAt: finishedAt,
        });
        return {
          ...baseResponse,
          ok: false,
          status: 'blocked',
          errorCode: code,
          message: safeDetail(error?.message ?? 'Listing package is invalid'),
          rows: [],
          requests: [],
          summary: { schemaVersion: 'workbench-upload-summary.v1' },
        };
      }
    }

    let parsedRows;
    try {
      const rawRows = await this.parseTapUpload({
        extension: envelope.extension,
        bytes: envelope.bytes,
      });
      parsedRows = normalizeTapRows({ rawRows, fields, batchId });
    } catch (error) {
      const code = safeErrorCode(
        error?.code,
        'WORKBENCH_TAP_PARSE_FAILED',
      );
      const summary = {
        schemaVersion: 'workbench-upload-summary.v1',
        counts: {
          total: 0,
          accepted: 0,
          blocked: 0,
          queued: 0,
          awaitingApproval: 0,
          duplicate: 0,
          failed: 0,
        },
        error: safeDetail(error?.message ?? 'TAP upload parse failed'),
        externalWrites: 0,
      };
      const finishedAt = this.nowIso();
      await this.finishBatch({
        batchId,
        status: 'blocked',
        summary,
        errorCode: code,
        updatedAt: finishedAt,
        completedAt: finishedAt,
      });
      await this.appendAudit({
        actorMemberId,
        action: 'WORKBENCH_UPLOAD_BLOCKED',
        batchId,
        metadata: { workflowCode, errorCode: code, fileSha256 },
        createdAt: finishedAt,
      });
      return {
        ...baseResponse,
        ok: false,
        status: 'blocked',
        errorCode: code,
        message: safeDetail(error?.message ?? 'TAP upload parse failed'),
        rows: [],
        requests: [],
        summary,
      };
    }

    const { rows, validRows, rate, campaignId } = parsedRows;
    if (validRows.length === 0) {
      const summary = this.summarizeRows(rows);
      const finishedAt = this.nowIso();
      await this.insertRowResults(batchId, rows, finishedAt);
      await this.finishBatch({
        batchId,
        status: 'blocked',
        summary,
        errorCode: 'TAP_NO_VALID_ROWS',
        updatedAt: finishedAt,
        completedAt: finishedAt,
      });
      await this.appendAudit({
        actorMemberId,
        action: 'WORKBENCH_UPLOAD_BLOCKED',
        batchId,
        metadata: {
          workflowCode,
          errorCode: 'TAP_NO_VALID_ROWS',
          counts: summary.counts,
          fileSha256,
        },
        createdAt: finishedAt,
      });
      return {
        ...baseResponse,
        ok: false,
        status: 'blocked',
        errorCode: 'TAP_NO_VALID_ROWS',
        message: 'No valid TAP rows were found',
        rows: this.publicRows(rows),
        requests: [],
        summary,
      };
    }

    try {
      const { workflowRun, prepared } = await this.runTapPlan({
        validRows,
        batchId,
        rate,
        campaignId,
      });
      const requestRows = this.bindPreparedRows(rows, prepared);
      let createdRequests = [];
      if (dryRunMode) {
        for (const row of rows) {
          if (row.status !== 'accepted') continue;
          if (!requestRows.has(row.rowNumber)) {
            row.status = 'blocked';
            row.errorCode = 'TAP_PLAN_NOT_CREATED';
            row.detail = 'No exact TAP plan was created for this row';
          }
        }
      } else {
        createdRequests = await this.executeTapRows({
          rows,
          requestRows,
          actorMemberId,
          predecessorRequestId: predecessor,
        });
      }
      const summary = this.summarizeRows(rows, prepared, workflowRun);
      const status = this.uploadStatusFromRows(rows, dryRunMode);
      const completed = rows.every((row) =>
        ['blocked', 'failed'].includes(row.status));
      const errorCode = status === 'blocked'
        ? 'TAP_PLAN_BLOCKED'
        : status === 'failed'
          ? 'TAP_REQUESTS_FAILED'
          : null;
      const finishedAt = this.nowIso();
      await this.insertRowResults(batchId, rows, finishedAt);
      await this.finishBatch({
        batchId,
        status,
        summary,
        errorCode,
        updatedAt: finishedAt,
        completedAt: completed ? finishedAt : null,
      });
      await this.appendAudit({
        actorMemberId,
        action: `WORKBENCH_UPLOAD_${status.toUpperCase()}`,
        batchId,
        metadata: {
          workflowCode,
          counts: summary.counts,
          planCandidates: summary.planCandidates,
          fileSha256,
        },
        createdAt: finishedAt,
      });
      return {
        ...baseResponse,
        ok: !['blocked', 'failed'].includes(status),
        status,
        errorCode,
        message: errorCode
          ? 'TAP upload contains blocked or failed rows'
          : null,
        rows: this.publicRows(rows),
        requests: createdRequests,
        summary,
      };
    } catch (error) {
      const code = safeErrorCode(
        error?.code,
        'TAP_PLAN_PREPARATION_FAILED',
      );
      for (const row of rows) {
        if (row.status === 'accepted') {
          row.status = 'failed';
          row.errorCode = code;
          row.detail = 'TAP planning failed';
        }
      }
      const summary = this.summarizeRows(rows);
      const finishedAt = this.nowIso();
      await this.insertRowResults(batchId, rows, finishedAt);
      await this.finishBatch({
        batchId,
        status: 'failed',
        summary,
        errorCode: code,
        updatedAt: finishedAt,
        completedAt: finishedAt,
      });
      await this.appendAudit({
        actorMemberId,
        action: 'WORKBENCH_UPLOAD_FAILED',
        batchId,
        metadata: {
          workflowCode,
          errorCode: code,
          counts: summary.counts,
          fileSha256,
        },
        createdAt: finishedAt,
      });
      return {
        ...baseResponse,
        ok: false,
        status: 'failed',
        errorCode: code,
        message: safeDetail(error?.message ?? 'TAP planning failed'),
        rows: this.publicRows(rows),
        requests: [],
        summary,
      };
    }
  }
}
