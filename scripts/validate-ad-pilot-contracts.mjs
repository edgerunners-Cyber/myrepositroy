import { readJson, validateWithContract } from '../lib/ad-pilot-contracts.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const cases = [
  {
    id: 'parameter_card',
    schema:
      'pilot/SG-AD-PILOT-001/schemas/parameter-card-v1.schema.json',
    data: 'pilot/SG-AD-PILOT-001/parameter-card.json',
  },
  {
    id: 'launch_approval',
    schema:
      'pilot/SG-AD-PILOT-001/schemas/launch-approval-record-v1.schema.json',
    data: 'pilot/SG-AD-PILOT-001/approval-record.json',
  },
  {
    id: 'paused_creation_approval',
    schema:
      'pilot/SG-AD-PILOT-001/schemas/paused-creation-approval-record-v1.schema.json',
    data: 'pilot/SG-AD-PILOT-001/creation-approval-record.json',
  },
  {
    id: 'synthetic_ad_report',
    schema:
      'pilot/SG-AD-PILOT-001/contracts/ad-daily-report-v1.schema.json',
    data: 'pilot/SG-AD-PILOT-001/examples/synthetic-example.json',
  },
];

try {
  const results = cases.map((item) => ({
    id: item.id,
    schema: item.schema,
    data: item.data,
    ...validateWithContract(
      projectRoot,
      item.schema,
      readJson(projectRoot, item.data),
    ),
  }));
  const summary = {
    contract_count: results.length,
    valid_count: results.filter((result) => result.valid).length,
    invalid_count: results.filter((result) => !result.valid).length,
    valid: results.every((result) => result.valid),
  };
  console.log(
    process.argv.includes('--quiet')
      ? JSON.stringify(summary)
      : JSON.stringify({ summary, results }, null, 2),
  );
  if (!summary.valid) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
