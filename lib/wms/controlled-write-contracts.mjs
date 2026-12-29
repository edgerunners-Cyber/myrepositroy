import fs from 'node:fs';
import path from 'node:path';

import { projectRoot } from '../runtime.mjs';
import { stableHash } from '../wms-provider-contract.mjs';

const RESPONSE_PLACEHOLDER = /^\$\{response:(#[^}]+)\}$/;
const CODED_SCHEMA_TYPES = new Set([
  'array',
  'boolean',
  'integer',
  'null',
  'number',
  'object',
  'string',
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function typeMatches(value, expected) {
  const actual = jsonType(value);
  return expected === actual || (expected === 'number' && actual === 'integer');
}

function resolveSchema(schema, defs) {
  if (!schema?.$ref) return schema;
  const prefix = '#/$defs/';
  if (!schema.$ref.startsWith(prefix)) {
    throw codedError(
      'WMS_WRITE_CONTRACT_INVALID',
      'Write contract local ref invalid',
    );
  }
  const name = schema.$ref.slice(prefix.length);
  if (!Object.hasOwn(defs, name)) {
    throw codedError(
      'WMS_WRITE_CONTRACT_INVALID',
      `Write contract ref missing: ${name}`,
    );
  }
  return defs[name];
}

function placeholderPointer(value) {
  if (typeof value !== 'string') return null;
  const match = RESPONSE_PLACEHOLDER.exec(value);
  if (!match) return null;
  if (!match[1].startsWith('#/')) {
    throw codedError(
      'WMS_WRITE_READBACK_PARAM_INVALID',
      'Readback response pointer invalid',
    );
  }
  return match[1];
}

export function validateWriteSchema(
  value,
  schema,
  {
    defs = {},
    allowResponsePlaceholders = false,
    code = 'WMS_WRITE_ARGUMENT_SCHEMA_INVALID',
    pathName = 'arguments',
  } = {},
) {
  const resolved = resolveSchema(schema, defs);
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
    throw codedError(code, `${pathName}: schema invalid`);
  }
  if (allowResponsePlaceholders && placeholderPointer(value)) return;
  if (Object.hasOwn(resolved, 'const') && value !== resolved.const) {
    throw codedError(code, `${pathName}: const mismatch`);
  }
  if (
    Array.isArray(resolved.enum)
    && !resolved.enum.some((item) => Object.is(item, value))
  ) {
    throw codedError(code, `${pathName}: enum mismatch`);
  }
  if (resolved.type !== undefined) {
    const expected = Array.isArray(resolved.type)
      ? resolved.type
      : [resolved.type];
    if (expected.some((item) => !CODED_SCHEMA_TYPES.has(item))) {
      throw codedError(code, `${pathName}: schema type unsupported`);
    }
    if (!expected.some((item) => typeMatches(value, item))) {
      throw codedError(code, `${pathName}: type mismatch`);
    }
  }
  if (typeof value === 'string') {
    if (
      Number.isSafeInteger(resolved.minLength)
      && value.length < resolved.minLength
    ) {
      throw codedError(code, `${pathName}: string too short`);
    }
    if (
      Number.isSafeInteger(resolved.maxLength)
      && value.length > resolved.maxLength
    ) {
      throw codedError(code, `${pathName}: string too long`);
    }
    if (typeof resolved.pattern === 'string') {
      let pattern;
      try {
        pattern = new RegExp(resolved.pattern);
      } catch {
        throw codedError(code, `${pathName}: schema pattern invalid`);
      }
      if (!pattern.test(value)) {
        throw codedError(code, `${pathName}: pattern mismatch`);
      }
    }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw codedError(code, `${pathName}: number invalid`);
    }
    if (typeof resolved.minimum === 'number' && value < resolved.minimum) {
      throw codedError(code, `${pathName}: number below minimum`);
    }
    if (typeof resolved.maximum === 'number' && value > resolved.maximum) {
      throw codedError(code, `${pathName}: number above maximum`);
    }
  }
  if (Array.isArray(value)) {
    if (
      Number.isSafeInteger(resolved.minItems)
      && value.length < resolved.minItems
    ) {
      throw codedError(code, `${pathName}: array too short`);
    }
    if (
      Number.isSafeInteger(resolved.maxItems)
      && value.length > resolved.maxItems
    ) {
      throw codedError(code, `${pathName}: array too long`);
    }
    if (resolved.items) {
      value.forEach((item, index) => validateWriteSchema(item, resolved.items, {
        defs,
        allowResponsePlaceholders,
        code,
        pathName: `${pathName}[${index}]`,
      }));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (
      Number.isSafeInteger(resolved.minProperties)
      && Object.keys(value).length < resolved.minProperties
    ) {
      throw codedError(code, `${pathName}: object too small`);
    }
    for (const required of resolved.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        throw codedError(code, `${pathName}.${required}: required`);
      }
    }
    const properties = resolved.properties ?? {};
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        validateWriteSchema(child, properties[key], {
          defs,
          allowResponsePlaceholders,
          code,
          pathName: `${pathName}.${key}`,
        });
      } else if (resolved.additionalProperties === false) {
        throw codedError(code, `${pathName}.${key}: additional property`);
      } else if (
        resolved.additionalProperties
        && typeof resolved.additionalProperties === 'object'
      ) {
        validateWriteSchema(child, resolved.additionalProperties, {
          defs,
          allowResponsePlaceholders,
          code,
          pathName: `${pathName}.${key}`,
        });
      }
    }
  }
}

