import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectRoot } from '../../runtime.mjs';
import { resolvePwshExecutable } from '../../pwsh.mjs';

const PROVIDER_CODE = /^[a-z][a-z0-9_]{1,63}$/;
const SECRET_NAME = /^[a-z0-9][a-z0-9-]{1,62}$/;
const PROTECT_SCRIPT = path.join(projectRoot, 'scripts', 'protect-secret.ps1');

export function wmsCredentialRoot(providerCode = 'boostware') {
  if (!PROVIDER_CODE.test(providerCode)) {
    throw new Error('Invalid WMS provider code for credential root');
  }
  return path.join(projectRoot, '.secrets', 'wms', providerCode);
}

function checkedName(name) {
  if (!SECRET_NAME.test(name)) {
    throw new Error('Invalid WMS secret name');
  }
  return name;
}

export class DpapiCredentialVault {
  constructor({ root = null, providerCode = 'boostware' } = {}) {
    this.root = path.resolve(root ?? wmsCredentialRoot(providerCode));
  }

  pathFor(name) {
    checkedName(name);
    return path.join(this.root, `${name}.dpapi`);
  }

  has(name) {
    return fs.existsSync(this.pathFor(name));
  }

  setSecret(name, value) {
    checkedName(name);
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('WMS secret value must be non-empty');
    }
    if (!fs.existsSync(PROTECT_SCRIPT)) {
      throw new Error('WMS credential protection script missing');
    }
    const result = spawnSync(
      resolvePwshExecutable(),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        PROTECT_SCRIPT,
        '-Name',
        name,
        '-SecretRoot',
        this.root,
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        input: value,
        maxBuffer: 1024 * 1024,
      },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `WMS credential protection failed: ${result.error?.message || `exit ${result.status}`}`,
      );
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
      '$cipher = [IO.File]::ReadAllBytes($env:WMS_DPAPI_PATH)',
      '$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
      'try { [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain)) } finally { [Array]::Clear($plain, 0, $plain.Length) }',
    ].join('; ');
    const result = spawnSync(
      resolvePwshExecutable(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, WMS_DPAPI_PATH: target },
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    if (result.error || result.status !== 0 || !result.stdout) {
      throw new Error(
        `WMS credential unlock failed: ${result.error?.message || `exit ${result.status}`}`,
      );
    }
    return result.stdout;
  }
}
