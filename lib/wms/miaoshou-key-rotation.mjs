import { StringDecoder } from 'node:string_decoder';
import { DpapiCredentialVault } from './core/credential-vault.mjs';

export const MIAOSHOU_PROVIDER_CODE = 'miaoshou_erp';
export const MIAOSHOU_MCP_SECRET_NAME = 'mcp-key';
export const MIAOSHOU_MCP_CREDENTIAL_REF = 'dpapi:wms/miaoshou_erp';

export function normalizeMiaoshouMcpKey(value) {
  if (typeof value !== 'string') {
    throw new Error('Secret input must be text.');
  }
  const normalized = value.replace(/[\r\n]+$/u, '');
  if (normalized.trim().length === 0) {
    throw new Error('Secret input is empty.');
  }
  if (/[\r\n\0]/u.test(normalized)) {
    throw new Error('Secret input must be a single line.');
  }
  return normalized;
}

export function readHiddenSecret({
  input = process.stdin,
  output = process.stderr,
  prompt = 'Miaoshou MCP key (hidden): ',
} = {}) {
  return new Promise((resolve, reject) => {
    if (
      !input
      || input.isTTY !== true
      || typeof input.setRawMode !== 'function'
    ) {
      reject(new Error('Hidden input requires an interactive terminal.'));
      return;
    }

    const decoder = new StringDecoder('utf8');
    const characters = [];
    let rawModeEnabled = false;
    let settled = false;

    const cleanup = () => {
      if (rawModeEnabled) {
        try {
          input.setRawMode(false);
        } catch {
          // The terminal may already be closed while handling cancellation.
        }
        rawModeEnabled = false;
      }
      input.removeListener('data', onData);
      input.pause();
    };

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      characters.fill('\0');
      cleanup();
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      const text = typeof chunk === 'string'
        ? chunk
        : decoder.write(chunk);
      for (const character of text) {
        if (character === '\u0003') {
          output.write('\n');
          finish(new Error('Hidden input cancelled.'));
          return;
        }
        if (character === '\r' || character === '\n') {
          output.write('\n');
          const value = characters.join('');
          if (value.trim().length === 0) {
            finish(new Error('Secret input is empty.'));
            return;
          }
          finish(null, value);
          return;
        }
        if (character === '\u007f' || character === '\b') {
          if (characters.length > 0) {
            characters.pop();
            output.write('\b \b');
          }
          continue;
        }
        if (character < ' ' || character === '\u007f') {
          continue;
        }
        characters.push(character);
        output.write('*');
      }
    };

    try {
      output.write(prompt);
      input.setRawMode(true);
      rawModeEnabled = true;
      input.on('data', onData);
      input.resume();
    } catch {
      finish(new Error('Unable to enable hidden terminal input.'));
    }
  });
}

export async function rotateMiaoshouMcpKey({
  vault = new DpapiCredentialVault({
    providerCode: MIAOSHOU_PROVIDER_CODE,
  }),
  readSecret = readHiddenSecret,
} = {}) {
  if (
    !vault
    || typeof vault.setSecret !== 'function'
    || typeof vault.has !== 'function'
  ) {
    throw new Error('Credential vault is unavailable.');
  }
  if (typeof readSecret !== 'function') {
    throw new Error('Secret reader is unavailable.');
  }

  const existed = vault.has(MIAOSHOU_MCP_SECRET_NAME);
  const secret = normalizeMiaoshouMcpKey(await readSecret());
  vault.setSecret(MIAOSHOU_MCP_SECRET_NAME, secret);
  if (!vault.has(MIAOSHOU_MCP_SECRET_NAME)) {
    throw new Error('Credential write did not produce the expected file.');
  }
  return {
    ok: true,
    provider_code: MIAOSHOU_PROVIDER_CODE,
    secret_name: MIAOSHOU_MCP_SECRET_NAME,
    credential_ref: MIAOSHOU_MCP_CREDENTIAL_REF,
    replaced: existed,
  };
}