export function defaultMiaoshouWriteContractsPath() {
  return path.join(
    projectRoot,
    'config',
    'wms',
    'write-capabilities',
    'miaoshou_erp-contracts.json',
  );
}

export function loadWriteCapabilityContracts(
  contractsPath = defaultMiaoshouWriteContractsPath(),
) {
  return JSON.parse(fs.readFileSync(contractsPath, 'utf8'));
}

export function writeContractSha256(contracts) {
  const {
    catalogSha256: _catalogSha256,
    ...reviewed
  } = contracts;
  return stableHash(reviewed);
}

export function validateWriteCapabilityContracts(
  catalog,
  contracts,
  { allowedReadTools = [] } = {},
) {
  const errors = [];
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    return ['catalog object required'];
  }
  if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) {
    return ['contracts object required'];
  }
  if (contracts.schemaVersion !== 1) errors.push('contracts schemaVersion invalid');
  if (contracts.providerCode !== 'miaoshou_erp') {
    errors.push('contracts providerCode invalid');
  }
  if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(contracts.contractVersion ?? '')) {
    errors.push('contracts contractVersion invalid');
  }
  if (contracts.reviewState !== 'reviewed') {
    errors.push('contracts reviewState invalid');
  }
  if (!contracts.reviewedAt || Number.isNaN(Date.parse(contracts.reviewedAt))) {
    errors.push('contracts reviewedAt invalid');
  }
  if (contracts.catalogSha256 !== undefined) {
    try {
      if (writeContractSha256(contracts) !== contracts.catalogSha256) {
        errors.push('contracts catalogSha256 mismatch');
      }
    } catch {
      errors.push('contracts catalogSha256 invalid');
    }
  }
  if (
    catalog.writeContractVersion !== contracts.contractVersion
    || catalog.writeContractSha256 !== contracts.catalogSha256
  ) {
    errors.push('catalog write contract pin invalid');
  }
  const allowed = new Set(allowedReadTools);
  const entries = contracts.capabilities;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    errors.push('contracts capabilities invalid');
    return errors;
  }
  const capabilityIds = new Set(
    Array.isArray(catalog.capabilities)
      ? catalog.capabilities.map((item) => item.id)
      : [],
  );
  for (const capabilityId of capabilityIds) {
    const capability = catalog.capabilities.find(
      (item) => item.id === capabilityId,
    );
    const contract = entries[capabilityId];
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
      errors.push(`${capabilityId}: contract missing`);
      continue;
    }
    if (contract.toolName !== capability.toolName) {
      errors.push(`${capabilityId}: toolName mismatch`);
    }
    if (
      capability.contractVersion !== contracts.contractVersion
      || contract.contractVersion !== contracts.contractVersion
    ) {
      errors.push(`${capabilityId}: contractVersion mismatch`);
    }
    if (contract.reviewState !== 'reviewed') {
      errors.push(`${capabilityId}: not reviewed`);
    }
    if (
      !contract.argumentSchema
      || (
        contract.argumentSchema.type !== 'object'
        && !contract.argumentSchema.$ref
      )
    ) {
      errors.push(`${capabilityId}: argumentSchema invalid`);
    }
    const readback = contract.readback;
    if (
      !readback
      || typeof readback.toolName !== 'string'
      || !allowed.has(readback.toolName)
    ) {
      errors.push(`${capabilityId}: readback tool not allowlisted`);
    } else {
      if (
        !readback.paramsSchema
        || (
          readback.paramsSchema.type !== 'object'
          && !readback.paramsSchema.$ref
        )
      ) {
        errors.push(`${capabilityId}: readback paramsSchema invalid`);
      }
      if (
        !Array.isArray(readback.pointerPatterns)
        || readback.pointerPatterns.length === 0
      ) {
        errors.push(`${capabilityId}: readback pointerPatterns invalid`);
      } else {
        for (const pattern of readback.pointerPatterns) {
          try {
            new RegExp(pattern);
          } catch {
            errors.push(`${capabilityId}: readback pointer pattern invalid`);
          }
        }
      }
      if (typeof readback.examplePointer !== 'string') {
        errors.push(`${capabilityId}: readback examplePointer invalid`);
      }
      if (!Object.hasOwn(readback, 'exampleExpected')) {
        errors.push(`${capabilityId}: readback exampleExpected invalid`);
      }
    }
  }
  for (const capabilityId of Object.keys(entries)) {
    if (!capabilityIds.has(capabilityId)) {
      errors.push(`${capabilityId}: contract has no catalog capability`);
    }
  }
  return errors;
}

