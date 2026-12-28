import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const scheduledRuntimeConfig = path.join(
  projectRoot,
  '.runtime',
  'pwsh-path.txt',
);

export function resolvePwshExecutable() {
  const explicit = process.env.TIKTOK_SHOP_PWSH_PATH?.trim();
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`Configured PowerShell executable missing: ${explicit}`);
    }
    return explicit;
  }

  try {
    const configured = fs.readFileSync(scheduledRuntimeConfig, 'utf8').trim();
    if (configured && fs.existsSync(configured)) {
      return configured;
    }
  } catch {
    // First registration creates the scheduled runtime path.
  }

  const stableCandidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
  ];
  const stable = stableCandidates.find((candidate) => fs.existsSync(candidate));
  if (stable) {
    return stable;
  }

  const packageRoot = 'C:\\Program Files\\WindowsApps';
  try {
    const candidates = fs
      .readdirSync(packageRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name.startsWith('OpenAI.CodexPrimaryRuntime.v'),
      )
      .map((entry) => {
        const candidate = path.join(
          packageRoot,
          entry.name,
          'dependencies',
          'native',
          'powershell',
          'pwsh.exe',
        );
        return { candidate, mtimeMs: fs.statSync(candidate).mtimeMs };
      })
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
    if (candidates[0]) {
      return candidates[0].candidate;
    }
  } catch {
    // Packaged Windows apps can block enumeration. Interactive sessions may
    // still resolve a PATH-installed pwsh executable.
  }

  return 'pwsh';
}
