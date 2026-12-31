import { spawnSync } from 'node:child_process';

import { resolvePwshExecutable } from '../pwsh.mjs';

export const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
export const DEEPSEEK_MODEL = 'deepseek-chat';
export const DEEPSEEK_SECRET_PATH =
  'D:\\codex\\app-data\\tiktok-shop-platform\\secrets\\control-plane\\legacy-listing-workflow-20261217.dpapi';

const MINIMUM_KEY_LENGTH = 16;
const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export class DeepSeekClientError extends Error {
  constructor(code, message = code, cause = undefined) {
    super(message, { cause });
    this.name = 'DeepSeekClientError';
    this.code = code;
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function safeErrorCode(value, fallback) {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/gu, '_')
    .replace(/^_+/u, '')
    .slice(0, 120);
  return /^[A-Z][A-Z0-9_.:-]{2,119}$/u.test(normalized)
    ? normalized
    : fallback;
}

function checkedText(value, label, maximum) {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > maximum
  ) {
    throw new DeepSeekClientError(
      'DEEPSEEK_REQUEST_INVALID',
      `${label} invalid`,
    );
  }
  return value;
}

function checkedNumber(value, label, minimum, maximum) {
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || value < minimum
    || value > maximum
  ) {
    throw new DeepSeekClientError(
      'DEEPSEEK_REQUEST_INVALID',
      `${label} invalid`,
    );
  }
  return value;
}

function checkedInteger(value, label, minimum, maximum) {
  if (
    !Number.isSafeInteger(value)
    || value < minimum
    || value > maximum
  ) {
    throw new DeepSeekClientError(
      'DEEPSEEK_REQUEST_INVALID',
      `${label} invalid`,
    );
  }
  return value;
}

export function readDeepSeekKey({
  secretPath = DEEPSEEK_SECRET_PATH,
  environment = process.env,
  spawnSyncImpl = spawnSync,
  powershellExecutable = resolvePwshExecutable(),
} = {}) {
  if (
    typeof secretPath !== 'string'
    || !secretPath.toLowerCase().startsWith('d:\\codex\\')
  ) {
    throw new DeepSeekClientError(
      'DEEPSEEK_CREDENTIAL_PATH_INVALID',
      'DeepSeek credential path must stay under D:\\codex',
    );
  }
  const script = [
    "$ErrorView='ConciseView'",
    'Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop',
    '$bytes=[IO.File]::ReadAllBytes($env:VAULT_TARGET)',
    '$plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '$json=[Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json',
    '[Console]::Out.Write([string]$json.deepseek_key)',
  ].join(';');
  const result = spawnSyncImpl(
    powershellExecutable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...environment, VAULT_TARGET: secretPath },
    },
  );
  const key = String(result.stdout ?? '').trim();
  if (result.error || result.status !== 0 || key.length < MINIMUM_KEY_LENGTH) {
    throw new DeepSeekClientError(
      'DEEPSEEK_CREDENTIAL_UNAVAILABLE',
      'Existing hidden DeepSeek credential is unavailable',
      result.error,
    );
  }
  return key;
}

export async function requestDeepSeekJson({
  systemPrompt,
  userPayload,
  model = DEEPSEEK_MODEL,
  endpoint = DEEPSEEK_ENDPOINT,
  temperature = 0.2,
  maxTokens = 4_000,
  timeoutMs = 90_000,
  retries = 2,
  keyProvider = readDeepSeekKey,
  transport = fetch,
  sleep = wait,
} = {}) {
  checkedText(systemPrompt, 'systemPrompt', 30_000);
  checkedText(model, 'model', 120);
  checkedNumber(temperature, 'temperature', 0, 2);
  checkedInteger(maxTokens, 'maxTokens', 1, 32_000);
  checkedInteger(timeoutMs, 'timeoutMs', 1_000, 300_000);
  checkedInteger(retries, 'retries', 0, 5);
  if (userPayload === undefined || userPayload === null) {
    throw new DeepSeekClientError(
      'DEEPSEEK_REQUEST_INVALID',
      'userPayload is required',
    );
  }
  let serializedPayload;
  try {
    serializedPayload = JSON.stringify(userPayload);
  } catch {
    throw new DeepSeekClientError(
      'DEEPSEEK_REQUEST_INVALID',
      'userPayload must be JSON-serializable',
    );
  }
  if (!serializedPayload || serializedPayload.length > 120_000) {
    throw new DeepSeekClientError(
      'DEEPSEEK_REQUEST_INVALID',
      'userPayload is empty or too large',
    );
  }
  const apiKey = await keyProvider();
  if (typeof apiKey !== 'string' || apiKey.length < MINIMUM_KEY_LENGTH) {
    throw new DeepSeekClientError(
      'DEEPSEEK_CREDENTIAL_UNAVAILABLE',
      'DeepSeek key provider returned an invalid value',
    );
  }
  const body = {
    model,
    temperature,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: serializedPayload },
    ],
  };

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await transport(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response?.ok) {
        const code = `DEEPSEEK_HTTP_${Number(response?.status) || 0}`;
        const error = new DeepSeekClientError(
          code,
          `DeepSeek request failed with HTTP ${Number(response?.status) || 0}`,
        );
        error.retryable = RETRYABLE_HTTP_STATUSES.has(Number(response?.status));
        if (error.retryable && attempt < retries) {
          lastError = error;
          await sleep((attempt + 1) * 1_000);
          continue;
        }
        throw error;
      }
      let document;
      try {
        document = await response.json();
      } catch (error) {
        throw new DeepSeekClientError(
          'DEEPSEEK_RESPONSE_JSON_INVALID',
          'DeepSeek response envelope is not valid JSON',
          error,
        );
      }
      const content = document?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new DeepSeekClientError(
          'DEEPSEEK_CONTENT_MISSING',
          'DeepSeek response content is missing',
        );
      }
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch (error) {
        throw new DeepSeekClientError(
          'DEEPSEEK_JSON_INVALID',
          'DeepSeek response content is not a JSON object',
          error,
        );
      }
      if (
        parsed === null
        || typeof parsed !== 'object'
        || Array.isArray(parsed)
      ) {
        throw new DeepSeekClientError(
          'DEEPSEEK_JSON_INVALID',
          'DeepSeek response content must be a JSON object',
        );
      }
      return {
        document: parsed,
        model: typeof document.model === 'string' ? document.model : model,
        responseId: typeof document.id === 'string' ? document.id : null,
        usage: document.usage && typeof document.usage === 'object'
          ? {
            promptTokens: Number(document.usage.prompt_tokens) || 0,
            completionTokens: Number(document.usage.completion_tokens) || 0,
            totalTokens: Number(document.usage.total_tokens) || 0,
          }
          : null,
      };
    } catch (error) {
      const normalized = error instanceof DeepSeekClientError
        ? error
        : new DeepSeekClientError(
          safeErrorCode(error?.code, 'DEEPSEEK_REQUEST_FAILED'),
          'DeepSeek transport request failed',
          error,
        );
      if (!(error instanceof DeepSeekClientError)) {
        normalized.retryable = true;
      }
      lastError = normalized;
      if (
        attempt < retries
        && normalized.retryable === true
      ) {
        await sleep((attempt + 1) * 1_000);
        continue;
      }
      throw normalized;
    }
  }
  throw lastError ?? new DeepSeekClientError(
    'DEEPSEEK_REQUEST_FAILED',
    'DeepSeek request failed',
  );
}
