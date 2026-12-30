import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';

import {
  extractDohIpv4Addresses,
  probeTikTokAdsTransport,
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

test('TikTok Ads DoH parser keeps unique IPv4 answers only', () => {
  assert.deepEqual(extractDohIpv4Addresses({
    Answer: [
      { type: 5, data: 'edge.example.test' },
      { type: 1, data: '23.206.203.71' },
      { type: 1, data: '23.206.203.71' },
      { type: 1, data: '23.206.203.84' },
      { type: 28, data: '2001:db8::1' },
    ],
  }), ['23.206.203.71', '23.206.203.84']);
});

test('TikTok Ads transport probe requires a verified TLS connection', async () => {
  let attempt = 0;
  const connect = ({ host }) => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    socket.setTimeout = () => {};
    queueMicrotask(() => {
      attempt += 1;
      if (host === '192.0.2.1') socket.emit('error', { code: 'ECONNRESET' });
      else socket.emit('secureConnect');
    });
    return socket;
  };
  const result = await probeTikTokAdsTransport({
    hostname: 'business-api.tiktok.com',
    resolveAddresses: async () => ['192.0.2.1', '192.0.2.2'],
    connect,
  });
  assert.equal(result.ok, true);
  assert.equal(result.address, '192.0.2.2');
  assert.equal(result.errors[0].error, 'ECONNRESET');
  assert.equal(attempt, 2);
});
