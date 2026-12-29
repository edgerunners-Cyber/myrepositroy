import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  startTikTokAdsConnectProxy,
} from './tiktok-ads-http-bridge.mjs';

const projectRoot = 'D:\\codex\\projects\\tiktok-shop-data-platform';
const codexRuntimePathConfig = path.join(
  projectRoot,
  '.runtime',
  'codex-path.txt',
);
export const tiktokAdsMcpUrl =
  'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-layer';
const requestTimeoutMs = 180_000;
const startupPollMs = 2_000;
const startupPollLimit = 60;

export const readOnlyTikTokAdsTools = new Set([
  'ad_get',
  'ad_review_info_get',
  'adgroup_get',
  'adgroup_review_info_get',
  'advertiser_balance_get',
  'advertiser_info_get',
  'advertiser_transaction_get',
  'app_info_get',
  'app_list_get',
  'app_optimization_event_get',
  'auth_advertiser_get',
  'bc_account_cost_get',
  'bc_account_transaction_get',
  'bc_asset_advertiser_assigned_get',
  'bc_asset_get',
  'bc_balance_get',
  'bc_get',
  'bc_invoice_get',
  'bc_transaction_get',
  'campaign_get',
  'campaign_gmv_max_info_get',
  'campaign_gmv_max_session_get',
  'campaign_gmv_max_session_list_get',
  'gmv_max_bid_recommend_get',
  'catalog_feed_get',
  'catalog_get',
  'catalog_overview_get',
  'catalog_product_get',
  'catalog_set_get',
  'catalog_video_package_get',
  'creative_report_get',
  'creative_portfolio_list_get',
  'custom_conversion_list_get',
  'dmp_custom_audience_list_get',
  'dmp_saved_audience_list_get',
  'file_image_ad_search',
  'file_music_get',
  'gmv_max_campaign_get',
  'gmv_max_creation_custom_anchor_video_list_get',
  'gmv_max_creation_shop_video_video_anchors',
  'gmv_max_exclusive_authorization_get',
  'gmv_max_identity_get',
  'gmv_max_occupied_custom_shop_ads_list_check',
  'gmv_max_report_get',
  'gmv_max_store_list_get',
  'gmv_max_store_shop_ad_usage_check_check',
  'gmv_max_video_get',
  'identity_get',
  'identity_video_get',
  'page_get',
  'pixel_list_get',
  'report_integrated_get',
  'report_video_performance_get',
  'review_smart_plus_campaign',
  'smart_plus_ad_creative_get',
  'smart_plus_ad_get',
  'smart_plus_ad_review_info_get',
  'smart_plus_adgroup_get',
  'smart_plus_campaign_get',
  'smart_plus_campaign_quota_get',
  'smart_plus_creative_auto_select_get',
  'smart_plus_material_review_info_get',
  'store_list_get',
  'tool_get',
  'tool_list',
]);

const writableTikTokAdsTools = new Set([
  'campaign_gmv_max_create',
  'campaign_gmv_max_session_create',
  'campaign_gmv_max_session_delete',
  'campaign_gmv_max_session_update',
  'campaign_gmv_max_status_update',
  'campaign_gmv_max_update',
]);

export function assertReadOnlyTool(toolName) {
  if (!readOnlyTikTokAdsTools.has(toolName)) {
    throw new Error(`TikTok Ads tool is not in the read-only allowlist: ${toolName}`);
  }
}

