import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { platformRoot, projectRoot } from '../runtime.mjs';
import { resolvePwshExecutable } from '../pwsh.mjs';

const SECRET_NAME = /^[a-z0-9][a-z0-9-]{1,62}$/;
const PROTECT_SCRIPT = path.join(projectRoot, 'scripts', 'protect-secret.ps1');

export const DEFAULT_CREDENTIAL_VAULT_ROOT = path.join(
  platformRoot,
  'secrets',
  'control-plane',
);

function checkedName(name) {
  if (typeof name !== 'string' || !SECRET_NAME.test(name)) {
    throw new Error('Invalid credential secret name');
  }
  return name;
}

function defaultRunner(executable, args, options) {
  return spawnSync(executable, args, options);
}

function outputText(value) {
  if (Buffer.isBuffer(value)) {
    try {
      return value.toString('utf8');
    } finally {
      value.fill(0);
    }
  }
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }
  return typeof value === 'string' ? value : '';
}

export class CoreDpapiCredentialVault {
  constructor({
    root = DEFAULT_CREDENTIAL_VAULT_ROOT,
    protectScript = PROTECT_SCRIPT,
    runner = defaultRunner,
    executableResolver = resolvePwshExecutable,
  } = {}) {
    if (typeof root !== 'string' || !root.trim()) {
      throw new Error('Credential vault root invalid');
    }
    if (typeof protectScript !== 'string' || !protectScript.trim()) {
      throw new Error('Credential protection script invalid');
    }
    if (typeof runner !== 'function') {
      throw new Error('Credential vault runner invalid');
    }
    if (typeof executableResolver !== 'function') {
      throw new Error('Credential vault executable resolver invalid');
    }
    this.root = path.resolve(root);
    this.protectScript = path.resolve(protectScript);
    this.runner = runner;
    this.executableResolver = executableResolver;
  }

  pathFor(name) {
    checkedName(name);
    return path.join(this.root, `${name}.dpapi`);
  }

  has(name) {
    return fs.existsSync(this.pathFor(name));
  }

  deleteSecret(name) {
    const target = this.pathFor(name);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    return true;
  }

  setSecret(name, value) {
    checkedName(name);
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('Credential secret value must be non-empty');
    }
    if (!fs.existsSync(this.protectScript)) {
      throw new Error('Credential protection script missing');
    }
    const result = this.runner(
      this.executableResolver(),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        this.protectScript,
        '-Name',
        name,
        '-SecretRoot',
        this.root,
      ],
      {
        windowsHide: true,
        input: value,
        maxBuffer: 1024 * 1024,
      },
    );
    if (result?.error || result?.status !== 0) {
      const reason = result?.error?.code
        ?? (result?.status === null ? 'process_not_started' : `exit_${result?.status}`);
      throw new Error(`Credential protection failed: ${reason}`);
    }
  }

  getSecret(name) {
    const target = this.pathFor(name);
    if (!fs.existsSync(target)) {
      return null;
    }
    const script = [
      "$ErrorView = 'ConciseView'",
      'Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop',
      '$cipher = [IO.File]::ReadAllBytes($env:TIKTOK_SHOP_DPAPI_PATH)',
      '$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
      'try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain)) } finally { [Array]::Clear($plain, 0, $plain.Length) }',
    ].join('; ');
    const result = this.runner(
      this.executableResolver(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        env: { ...process.env, TIKTOK_SHOP_DPAPI_PATH: target },
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    if (result?.error || result?.status !== 0) {
      const reason = result?.error?.code
        ?? (result?.status === null ? 'process_not_started' : `exit_${result?.status}`);
      throw new Error(`Credential unlock failed: ${reason}`);
    }
    const text = outputText(result.stdout);
    if (!text) {
      throw new Error('Credential unlock returned no value');
    }
    return text;
  }
}
