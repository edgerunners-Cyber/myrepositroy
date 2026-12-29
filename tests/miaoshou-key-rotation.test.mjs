import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  MIAOSHOU_MCP_CREDENTIAL_REF,
  MIAOSHOU_MCP_SECRET_NAME,
  MIAOSHOU_PROVIDER_CODE,
  normalizeMiaoshouMcpKey,
  readHiddenSecret,
  rotateMiaoshouMcpKey,
} from '../lib/wms/miaoshou-key-rotation.mjs';
import { DpapiCredentialVault } from '../lib/wms/core/credential-vault.mjs';
import { resolvePwshExecutable } from '../lib/pwsh.mjs';

class FakeTtyInput extends PassThrough {
  constructor() {
    super();
    this.isTTY = true;
    this.rawModeCalls = [];
  }

  setRawMode(enabled) {
    this.rawModeCalls.push(enabled);
  }
}

test('Miaoshou key normalization preserves data and rejects empty or multiline input', () => {
  assert.equal(
    normalizeMiaoshouMcpKey('synthetic-test-key\r\n'),
    'synthetic-test-key',
  );
  for (const invalid of ['', '   ', 'first\nsecond', 'first\rsecond', '\0']) {
    assert.throws(() => normalizeMiaoshouMcpKey(invalid), /Secret input/);
  }
});

test('hidden reader masks input and never writes the secret to its output', async () => {
  const input = new FakeTtyInput();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', (chunk) => {
    rendered += chunk.toString('utf8');
  });

  const secret = 'synthetic-hidden-key';
  const pending = readHiddenSecret({
    input,
    output,
    prompt: 'Prompt: ',
  });
  input.write(`${secret}\r`);
  const actual = await pending;

  assert.equal(actual, secret);
  assert.equal(rendered, `Prompt: ${'*'.repeat(secret.length)}\n`);
  assert.equal(rendered.includes(secret), false);
  assert.deepEqual(input.rawModeCalls, [true, false]);
});

test('hidden reader supports backspace and rejects empty or cancelled input', async () => {
  const input = new FakeTtyInput();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', (chunk) => {
    rendered += chunk.toString('utf8');
  });

  const pending = readHiddenSecret({ input, output });
  input.write('synthetic-x\u007f\r');
  assert.equal(await pending, 'synthetic-');
  assert.equal(rendered.includes('synthetic-x'), false);
  assert.equal(rendered.includes('synthetic-'), false);

  const emptyInput = new FakeTtyInput();
  const emptyOutput = new PassThrough();
  const emptyPending = readHiddenSecret({
    input: emptyInput,
    output: emptyOutput,
  });
  emptyInput.write('\r');
  await assert.rejects(emptyPending, /empty/i);

  const cancelledInput = new FakeTtyInput();
  const cancelledOutput = new PassThrough();
  const cancelledPending = readHiddenSecret({
    input: cancelledInput,
    output: cancelledOutput,
  });
  cancelledInput.write('\u0003');
  await assert.rejects(cancelledPending, /cancelled/i);
});

test('hidden reader fails closed without an interactive terminal', async () => {
  await assert.rejects(
    readHiddenSecret({ input: new PassThrough(), output: new PassThrough() }),
    /interactive terminal/i,
  );
});

test('rotation sends only normalized input to the configured vault', async () => {
  const writes = [];
  let stored = 'synthetic-old-ciphertext';
  const vault = {
    has(name) {
      return name === MIAOSHOU_MCP_SECRET_NAME && stored !== null;
    },
    setSecret(name, value) {
      writes.push({ name, value });
      stored = 'synthetic-new-ciphertext';
    },
  };

  const result = await rotateMiaoshouMcpKey({
    vault,
    readSecret: async () => 'synthetic-new-key\r\n',
  });

  assert.deepEqual(writes, [{
    name: MIAOSHOU_MCP_SECRET_NAME,
    value: 'synthetic-new-key',
  }]);
  assert.equal(result.ok, true);
  assert.equal(result.provider_code, MIAOSHOU_PROVIDER_CODE);
  assert.equal(result.credential_ref, MIAOSHOU_MCP_CREDENTIAL_REF);
  assert.equal(result.replaced, true);
  assert.equal(JSON.stringify(result).includes('synthetic-new-key'), false);
});

test('invalid or failed input never calls the vault', async () => {
  let writes = 0;
  const vault = {
    has() {
      return true;
    },
    setSecret() {
      writes += 1;
    },
  };

  await assert.rejects(
    rotateMiaoshouMcpKey({
      vault,
      readSecret: async () => '   ',
    }),
    /empty/i,
  );

  await assert.rejects(
    rotateMiaoshouMcpKey({
      vault,
      readSecret: async () => {
        throw new Error('reader failed');
      },
    }),
    /reader failed/,
  );
  assert.equal(writes, 0);
});

test('failed vault write preserves the existing protected file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaoshou-key-failure-'));
  const target = path.join(root, 'mcp-key.dpapi');
  const original = Buffer.from('synthetic-original-ciphertext');
  fs.writeFileSync(target, original);
  try {
    const vault = {
      has(name) {
        return name === MIAOSHOU_MCP_SECRET_NAME && fs.existsSync(target);
      },
      setSecret() {
        throw new Error('synthetic protection failure');
      },
    };
    await assert.rejects(
      rotateMiaoshouMcpKey({
        vault,
        readSecret: async () => 'synthetic-new-key',
      }),
      /protection failure/,
    );
    assert.deepEqual(fs.readFileSync(target), original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const pwshExecutable = resolvePwshExecutable();
const canRunDpapi = process.platform === 'win32'
  && fs.existsSync(pwshExecutable);

test(
  'temporary DPAPI rotation retains ciphertext history and rejects empty re-key',
  { skip: !canRunDpapi },
  async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'miaoshou-key-dpapi-'),
    );
    const vault = new DpapiCredentialVault({
      root,
      providerCode: MIAOSHOU_PROVIDER_CODE,
    });
    const target = vault.pathFor(MIAOSHOU_MCP_SECRET_NAME);
    const history = path.join(root, 'history', MIAOSHOU_MCP_SECRET_NAME);
    try {
      const first = await rotateMiaoshouMcpKey({
        vault,
        readSecret: async () => 'synthetic-first-key',
      });
      assert.equal(first.replaced, false);
      assert.equal(vault.getSecret(MIAOSHOU_MCP_SECRET_NAME), 'synthetic-first-key');
      assert.equal(fs.existsSync(history), false);

      const second = await rotateMiaoshouMcpKey({
        vault,
        readSecret: async () => 'synthetic-second-key',
      });
      assert.equal(second.replaced, true);
      assert.equal(vault.getSecret(MIAOSHOU_MCP_SECRET_NAME), 'synthetic-second-key');
      assert.equal(fs.readdirSync(history).length, 1);

      const beforeFailure = crypto
        .createHash('sha256')
        .update(fs.readFileSync(target))
        .digest('hex');
      await assert.rejects(
        rotateMiaoshouMcpKey({
          vault,
          readSecret: async () => '   ',
        }),
        /empty/i,
      );
      const afterFailure = crypto
        .createHash('sha256')
        .update(fs.readFileSync(target))
        .digest('hex');
      assert.equal(afterFailure, beforeFailure);
      assert.equal(fs.readdirSync(history).length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
