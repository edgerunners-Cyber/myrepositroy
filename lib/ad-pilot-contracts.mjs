import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
});
addFormats(ajv);
const compiledContracts = new Map();

export function readJson(projectRoot, relativePath) {
  const filePath = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path must stay inside project root: ${relativePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function compileContract(projectRoot, schemaPath) {
  const cached = compiledContracts.get(schemaPath);
  if (cached) {
    return cached;
  }
  const validate = ajv.compile(readJson(projectRoot, schemaPath));
  compiledContracts.set(schemaPath, validate);
  return validate;
}

export function validateWithContract(projectRoot, schemaPath, data) {
  const validate = compileContract(projectRoot, schemaPath);
  const valid = validate(data);
  return {
    valid: Boolean(valid),
    errors: valid
      ? []
      : (validate.errors || []).map((error) => ({
          instance_path: error.instancePath || '/',
          keyword: error.keyword,
          message: error.message || 'schema validation failed',
          params: error.params,
        })),
  };
}