export function reviewedCapabilityContract({
  catalog,
  contracts,
  capabilityId,
  capabilityVersion,
  toolName,
}) {
  const capability = catalog?.capabilities?.find(
    (item) => item.id === capabilityId && item.toolName === toolName,
  );
  if (!capability) {
    throw codedError('WMS_WRITE_CAPABILITY_NOT_FOUND', 'capability not found');
  }
  if (capability.state !== 'enabled') {
    throw codedError(
      'WMS_WRITE_CAPABILITY_DISABLED',
      'write capability is not enabled',
    );
  }
  const contract = contracts?.capabilities?.[capabilityId];
  if (
    !contract
    || contracts.reviewState !== 'reviewed'
    || contracts.providerCode !== 'miaoshou_erp'
    || contract.reviewState !== 'reviewed'
    || contract.toolName !== toolName
    || contract.contractVersion !== contracts.contractVersion
    || capability.contractVersion !== contracts.contractVersion
    || (
      capabilityVersion !== undefined
      && capabilityVersion !== contract.contractVersion
    )
    || (
      catalog.writeContractVersion !== contracts.contractVersion
      || catalog.writeContractSha256 !== contracts.catalogSha256
    )
  ) {
    throw codedError(
      'WMS_WRITE_CAPABILITY_NOT_REVIEWED',
      'reviewed capability contract version required',
    );
  }
  return { capability, contract };
}

export function validateControlledWriteArguments({
  arguments: writeArguments,
  contract,
  contracts,
}) {
  validateWriteSchema(writeArguments, contract.argumentSchema, {
    defs: contracts.$defs,
    code: 'WMS_WRITE_ARGUMENT_SCHEMA_INVALID',
    pathName: 'arguments',
  });
}

export function validateControlledWriteReadback({
  readback,
  contract,
  contracts,
  allowedReadTools,
}) {
  const spec = contract.readback;
  if (!allowedReadTools.has(readback.toolName) || readback.toolName !== spec.toolName) {
    throw codedError(
      'WMS_WRITE_READBACK_TOOL_NOT_ALLOWED',
      'readback tool does not match reviewed capability contract',
    );
  }
  validateWriteSchema(readback.params, spec.paramsSchema, {
    defs: contracts.$defs,
    allowResponsePlaceholders: true,
    code: 'WMS_WRITE_READBACK_PARAMS_INVALID',
    pathName: 'readback.params',
  });
  if (!spec.pointerPatterns.some((pattern) => new RegExp(pattern).test(readback.pointer))) {
    throw codedError(
      'WMS_WRITE_READBACK_POINTER_INVALID',
      'readback pointer not allowed by reviewed contract',
    );
  }
  if (readback.expected === null || readback.expected === undefined) {
    throw codedError(
      'WMS_WRITE_READBACK_EXPECTED_INVALID',
      'readback expected value required',
    );
  }
}
