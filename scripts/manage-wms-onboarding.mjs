import { closePool, getPool } from '../lib/postgres.mjs';
import {
  WmsProviderOnboardingService,
} from '../lib/wms/provider-onboarding.mjs';

const COMMANDS = new Set([
  'init',
  'list',
  'show',
  'assign',
  'protocol',
  'register-account',
  'verify',
  'activate',
  'pause',
  'resume',
]);

function parseArguments(argv) {
  const [command = 'list', ...rest] = argv;
  if (!COMMANDS.has(command)) {
    throw new Error(
      'Command must be init, list, show, assign, protocol, register-account, verify, activate, pause or resume',
    );
  }
  const options = {};
  for (const argument of rest) {
    if (!argument.startsWith('--') || !argument.includes('=')) {
      throw new Error(`Expected --name=value argument: ${argument}`);
    }
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator);
    const value = argument.slice(separator + 1);
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(name) || value.length === 0) {
      throw new Error(`Invalid argument: ${argument}`);
    }
    if (Object.hasOwn(options, name)) {
      throw new Error(`Duplicate argument: --${name}`);
    }
    options[name] = value;
  }
  return { command, options };
}

function required(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`--${name}=... is required`);
  }
  return value;
}

function optional(options, name, fallback = null) {
  return options[name] ?? fallback;
}

function rejectUnknown(options, allowed) {
  const unknown = Object.keys(options).filter((name) => !allowed.includes(name));
  if (unknown.length) {
    throw new Error(`Unsupported option: --${unknown[0]}`);
  }
}

async function run(command, options, service) {
  if (command === 'init') {
    rejectUnknown(options, [
      'display-name',
      'system-category',
      'region',
      'timezone',
      'default-currency',
      'actor',
    ]);
    return service.createDraft({
      displayName: required(options, 'display-name'),
      systemCategory: optional(options, 'system-category', 'external_wms'),
      region: optional(options, 'region', 'SG'),
      timezone: optional(options, 'timezone', 'Asia/Singapore'),
      defaultCurrency: optional(options, 'default-currency', 'SGD'),
      actor: required(options, 'actor'),
    });
  }
  if (command === 'list') {
    rejectUnknown(options, ['stage', 'limit']);
    return {
      ok: true,
      items: await service.list({
        stage: optional(options, 'stage'),
        limit: Number(optional(options, 'limit', '100')),
      }),
    };
  }
  if (command === 'show') {
    rejectUnknown(options, ['onboarding-id']);
    return {
      ok: true,
      item: await service.get(required(options, 'onboarding-id')),
    };
  }
  if (command === 'assign') {
    rejectUnknown(options, [
      'onboarding-id',
      'provider-code',
      'display-name',
      'actor',
    ]);
    return service.assignIdentity({
      onboardingId: required(options, 'onboarding-id'),
      providerCode: required(options, 'provider-code'),
      displayName: optional(options, 'display-name'),
      actor: required(options, 'actor'),
    });
  }
  if (command === 'protocol') {
    rejectUnknown(options, ['onboarding-id', 'actor', 'reason-code']);
    return service.recordProtocol({
      onboardingId: required(options, 'onboarding-id'),
      actor: required(options, 'actor'),
      reasonCode: optional(
        options,
        'reason-code',
        'MANIFEST_AND_ADAPTER_VALIDATED',
      ),
    });
  }
  if (command === 'register-account') {
    rejectUnknown(options, [
      'onboarding-id',
      'external-tenant-id',
      'account-display-name',
      'actor',
    ]);
    return service.registerAccount({
      onboardingId: required(options, 'onboarding-id'),
      externalTenantId: required(options, 'external-tenant-id'),
      accountDisplayName: optional(options, 'account-display-name'),
      actor: required(options, 'actor'),
    });
  }
  if (command === 'verify') {
    rejectUnknown(options, [
      'onboarding-id',
      'evidence-sha256',
      'actor',
      'reason-code',
    ]);
    return service.recordVerification({
      onboardingId: required(options, 'onboarding-id'),
      evidenceSha256: required(options, 'evidence-sha256'),
      actor: required(options, 'actor'),
      reasonCode: optional(
        options,
        'reason-code',
        'READ_ONLY_VERIFICATION_ACCEPTED',
      ),
    });
  }
  if (command === 'activate') {
    rejectUnknown(options, [
      'onboarding-id',
      'evidence-sha256',
      'actor',
      'reason-code',
    ]);
    return service.activate({
      onboardingId: required(options, 'onboarding-id'),
      evidenceSha256: required(options, 'evidence-sha256'),
      actor: required(options, 'actor'),
      reasonCode: optional(
        options,
        'reason-code',
        'INDEPENDENT_ACTIVATION_APPROVED',
      ),
    });
  }
  if (command === 'resume') {
    rejectUnknown(options, [
      'onboarding-id',
      'evidence-sha256',
      'actor',
      'reason-code',
    ]);
    return service.resume({
      onboardingId: required(options, 'onboarding-id'),
      evidenceSha256: required(options, 'evidence-sha256'),
      actor: required(options, 'actor'),
      reasonCode: optional(
        options,
        'reason-code',
        'READ_ONLY_OPERATION_RESUMED',
      ),
    });
  }
  rejectUnknown(options, ['onboarding-id', 'actor', 'reason-code']);
  return service.pause({
    onboardingId: required(options, 'onboarding-id'),
    actor: required(options, 'actor'),
    reasonCode: required(options, 'reason-code'),
  });
}

async function main() {
  const { command, options } = parseArguments(process.argv.slice(2));
  const pool = getPool();
  const service = new WmsProviderOnboardingService({ pool });
  const result = await run(command, options, service);
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `${error?.code && /^[A-Z0-9_.:-]+$/.test(error.code) ? `${error.code}: ` : ''}${error?.message ?? 'WMS onboarding failed'}\n`,
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
