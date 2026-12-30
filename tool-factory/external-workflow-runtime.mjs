import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { platformRoot, projectRoot } from '../lib/runtime.mjs';
import { WORKFLOW_CATALOG } from './workflow-catalog.mjs';

const execFileAsync = promisify(execFile);
const MAXIMUM_INPUT_BYTES = 100 * 1024 * 1024;
const MAXIMUM_RESULT_BYTES = 16 * 1024 * 1024;
const LEGACY_IMPORT_ROOT = path.resolve(
  projectRoot,
  '..',
  'tiktok-shop-workflow-imports',
);
const LEGACY_RULE_MANIFEST_PATH = path.join(
  projectRoot,
  'config',
  'workflow-platform',
  'legacy-rule-sources.json',
);
const FORBIDDEN_RESULT_KEY =
  /^(?:access_?token|refresh_?token|token|app_?secret|customer_?secret|secret|password|cookie|authorization|credential|credentials)$/i;

export const EXTERNAL_WORKFLOW_MUTATION_BOUNDARY = Object.freeze({
  externalWrites: 0,
  executionAuthority: 'none',
  credentialsAllowed: false,
  arbitraryCommandAllowed: false,
  networkRequired: false,
});

export const EXTERNAL_WORKFLOW_COMMANDS = Object.freeze({
  'listing.plan': Object.freeze({
    workflowCode: 'auto_listing',
    bridgeFile: 'tool-factory/bridges/listing_plan.py',
    allowedExtensions: Object.freeze(['.xlsx', '.xlsm']),
    timeoutMs: 180_000,
  }),
  'tap.plan': Object.freeze({
    workflowCode: 'tap_link_export',
    bridgeFile: 'tool-factory/bridges/tap_plan.py',
    allowedExtensions: Object.freeze(['.json', '.txt']),
    timeoutMs: 60_000,
  }),
  'listing.payload': Object.freeze({
    workflowCode: 'auto_listing',
    bridgeFile: 'tool-factory/bridges/listing_payload.py',
    allowedExtensions: Object.freeze(['.json']),
    timeoutMs: 120_000,
  }),
});

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function sha256File(target) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(target);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function safeBaseName(value) {
  const name = path.basename(value);
  if (
    !name
    || name.length > 180
    || name === '.'
    || name === '..'
    || /[\u0000-\u001f<>:"/\\|?*]/.test(name)
  ) {
    throw new Error('External workflow input filename invalid');
  }
  return name;
}

export function assertRequirementTablePath(
  sourceFile,
  { legacyImportRoot = LEGACY_IMPORT_ROOT } = {},
) {
  const source = path.resolve(String(sourceFile ?? ''));
  const bundledRoot = path.resolve(legacyImportRoot);
  if (
    source === bundledRoot
    || source.startsWith(`${bundledRoot}${path.sep}`)
  ) {
    const error = new Error(
      'Bundled workflow samples are not business requirement tables',
    );
    error.code = 'BUNDLED_SAMPLE_NOT_REQUIREMENT';
    throw error;
  }
  return source;
}

function checkedWorkflow(command) {
  const definition = EXTERNAL_WORKFLOW_COMMANDS[command];
  if (!definition) {
    throw new Error(`External workflow command not registered: ${command}`);
  }
  const workflow = WORKFLOW_CATALOG.workflows.find(
    (candidate) => candidate.workflow_code === definition.workflowCode,
  );
  if (!workflow) {
    throw new Error(`External workflow manifest not found: ${definition.workflowCode}`);
  }
  return { definition, workflow };
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (plainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function verifyLegacyWorkflowRules(
  workflowCode,
  {
    packageRoot,
    manifestPath = LEGACY_RULE_MANIFEST_PATH,
  },
) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const workflow = manifest?.workflows?.[workflowCode];
  if (
    manifest?.schema_version !== 'legacy-workflow-rule-lock.v1'
    || !plainObject(workflow)
    || typeof workflow.rule_version !== 'string'
    || !Array.isArray(workflow.files)
    || workflow.files.length === 0
  ) {
    throw new Error('Legacy workflow rule lock manifest invalid');
  }
  const resolvedPackageRoot = path.resolve(packageRoot);
  const verifiedFiles = [];
  for (const file of workflow.files) {
    if (
      !plainObject(file)
      || typeof file.path !== 'string'
      || path.isAbsolute(file.path)
      || path.basename(file.path) !== file.path
      || !Number.isSafeInteger(file.bytes)
      || file.bytes < 1
      || typeof file.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(file.sha256)
    ) {
      throw new Error('Legacy workflow rule lock file entry invalid');
    }
    const target = path.join(resolvedPackageRoot, file.path);
    const stat = await fsp.lstat(target);
    if (
      stat.isSymbolicLink()
      || !stat.isFile()
      || stat.size !== file.bytes
      || (await sha256File(target)) !== file.sha256
    ) {
      const error = new Error(
        `Legacy workflow rules changed without version: ${workflowCode}:${file.path}`,
      );
      error.code = 'LEGACY_WORKFLOW_RULES_CHANGED';
      throw error;
    }
    verifiedFiles.push({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
    });
  }
  return {
    ok: true,
    workflowCode,
    ruleVersion: workflow.rule_version,
    rulesSha256: sha256Bytes(Buffer.from(canonicalJson(verifiedFiles), 'utf8')),
  };
}

function assertNoSensitiveKeys(value, location = 'result') {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertNoSensitiveKeys(child, `${location}[${index}]`);
    });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_RESULT_KEY.test(key)) {
      throw new Error(`External workflow result contains forbidden field: ${location}.${key}`);
    }
    assertNoSensitiveKeys(child, `${location}.${key}`);
  }
}

