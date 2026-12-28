import fs from 'node:fs/promises';
import { closePool, getPool } from '../lib/postgres.mjs';
import { DpapiCredentialVault } from '../lib/wms/core/credential-vault.mjs';
import { WmsWebhookService } from '../lib/wms/core/webhook-service.mjs';

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return (
    argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback
  );
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function main() {
  const argv = process.argv.slice(2);
  const signature = optionValue(argv, 'signature');
  if (!signature) {
    throw new Error('--signature=<header> is required');
  }
  const filePath = optionValue(argv, 'file');
  const rawBytes = filePath
    ? await fs.readFile(filePath)
    : await readStdin();
  const service = new WmsWebhookService({
    pool: getPool(),
    vault: new DpapiCredentialVault(),
  });
  const receipt = await service.receive({
    rawBytes,
    signature,
    sourceAccountId: optionValue(argv, 'source-account-id'),
  });
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  if (receipt.accepted !== true) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
