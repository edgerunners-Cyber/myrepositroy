import fs from 'node:fs/promises';
import path from 'node:path';
import { verifyParquetExport } from '../lib/parquet-verifier.mjs';
import { paths } from '../lib/runtime.mjs';

async function latestExportDirectory() {
  const entries = await fs.readdir(paths.parquet, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('current-'))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  if (!directories[0]) {
    throw new Error(`No Parquet exports found under ${paths.parquet}`);
  }
  return path.join(paths.parquet, directories[0]);
}

const argument = process.argv[2];
const exportDirectory = argument
  ? path.resolve(argument.endsWith('manifest.json') ? path.dirname(argument) : argument)
  : await latestExportDirectory();
const verification = await verifyParquetExport(exportDirectory);
const verificationPath = path.join(exportDirectory, 'verification.json');
await fs.writeFile(
  verificationPath,
  `${JSON.stringify(verification, null, 2)}\n`,
  'utf8',
);
console.log(
  JSON.stringify({
    ok: verification.ok,
    export_id: verification.export_id,
    export_directory: exportDirectory,
    totals: verification.totals,
    checks: verification.checks,
    errors: verification.errors,
  }),
);
if (!verification.ok) {
  process.exitCode = 1;
}
