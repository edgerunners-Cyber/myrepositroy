import http from 'node:http';

const ROUTE = '/webhooks/tiktok/product-audit';
const MAXIMUM_BODY_BYTES = 1024 * 1024;

function headerValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

export function createProductAuditWebhookServer({
  handler,
  host = '127.0.0.1',
  port = 3220,
  maximumBodyBytes = MAXIMUM_BODY_BYTES,
}) {
  if (!handler || typeof handler.handle !== 'function') {
    throw new Error('Product audit webhook server requires handler');
  }
  if (
    typeof host !== 'string'
    || !host
    || !Number.isSafeInteger(port)
    || port < 0
    || port > 65_535
    || !Number.isSafeInteger(maximumBodyBytes)
    || maximumBodyBytes < 1024
    || maximumBodyBytes > 2 * 1024 * 1024
  ) {
    throw new Error('Product audit webhook server configuration invalid');
  }
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method !== 'POST' || url.pathname !== ROUTE) {
      response.writeHead(404, { 'content-length': '0' });
      response.end();
      return;
    }
    const chunks = [];
    let size = 0;
    let oversized = false;
    request.on('data', (chunk) => {
      if (oversized) return;
      size += chunk.byteLength;
      if (size > maximumBodyBytes) {
        oversized = true;
        chunks.length = 0;
        response.writeHead(413, { 'content-length': '0' });
        response.end();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    request.on('end', async () => {
      if (oversized || response.headersSent) return;
      let outcome;
      try {
        outcome = await handler.handle({
          rawBody: Buffer.concat(chunks, size),
          authorization: headerValue(request.headers.authorization) ?? '',
        });
      } catch {
        outcome = { statusCode: 500, body: Buffer.alloc(0) };
      }
      const body = Buffer.isBuffer(outcome?.body)
        ? outcome.body
        : Buffer.alloc(0);
      const statusCode = Number.isSafeInteger(outcome?.statusCode)
        ? outcome.statusCode
        : 500;
      response.writeHead(statusCode, {
        'content-type': 'application/octet-stream',
        'content-length': String(body.byteLength),
        'cache-control': 'no-store',
      });
      response.end(body);
    });
    request.on('error', () => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
}