export function decodeMcpTikTokToolResult(result) {
  if (!result || typeof result !== 'object') {
    return result;
  }
  if (result.isError) {
    const text = Array.isArray(result.content)
      ? result.content
          .filter((item) => item?.type === 'text' && typeof item.text === 'string')
          .map((item) => item.text)
          .join('\n')
      : JSON.stringify(result);
    throw new Error(`Official TikTok Ads MCP error: ${text}`);
  }
  if (!Array.isArray(result.content)) {
    return result;
  }
  const textItems = result.content.filter(
    (item) => item?.type === 'text' && typeof item.text === 'string',
  );
  if (textItems.length === 1) {
    try {
      return JSON.parse(textItems[0].text);
    } catch {
      return result;
    }
  }
  return result;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function readCachedCodexExecutable(exists) {
  try {
    const candidate = fs.readFileSync(codexRuntimePathConfig, 'utf8').trim();
    if (candidate && path.isAbsolute(candidate) && exists(candidate)) {
      return candidate;
    }
  } catch {
    // Discover the current installed runtime below.
  }
  return null;
}

function discoverCodexExecutable({ platform, exists }) {
  if (platform !== 'win32') return null;
  const result = spawnSync('where.exe', ['codex.exe'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  const candidate = String(result.stdout || '')
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => path.isAbsolute(value) && exists(value));
  if (!candidate) return null;
  try {
    fs.mkdirSync(path.dirname(codexRuntimePathConfig), {
      recursive: true,
    });
    const temporary = `${codexRuntimePathConfig}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${candidate}\n`, {
      encoding: 'utf8',
      flag: 'w',
    });
    fs.renameSync(temporary, codexRuntimePathConfig);
  } catch {
    // Discovery still works when the runtime cache cannot be updated.
  }
  return candidate;
}

export function resolveCodexPath({
  environment = process.env,
  platform = process.platform,
  executableExists = fs.existsSync,
  readCachedExecutable = () =>
    readCachedCodexExecutable(executableExists),
  discoverExecutable = () =>
    discoverCodexExecutable({
      platform,
      exists: executableExists,
    }),
} = {}) {
  const explicit = environment.CODEX_CLI_PATH?.trim();
  if (explicit) {
    if (path.isAbsolute(explicit) && !executableExists(explicit)) {
      throw new Error('Configured CODEX_CLI_PATH does not exist');
    }
    return explicit;
  }
  const cached = readCachedExecutable();
  if (cached && path.isAbsolute(cached) && executableExists(cached)) {
    return cached;
  }
  const discovered = discoverExecutable();
  if (
    discovered
    && path.isAbsolute(discovered)
    && executableExists(discovered)
  ) {
    return discovered;
  }
  return platform === 'win32' ? 'codex.exe' : 'codex';
}

export function isRetryableTikTokAdsMcpError(error) {
  if (
    error?.code === 'ENOENT'
    || String(error?.message ?? error).includes(
      'Configured CODEX_CLI_PATH does not exist',
    )
  ) {
    return false;
  }
  return !/failed to load configuration: invalid transport/i.test(
    String(error?.message ?? error),
  )
    && !/"runtimeStatus":"authenticationRequired"/.test(
      String(error?.message ?? error),
    );
}

async function withTikTokAdsMcpOnce(
  operation,
  {
    allowedTools = readOnlyTikTokAdsTools,
    clientInfo = {
      name: 'tiktok-data-platform-readonly',
      title: 'TikTok Data Platform Readonly',
      version: '0.1.0',
    },
  } = {},
) {
  const configuredMcpUrl = process.env.TIKTOK_ADS_MCP_URL?.trim();
  const proxy = configuredMcpUrl
    ? null
    : await startTikTokAdsConnectProxy();
  const mcpUrl = configuredMcpUrl || tiktokAdsMcpUrl;
  const child = spawn(resolveCodexPath(), ['app-server', '--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      ...(proxy
        ? {
            HTTPS_PROXY: proxy.url,
            https_proxy: proxy.url,
          }
        : {}),
      RUST_LOG: 'error',
    },
  });
  let nextId = 1;
  let outputBuffer = '';
  let threadId = null;
  const pending = new Map();

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  function rejectAllPending(error) {
    for (const waiter of pending.values()) {
      waiter.reject(error);
    }
    pending.clear();
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    outputBuffer += chunk;
    const lines = outputBuffer.split(/\r?\n/);
    outputBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          waiter.reject(new Error(JSON.stringify(message.error)));
        } else {
          waiter.resolve(message.result);
        }
      }
    }
  });
  child.stdin.on('error', (error) => {
    rejectAllPending(error);
  });
  child.on('error', (error) => {
    rejectAllPending(error);
  });
  child.on('exit', (code, signal) => {
    if (pending.size > 0) {
      rejectAllPending(
        new Error(`Codex app-server exited before replying: code=${code}, signal=${signal}`),
      );
    }
  });

  try {
    await request('initialize', {
      clientInfo,
      capabilities: null,
    });
    send({ jsonrpc: '2.0', method: 'initialized', params: {} });
    const started = await request('thread/start', {
      cwd: projectRoot,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ephemeral: true,
      config: {
        mcp_servers: {
          tiktok_ads: {
            url: mcpUrl,
            startup_timeout_sec: 120,
            tool_timeout_sec: 120,
          },
        },
      },
    });
    threadId =
      started.thread?.id ??
      started.thread?.threadId ??
      started.threadId ??
      started.id ??
      null;
    if (!threadId) {
      throw new Error('Codex thread/start returned no thread id');
    }

    let serverStatus = null;
    for (let attempt = 0; attempt < startupPollLimit; attempt += 1) {
      const statusResponse = await request('mcpServerStatus/list', {
        threadId,
        serverName: 'tiktok_ads',
        detail: 'full',
        limit: 100,
      });
      serverStatus =
        statusResponse.data?.find((server) => server.name === 'tiktok_ads') ??
        null;
      if (
        serverStatus &&
        ['connected', 'authenticationRequired', 'failed', 'cancelled'].includes(
          serverStatus.runtimeStatus,
        )
      ) {
        break;
      }
      await sleep(startupPollMs);
    }
    if (!serverStatus || serverStatus.runtimeStatus !== 'connected') {
      throw new Error(
        `TikTok Ads MCP is not connected: ${JSON.stringify({
          runtimeStatus: serverStatus?.runtimeStatus ?? null,
          authStatus: serverStatus?.authStatus ?? null,
          toolsError: serverStatus?.toolsError ?? null,
        })}`,
      );
    }

    const nativeToolNames = new Set(
      Object.values(serverStatus.tools ?? {}).map((tool) => tool.name),
    );
    const client = {
      listTools() {
        return Object.values(serverStatus.tools ?? {}).sort((left, right) =>
          left.name.localeCompare(right.name),
        );
      },
      async callTool(toolName, argumentsValue = {}) {
        if (!allowedTools.has(toolName)) {
          throw new Error(
            `TikTok Ads tool is not in this client's allowlist: ${toolName}`,
          );
        }
        if (nativeToolNames.has(toolName)) {
          return request('mcpServer/tool/call', {
            threadId,
            server: 'tiktok_ads',
            tool: toolName,
            arguments: argumentsValue,
          });
        }
        if (!nativeToolNames.has('tool_execute')) {
          throw new Error('Official TikTok Ads MCP dispatcher is unavailable');
        }
        return request('mcpServer/tool/call', {
          threadId,
          server: 'tiktok_ads',
          tool: 'tool_execute',
          arguments: {
            tool_name: toolName,
            params: argumentsValue,
          },
        });
      },
    };
    return await operation(client);
  } finally {
    try {
      child.stdin.end();
    } catch {
      // Process is already closing.
    }
    try {
      child.kill();
    } catch {
      // Process is already closed.
    }
    if (proxy) {
      try {
        await proxy.close();
      } catch {
        // Bridge cleanup must not hide the operation result.
      }
    }
  }
}

export async function withTikTokAdsMcp(operation) {
  let lastError = null;
  const configuredAttempts = Number.parseInt(
    process.env.TIKTOK_ADS_MCP_MAX_ATTEMPTS ?? '12',
    10,
  );
  const maximumAttempts =
    Number.isSafeInteger(configuredAttempts) && configuredAttempts > 0
      ? Math.min(configuredAttempts, 12)
      : 12;
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    try {
      return await withTikTokAdsMcpOnce(operation);
    } catch (error) {
      lastError = error;
      if (!isRetryableTikTokAdsMcpError(error)) {
        throw error;
      }
      if (attempt < maximumAttempts) {
        await sleep(Math.min(2_000 * attempt, 10_000));
      }
    }
  }
  throw lastError;
}

export async function withTikTokAdsWriteMcp(operation) {
  return withTikTokAdsMcpOnce(operation, {
    allowedTools: writableTikTokAdsTools,
    clientInfo: {
      name: 'tiktok-data-platform-controlled-writer',
      title: 'TikTok Data Platform Controlled Writer',
      version: '0.1.0',
    },
  });
}
