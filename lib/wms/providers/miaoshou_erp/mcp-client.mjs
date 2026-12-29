const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{2,127}$/;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseSseMessages(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // Keepalive and non-JSON events do not carry JSON-RPC results.
    }
  }
  return messages;
}

function decodedToolText(result) {
  const text = (result?.content ?? [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
  if (!text) {
    throw codedError('MIAOSHOU_MCP_RESULT_EMPTY', 'MCP tool result empty');
  }
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    throw codedError(
      'MIAOSHOU_MCP_RESULT_NOT_JSON',
      'MCP tool result is not JSON',
    );
  }
}

export class MiaoshouErpMcpClient {
  constructor({
    manifest,
    vault,
    fetchImpl = fetch,
    clock = () => new Date(),
    writeToolNames = [],
  }) {
    if (!manifest || !vault || typeof fetchImpl !== 'function') {
      throw new Error('Miaoshou MCP client dependencies missing');
    }
    const transport = manifest.service?.transport;
    if (transport !== 'streamable_http_mcp') {
      throw new Error('Miaoshou MCP transport manifest invalid');
    }
    this.manifest = manifest;
    this.vault = vault;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.endpoint = new URL(
      manifest.service.mcpPath,
      manifest.service.baseUrl,
    ).toString();
    this.allowedTools = new Set(manifest.readOnlyTools ?? []);
    this.allowedDirectTools = new Set(manifest.readOnlyDirectTools ?? []);
    this.allowedWriteTools = new Set(writeToolNames);
    this.callWrapperTool = manifest.service.callWrapperTool;
    this.secretName = manifest.authentication?.secretName;
    this.headerName = manifest.authentication?.headerName;
    this.protocolVersion = null;
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = null;
    this.credential = null;
  }

  secret() {
    if (this.credential) return this.credential;
    if (typeof this.secretName !== 'string' || !this.secretName) {
      throw codedError(
        'MIAOSHOU_MCP_SECRET_NAME_MISSING',
        'MCP credential secret name missing',
      );
    }
    const value = this.vault.getSecret(this.secretName);
    if (!value) {
      throw codedError(
        'MIAOSHOU_MCP_CREDENTIAL_MISSING',
        'MCP credential not registered',
      );
    }
    this.credential = value;
    return this.credential;
  }

  async post(body) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      [this.headerName]: this.secret(),
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    if (this.protocolVersion) {
      headers['MCP-Protocol-Version'] = this.protocolVersion;
    }
    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw codedError(
        'MIAOSHOU_MCP_TRANSPORT_FAILED',
        'Miaoshou MCP transport failed',
      );
    }
    this.sessionId = response.headers.get('mcp-session-id') ?? this.sessionId;
    const text = await response.text();
    if (!response.ok) {
      let code = null;
      try {
        code = JSON.parse(text)?.error?.data?.code ?? null;
      } catch {
        code = null;
      }
      const error = codedError(
        'MIAOSHOU_MCP_HTTP_FAILED',
        `Miaoshou MCP request failed with HTTP ${response.status}`,
      );
      error.status = response.status;
      error.apiCode = typeof code === 'string' ? code : null;
      throw error;
    }
    if (!text.trim()) return null;
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      const messages = parseSseMessages(text);
      return messages.find((message) => message.id === body.id)
        ?? messages.at(-1)
        ?? null;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw codedError(
        'MIAOSHOU_MCP_RESPONSE_NOT_JSON',
        'Miaoshou MCP response is not JSON',
      );
    }
  }

  async rpc(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    const response = await this.post({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });
    if (response?.error) {
      const error = codedError(
        'MIAOSHOU_MCP_RPC_FAILED',
        `Miaoshou MCP RPC failed: ${method}`,
      );
      error.rpcCode = Number.isInteger(response.error.code)
        ? response.error.code
        : null;
      throw error;
    }
    return response;
  }

  async ensureInitialized() {
    if (this.initialized) return this.initialized;
    this.initialized = (async () => {
      const response = await this.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: {
          name: 'tiktok-shop-data-platform',
          version: '0.1.0',
        },
      });
      this.protocolVersion = response?.result?.protocolVersion ?? null;
      if (!this.protocolVersion) {
        throw codedError(
          'MIAOSHOU_MCP_PROTOCOL_MISSING',
          'Miaoshou MCP protocol version missing',
        );
      }
      await this.post({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      });
      return response.result;
    })();
    try {
      return await this.initialized;
    } catch (error) {
      this.initialized = null;
      throw error;
    }
  }

  async callReadTool(toolName, params = {}) {
    await this.ensureInitialized();
    if (
      typeof toolName !== 'string'
      || !TOOL_NAME.test(toolName)
      || !this.allowedTools.has(toolName)
    ) {
      throw codedError(
        'MIAOSHOU_MCP_TOOL_NOT_ALLOWED',
        'Miaoshou MCP tool is not read-only allowlisted',
      );
    }
    if (
      typeof this.callWrapperTool !== 'string'
      || !TOOL_NAME.test(this.callWrapperTool)
    ) {
      throw codedError(
        'MIAOSHOU_MCP_WRAPPER_MISSING',
        'Miaoshou MCP call wrapper missing',
      );
    }
    const response = await this.rpc('tools/call', {
      name: this.callWrapperTool,
      arguments: { toolName, params },
    });
    if (response?.result?.isError === true) {
      throw codedError(
        'MIAOSHOU_MCP_TOOL_ERROR',
        'Miaoshou MCP tool returned an error',
      );
    }
    const decoded = decodedToolText(response?.result);
    if (
      decoded.json?.result !== 'success'
      || decoded.json?.code !== 'success'
    ) {
      throw codedError(
        'MIAOSHOU_MCP_TOOL_FAILED',
        'Miaoshou ERP tool did not return success',
      );
    }
    return {
      ...decoded,
      fetchedAt: this.clock().toISOString(),
      toolName,
    };
  }

  async callDirectReadTool(toolName, params = {}) {
    await this.ensureInitialized();
    if (
      typeof toolName !== 'string'
      || !TOOL_NAME.test(toolName)
      || !this.allowedDirectTools.has(toolName)
    ) {
      throw codedError(
        'MIAOSHOU_MCP_DIRECT_TOOL_NOT_ALLOWED',
        'Miaoshou MCP direct tool is not read-only allowlisted',
      );
    }
    const response = await this.rpc('tools/call', {
      name: toolName,
      arguments: params,
    });
    if (response?.result?.isError === true) {
      throw codedError(
        'MIAOSHOU_MCP_TOOL_ERROR',
        'Miaoshou MCP direct tool returned an error',
      );
    }
    const decoded = decodedToolText(response?.result);
    if (
      decoded.json?.result !== 'success'
      || decoded.json?.code !== 'success'
    ) {
      throw codedError(
        'MIAOSHOU_MCP_TOOL_FAILED',
        'Miaoshou ERP direct tool did not return success',
      );
    }
    return {
      ...decoded,
      fetchedAt: this.clock().toISOString(),
      toolName,
    };
  }

  async callControlledWriteTool(toolName, params = {}, approval = {}) {
    await this.ensureInitialized();
    if (
      typeof toolName !== 'string'
      || !TOOL_NAME.test(toolName)
      || !this.allowedWriteTools.has(toolName)
    ) {
      throw codedError(
        'MIAOSHOU_MCP_WRITE_NOT_ALLOWED',
        'Miaoshou MCP write tool is not in the controlled catalog',
      );
    }
    if (
      !/^[0-9a-f]{64}$/.test(approval?.planHash ?? '')
      || typeof approval?.approvedBy !== 'string'
      || !approval.approvedBy
    ) {
      throw codedError(
        'MIAOSHOU_MCP_WRITE_APPROVAL_REQUIRED',
        'controlled write requires approved exact plan',
      );
    }
    if (
      typeof this.callWrapperTool !== 'string'
      || !TOOL_NAME.test(this.callWrapperTool)
    ) {
      throw codedError(
        'MIAOSHOU_MCP_WRAPPER_MISSING',
        'Miaoshou MCP call wrapper missing',
      );
    }
    const response = await this.rpc('tools/call', {
      name: this.callWrapperTool,
      arguments: { toolName, params },
    });
    if (response?.result?.isError === true) {
      throw codedError(
        'MIAOSHOU_MCP_WRITE_OUTCOME_UNKNOWN',
        'Miaoshou MCP write returned an error response',
      );
    }
    const decoded = decodedToolText(response?.result);
    if (
      decoded.json?.result !== 'success'
      || decoded.json?.code !== 'success'
    ) {
      throw codedError(
        'MIAOSHOU_MCP_WRITE_OUTCOME_UNKNOWN',
        'Miaoshou ERP write did not return success',
      );
    }
    return {
      ...decoded,
      fetchedAt: this.clock().toISOString(),
      toolName,
    };
  }
}
