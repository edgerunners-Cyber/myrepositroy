import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';

import {
  startTikTokAdsConnectProxy,
} from '../lib/tiktok-ads-http-bridge.mjs';

test('TikTok Ads CONNECT proxy tunnels the official hostname to the secure resolver result', async () => {
  const upstream = net.createServer((socket) => socket.pipe(socket));
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const hostname = 'mcp.example.test';
  const proxy = await startTikTokAdsConnectProxy({
    hostname,
    resolveAddresses: async () => ['127.0.0.1'],
  });
  try {
    const url = new URL(proxy.url);
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        host: url.hostname,
        port: Number(url.port),
        method: 'CONNECT',
        path: `${hostname}:${upstreamPort}`,
      });
      request.once('error', reject);
      request.once('connect', (connectResponse, socket) => {
        socket.once('data', (chunk) => {
          socket.end();
          resolve({
            status: connectResponse.statusCode,
            data: chunk.toString('utf8'),
          });
        });
        socket.write('ping');
      });
      request.end();
    });
    assert.deepEqual(response, { status: 200, data: 'ping' });
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
