import { withTikTokAdsMcp } from '../lib/tiktok-ads-mcp-client.mjs';

function responseText(result) {
  return Array.isArray(result?.content)
    ? result.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
        .join('\n')
    : '';
}

const startedAt = Date.now();
try {
  const result = await withTikTokAdsMcp((client) =>
    client.callTool('auth_advertiser_get', {}),
  );
  const text = responseText(result);
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The probe reports parseability without echoing raw response content.
  }
  const rows = Array.isArray(parsed?.data?.list) ? parsed.data.list : [];
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: parsed?.code === 0,
        api_code: parsed?.code ?? null,
        api_message: parsed?.message ?? null,
        authorized_advertisers: rows.length,
        response_parseable: parsed !== null,
        duration_ms: Date.now() - startedAt,
      },
      null,
      2,
    )}\n`,
  );
  if (parsed?.code !== 0) {
    process.exitCode = 1;
  }
} catch (error) {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        duration_ms: Date.now() - startedAt,
      },
      null,
      2,
    )}\n`,
  );
  process.exitCode = 1;
}
