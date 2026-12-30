#!/usr/bin/env node

import { closePool, getPool } from '../lib/postgres.mjs';
import { getAppCredentials } from './token-manager.mjs';
import {
  OptimizationReviewService,
} from '../workflow-platform/optimization-review-service.mjs';
import {
  ProductAuditWebhookHandler,
} from '../workflow-platform/product-audit-webhook-handler.mjs';
import {
  createProductAuditWebhookServer,
} from '../workflow-platform/product-audit-webhook-server.mjs';

const argv = process.argv.slice(2);
const allowed = new Set(['--port=', '--host=']);
if (
  argv.some((argument) => ![...allowed].some(
    (prefix) => argument.startsWith(prefix),
  ))
) {
  throw new Error('Product audit webhook argument invalid');
}
const value = (name, fallback) => {
  const matches = argv.filter((argument) => argument.startsWith(`--${name}=`));
  if (matches.length > 1) throw new Error(`Product audit ${name} duplicate`);
  return matches[0]?.slice(name.length + 3) ?? fallback;
};
const port = Number(value('port', '3220'));
const host = value('host', '127.0.0.1');
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
  throw new Error('Product audit webhook port invalid');
}

const pool = getPool();
const handler = new ProductAuditWebhookHandler({
  service: new OptimizationReviewService({ pool }),
  appCredentialProvider: async () => getAppCredentials(),
});
const server = createProductAuditWebhookServer({ handler, host, port });
const stopping = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!stopping.signal.aborted) stopping.abort();
  });
}

server.listen(port, host);
process.stdout.write(`${JSON.stringify({
  ok: true,
  route: '/webhooks/tiktok/product-audit',
  host,
  port,
  externalWrites: 0,
})}\n`);

await new Promise((resolve) => {
  stopping.signal.addEventListener('abort', resolve, { once: true });
  server.once('error', resolve);
});
await new Promise((resolve) => server.close(resolve));
await closePool();