function commandEnvironment(jobRoot) {
  const temp = path.join(jobRoot, 'tmp');
  return {
    PATH: process.env.PATH ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    WINDIR: process.env.WINDIR ?? '',
    TEMP: temp,
    TMP: temp,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    TIKTOK_SHOP_EXTERNAL_SANDBOX: '1',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '',
  };
}

function resolveExternalPackage(workflow, overrideRoot = null) {
  if (overrideRoot) return path.resolve(overrideRoot);
  const projectsRoot = path.resolve(projectRoot, '..');
  const resolved = path.resolve(projectsRoot, workflow.source_project_ref);
  if (!resolved.startsWith(`${projectsRoot}${path.sep}`)) {
    throw new Error('External workflow package escaped canonical projects root');
  }
  return resolved;
}

export function resolveExternalPython({
  environment = process.env,
  platformHome = platformRoot,
} = {}) {
  const candidates = [];
  const configured = environment.TIKTOK_SHOP_EXTERNAL_PYTHON;
  if (typeof configured === 'string' && configured.trim()) {
    candidates.push(path.resolve(configured.trim()));
  }
  candidates.push(
    path.join(platformHome, 'tools', 'python', 'python.exe'),
    path.join(platformHome, 'tools', 'python312', 'python.exe'),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return 'python';
}

export function validateExternalWorkflowResult(result, {
  command,
  workflowCode,
  inputSha256,
}) {
  if (
    !plainObject(result)
    || result.schema_version !== 'external-workflow-result.v1'
    || result.command !== command
    || result.workflow_code !== workflowCode
    || typeof result.ok !== 'boolean'
    || result.external_writes !== 0
    || result.execution_authority !== 'none'
    || result.input_sha256 !== inputSha256
    || typeof result.stage !== 'string'
    || result.stage.length > 120
    || !plainObject(result.summary)
    || typeof result.generated_at !== 'string'
    || !Number.isFinite(Date.parse(result.generated_at))
  ) {
    throw new Error('External workflow result envelope invalid');
  }
  assertNoSensitiveKeys(result);
  return result;
}

export async function runExternalWorkflow(command, {
  sourceFile,
  options = {},
  runtimeRoot = path.join(platformRoot, 'workflow-runs'),
  workflowPackageRoot = null,
  commandConfig = null,
  runner = execFileAsync,
  clock = () => new Date(),
  id = () => crypto.randomUUID(),
  executable = null,
  ruleVerifier = verifyLegacyWorkflowRules,
} = {}) {
  const { definition, workflow } = checkedWorkflow(command);
  const source = assertRequirementTablePath(sourceFile);
  const sourceStat = await fsp.lstat(source);
  if (
    sourceStat.isSymbolicLink()
    || !sourceStat.isFile()
    || sourceStat.size < 1
    || sourceStat.size > MAXIMUM_INPUT_BYTES
  ) {
    throw new Error('External workflow input must be a regular file up to 100 MiB');
  }
  const inputExtension = path.extname(source).toLowerCase();
  if (!definition.allowedExtensions.includes(inputExtension)) {
    throw new Error(`External workflow input extension invalid: ${inputExtension}`);
  }
  const now = clock();
  if (now instanceof Date === false || !Number.isFinite(now.getTime())) {
    throw new Error('External workflow time invalid');
  }
  const runId = id();
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(runId)) {
    throw new Error('External workflow run id invalid');
  }
  const resolvedRuntimeRoot = path.resolve(runtimeRoot);
  const jobRoot = path.join(resolvedRuntimeRoot, runId);
  const inputRoot = path.join(jobRoot, 'input');
  const outputRoot = path.join(jobRoot, 'output');
  const tempRoot = path.join(jobRoot, 'tmp');
  await fsp.mkdir(inputRoot, { recursive: true, mode: 0o700 });
  await fsp.mkdir(outputRoot, { recursive: true, mode: 0o700 });
  await fsp.mkdir(tempRoot, { recursive: true, mode: 0o700 });

  const inputName = safeBaseName(source);
  const stagedInput = path.join(inputRoot, inputName);
  await fsp.copyFile(source, stagedInput, fs.constants.COPYFILE_EXCL);
  const inputSha256 = await sha256File(stagedInput);
  const packageRoot = resolveExternalPackage(workflow, workflowPackageRoot);
  const packageStat = await fsp.lstat(packageRoot);
  if (packageStat.isSymbolicLink() || !packageStat.isDirectory()) {
    throw new Error('External workflow package root invalid');
  }
  const ruleLock = await ruleVerifier(definition.workflowCode, {
    packageRoot,
  });
  if (!plainObject(ruleLock) || ruleLock.ok !== true) {
    throw new Error('Legacy workflow rule verification failed');
  }
  const request = {
    schema_version: 'external-workflow-request.v1',
    command,
    workflow_code: definition.workflowCode,
    source_file: `input/${inputName}`,
    source_package_root: packageRoot,
    store_scope: workflow.store_scope ?? null,
    rule_version: ruleLock.ruleVersion,
    rule_sha256: ruleLock.rulesSha256,
    input_sha256: inputSha256,
    options: plainObject(options) ? options : {},
    generated_at: now.toISOString(),
  };
  const requestPath = path.join(jobRoot, 'request.json');
  await fsp.writeFile(
    requestPath,
    `${JSON.stringify(request, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );
  const outputPath = path.join(outputRoot, 'result.json');
  const bridgePath = commandConfig?.bridgePath
    ? path.resolve(commandConfig.bridgePath)
    : path.join(projectRoot, definition.bridgeFile);
  const python = executable
    ?? commandConfig?.executable
    ?? resolveExternalPython();
  const timeoutMs = commandConfig?.timeoutMs ?? definition.timeoutMs;
  try {
    await runner(
      python,
      [
        bridgePath,
        '--request',
        requestPath,
        '--output',
        outputPath,
      ],
      {
        cwd: jobRoot,
        env: commandEnvironment(jobRoot),
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
    );
  } catch (error) {
    const code = error?.killed || error?.code === 'ETIMEDOUT'
      ? 'EXTERNAL_WORKFLOW_TIMEOUT'
      : error?.code === 'ENOENT'
        ? 'EXTERNAL_WORKFLOW_RUNTIME_UNAVAILABLE'
        : 'EXTERNAL_WORKFLOW_BRIDGE_FAILED';
    const failure = new Error(code);
    failure.code = code;
    throw failure;
  }
  const outputStat = await fsp.lstat(outputPath);
  if (
    outputStat.isSymbolicLink()
    || !outputStat.isFile()
    || outputStat.size < 1
    || outputStat.size > MAXIMUM_RESULT_BYTES
  ) {
    throw new Error('External workflow result file invalid');
  }
  const resultBytes = await fsp.readFile(outputPath);
  let result;
  try {
    result = JSON.parse(resultBytes.toString('utf8'));
  } catch {
    throw new Error('External workflow result is not valid JSON');
  }
  validateExternalWorkflowResult(result, {
    command,
    workflowCode: definition.workflowCode,
    inputSha256,
  });
  const resultSha256 = sha256Bytes(resultBytes);
  return {
    ok: result.ok,
    command,
    workflowCode: definition.workflowCode,
    runId,
    runDirectory: jobRoot,
    resultPath: outputPath,
    resultSha256,
    inputSha256,
    ruleVersion: ruleLock.ruleVersion,
    ruleSha256: ruleLock.rulesSha256,
    summary: structuredClone(result.summary),
    externalWrites: 0,
    executionAuthority: 'none',
    networkRequired: false,
    resultDigest: sha256Bytes(Buffer.from(canonicalJson(result), 'utf8')),
  };
}
