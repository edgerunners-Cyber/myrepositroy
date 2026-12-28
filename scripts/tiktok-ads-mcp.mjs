import { pathToFileURL } from 'node:url';
import {
  assertReadOnlyTool,
  withTikTokAdsMcp,
} from '../lib/tiktok-ads-mcp-client.mjs';

function parseArguments(argv) {
  let action = null;
  let toolName = null;
  let toolArguments = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--catalog') {
      action = 'catalog';
      continue;
    }
    if (argument === '--inspect') {
      action = 'inspect';
      toolName = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (argument === '--call') {
      action = 'call';
      toolName = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (argument === '--args') {
      toolArguments = JSON.parse(argv[index + 1] ?? '{}');
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  return { action, toolName, toolArguments };
}

export async function runTikTokAdsMcpCli(argv = process.argv.slice(2)) {
  const { action, toolName, toolArguments } = parseArguments(argv);
  if (!action) {
    throw new Error('Use --catalog, --inspect <tool>, or --call <tool>');
  }
  if ((action === 'inspect' || action === 'call') && !toolName) {
    throw new Error(`--${action} requires a tool name`);
  }
  if (action === 'call') {
    assertReadOnlyTool(toolName);
  }
  return withTikTokAdsMcp(async (client) => {
    if (action === 'catalog') {
      return client.listTools().map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }));
    }
    if (action === 'inspect') {
      const tool = client.listTools().find((item) => item.name === toolName);
      if (!tool) {
        throw new Error(`TikTok Ads MCP tool not found: ${toolName}`);
      }
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      };
    }
    return client.callTool(toolName, toolArguments);
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await runTikTokAdsMcpCli();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
