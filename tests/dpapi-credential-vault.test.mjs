import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CoreDpapiCredentialVault,
  DEFAULT_CREDENTIAL_VAULT_ROOT,
} from '../lib/core/dpapi-credential-vault.mjs';

test('default vault root is independent from WMS credentials', () => {
  const parts = DEFAULT_CREDENTIAL_VAULT_ROOT.toLowerCase().split(path.sep);
  assert.equal(parts.includes('wms'), false);
  assert.equal(parts.includes('boostware'), false);
});

test('secret names reject paths and unsupported characters', () => {
  const vault = new CoreDpapiCredentialVault({
    root: path.join(os.tmpdir(), 'codex-vault-test'),
  });
  for (const name of ['../secret', 'UPPER', 'has space', 'a']) {
    assert.throws(() => vault.pathFor(name), /secret name/i);
  }
});

test('setSecret passes plaintext only on stdin', () => {
  const root = path.join(os.tmpdir(), 'codex-vault-test');
  let invocation;
  const vault = new CoreDpapiCredentialVault({
    root,
    runner: (executable, args, options) => {
      invocation = { executable, args, options };
      return { status: 0 };
    },
    executableResolver: () => 'pwsh-test',
  });
  const secret = 'synthetic-secret-value';
  vault.setSecret('business-key', secret);
  assert.equal(invocation.executable, 'pwsh-test');
  assert.equal(invocation.options.input, secret);
  assert.equal(invocation.args.includes(secret), false);
  assert.deepEqual(invocation.args.slice(-4), [
    '-Name',
    'business-key',
    '-SecretRoot',
    path.resolve(root),
  ]);
  assert.equal(JSON.stringify(invocation.options.env ?? {}).includes(secret), false);
});

test('getSecret unlocks the fixed file path without embedding secret data', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-vault-test-'));
  const secretFile = path.join(root, 'tool-key.dpapi');
  fs.writeFileSync(secretFile, Buffer.from('synthetic-cipher'));
  let invocation;
  try {
    const vault = new CoreDpapiCredentialVault({
      root,
      runner: (executable, args, options) => {
        invocation = { executable, args, options };
        return { status: 0, stdout: Buffer.from('synthetic-plaintext') };
      },
      executableResolver: () => 'pwsh-test',
    });
    assert.equal(vault.getSecret('tool-key'), 'synthetic-plaintext');
    assert.equal(invocation.options.env.TIKTOK_SHOP_DPAPI_PATH, secretFile);
    assert.equal(JSON.stringify(invocation.args).includes('synthetic-plaintext'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing secret returns null without launching a process', () => {
  let calls = 0;
  const vault = new CoreDpapiCredentialVault({
    root: path.join(os.tmpdir(), `codex-missing-${process.pid}-${Date.now()}`),
    runner: () => {
      calls += 1;
      return { status: 0 };
    },
  });
  assert.equal(vault.getSecret('missing-key'), null);
  assert.equal(calls, 0);
});

test('unlock errors do not include command output', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-vault-test-'));
  fs.writeFileSync(path.join(root, 'tool-key.dpapi'), Buffer.from('cipher'));
  try {
    const vault = new CoreDpapiCredentialVault({
      root,
      runner: () => ({
        status: 1,
        stdout: Buffer.from('must-not-appear'),
        stderr: Buffer.from('must-not-appear-either'),
      }),
      executableResolver: () => 'pwsh-test',
    });
    assert.throws(
      () => vault.getSecret('tool-key'),
      (error) => (
        /Credential unlock failed: exit_1/.test(error.message)
        && !error.message.includes('must-not-appear')
      ),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
