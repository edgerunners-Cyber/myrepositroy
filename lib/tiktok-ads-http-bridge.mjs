import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const DEFAULT_TIKTOK_ADS_MCP_HOST =
  'business-api.tiktok.com';
export const DEFAULT_TIKTOK_ADS_MCP_PATH =
  '/open_mcp/tt-ads-mcp-layer';

const fallbackAddresses = Object.freeze([
  '23.54.155.73',
  '23.54.155.78',
  '184.87.193.88',
]);

const secureDnsEndpoints = Object.freeze([
  {
    host: '1.1.1.1',
    servername: 'cloudflare-dns.com',
    hostHeader: 'cloudflare-dns.com',
  },
  {
    host: 'doh.pub',
    servername: 'doh.pub',
    hostHeader: 'doh.pub',
  },
]);

function requestJsonFromDoh(endpoint, hostname) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: endpoint.host,
        servername: endpoint.servername,
        port: 443,
        path:
          `/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
        headers: {
          accept: 'application/dns-json',
          host: endpoint.hostHeader,
        },
        timeout: 8_000,
      },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes <= 256 * 1024) {
            chunks.push(chunk);
          }
        });
        response.on('end', () => {
          if (response.statusCode !== 200 || bytes > 256 * 1024) {
            reject(new Error('DNS-over-HTTPS response unavailable'));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('DNS-over-HTTPS response invalid'));
          }
        });
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error('DNS-over-HTTPS timeout'));
    });
    request.on('error', reject);
  });
}

export function extractDohIpv4Addresses(response) {
  return [
    ...new Set(
      (Array.isArray(response?.Answer) ? response.Answer : [])
        .filter(
          (answer) =>
            answer?.type === 1
            && typeof answer?.data === 'string'
            && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(answer.data),
        )
        .map((answer) => answer.data),
    ),
  ];
}

export async function resolveTikTokAdsAddresses(
  hostname = DEFAULT_TIKTOK_ADS_MCP_HOST,
) {
  for (const endpoint of secureDnsEndpoints) {
    try {
      const response = await requestJsonFromDoh(endpoint, hostname);
      const addresses = extractDohIpv4Addresses(response);
      if (addresses.length > 0) {
        return addresses;
      }
    } catch {
      // Try the next secure resolver before using pinned fallbacks.
    }
  }
  return [...fallbackAddresses];
}

export async function probeTikTokAdsTransport({
  hostname = DEFAULT_TIKTOK_ADS_MCP_HOST,
  resolveAddresses = resolveTikTokAdsAddresses,
  timeoutMs = 5_000,
  connect = tls.connect,
} = {}) {
  const addresses = await resolveAddresses(hostname);
  const errors = [];
  for (const address of addresses) {
    const result = await new Promise((resolve) => {
      let settled = false;
      const socket = connect({
        host: address,
        port: 443,
        servername: hostname,
        rejectUnauthorized: true,
      });
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(outcome);
      };
      socket.setTimeout(timeoutMs, () => {
        finish({ ok: false, error: 'tls_timeout' });
      });
      socket.once('secureConnect', () => finish({ ok: true }));
      socket.once('error', (error) => {
        finish({
          ok: false,
          error: String(error?.code || error?.message || 'tls_error').slice(0, 80),
        });
      });
    });
    if (result.ok) {
      return { ok: true, address, addresses, errors };
    }
    errors.push({ address, error: result.error });
  }
  return { ok: false, address: null, addresses, errors };
}

export async function startTikTokAdsConnectProxy({
  hostname = DEFAULT_TIKTOK_ADS_MCP_HOST,
  resolveAddresses = resolveTikTokAdsAddresses,
} = {}) {
  const addresses = await resolveAddresses(hostname);
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error('TikTok Ads MCP upstream address unavailable');
  }
  const [address] = addresses;
  const server = http.createServer((_request, response) => {
    response.writeHead(405, { 'content-type': 'text/plain' });
    response.end('proxy requires CONNECT');
  });
  server.on('connect', (request, clientSocket, head) => {
    const target = String(request.url || '');
    const match = /^([^:]+):(\d+)$/.exec(target);
    if (!match) {
      clientSocket.end(
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    const [, targetHost, portText] = match;
    const port = Number(portText);
    if (
      !Number.isSafeInteger(port)
      || port < 1
      || port > 65535
    ) {
      clientSocket.end(
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    const upstream = net.connect(
      {
        host: targetHost === hostname ? address : targetHost,
        port,
      },
    );
    const fail = () => {
      if (!clientSocket.destroyed) {
        clientSocket.end(
          'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
        );
      }
    };
    upstream.once('error', fail);
    upstream.once('connect', () => {
      upstream.off('error', fail);
      clientSocket.write(
        'HTTP/1.1 200 Connection Established\r\n\r\n',
      );
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const bound = server.address();
  const port =
    bound && typeof bound === 'object' ? bound.port : null;
  if (!Number.isSafeInteger(port) || port <= 0) {
    server.close();
    throw new Error('TikTok Ads MCP proxy failed to bind');
  }
  return {
    address,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
