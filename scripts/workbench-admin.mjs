import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import {
  WorkbenchAuthService,
} from '../workbench/auth-service.mjs';

const USAGE = [
  'Usage:',
  '  npm run workbench:admin -- bootstrap-owner --login=<login> [--display-name=<name>]',
  '  npm run workbench:admin -- create-member --actor=<uuid> --login=<login> --display-name=<name> [--role=member|owner]',
  '  npm run workbench:admin -- create-invite --actor=<uuid> --login=<login> --display-name=<name> [--role=member|owner] --output-file=<path> [--expires-minutes=2880]',
  '  npm run workbench:admin -- list-members --actor=<uuid>',
  '  npm run workbench:admin -- set-active --actor=<uuid> --member=<uuid> --active=true|false',
  '  npm run workbench:admin -- reset-password --actor=<uuid> --member=<uuid>',
  '  npm run workbench:admin -- recover-password --member=<uuid>',
  '',
  'Passwords are read from WORKBENCH_BOOTSTRAP_PASSWORD or WORKBENCH_NEW_PASSWORD,',
  'or from stdin. Passwords are never accepted as command-line arguments.',
].join('\n');

const COMMANDS = Object.freeze({
  'bootstrap-owner': {
    required: ['login'],
    optional: ['display-name'],
  },
  'create-member': {
    required: ['actor', 'login', 'display-name'],
    optional: ['role'],
  },
  'create-invite': {
    required: ['actor', 'login', 'display-name', 'output-file'],
    optional: ['role', 'expires-minutes'],
  },
  'list-members': {
    required: ['actor'],
    optional: [],
  },
  'set-active': {
    required: ['actor', 'member', 'active'],
    optional: [],
  },
  'reset-password': {
    required: ['actor', 'member'],
    optional: [],
  },
  'recover-password': {
    required: ['member'],
    optional: [],
  },
});

export class WorkbenchAdminArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkbenchAdminArgumentError';
  }
}

export function parseAdminArguments(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new WorkbenchAdminArgumentError('Command is required');
  }
  const [command, ...rest] = argv;
  const definition = COMMANDS[command];
  if (!definition) {
    throw new WorkbenchAdminArgumentError(`Unknown command: ${command}`);
  }
  const allowed = new Set([
    ...definition.required,
    ...definition.optional,
  ]);
  const options = new Map();
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!argument.startsWith('--') || argument === '--') {
      throw new WorkbenchAdminArgumentError(`Unexpected argument: ${argument}`);
    }
    const equals = argument.indexOf('=');
    const name = equals === -1
      ? argument.slice(2)
      : argument.slice(2, equals);
    const value = equals === -1
      ? rest[index + 1]
      : argument.slice(equals + 1);
    if (equals === -1) index += 1;
    if (!allowed.has(name)) {
      throw new WorkbenchAdminArgumentError(`Unsupported option: --${name}`);
    }
    if (options.has(name)) {
      throw new WorkbenchAdminArgumentError(`Duplicate option: --${name}`);
    }
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new WorkbenchAdminArgumentError(`Option requires a value: --${name}`);
    }
    options.set(name, value);
  }
  for (const required of definition.required) {
    if (!options.has(required)) {
      throw new WorkbenchAdminArgumentError(
        `Missing required option: --${required}`,
      );
    }
  }
  return { command, options };
}

function parseBoolean(value, label) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new WorkbenchAdminArgumentError(`${label} must be true or false`);
}

function parsePositiveMinutes(value, label) {
  if (!/^\d+$/u.test(String(value ?? ''))) {
    throw new WorkbenchAdminArgumentError(`${label} must be a positive integer`);
  }
  const minutes = Number(value);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 43_200) {
    throw new WorkbenchAdminArgumentError(`${label} must be 1-43200 minutes`);
  }
  return minutes;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/u, '');
}

async function readPassword(environmentName) {
  if (typeof process.env[environmentName] === 'string'
      && process.env[environmentName].length > 0) {
    return process.env[environmentName];
  }
  const password = await readStdin();
  if (!password) {
    throw new WorkbenchAdminArgumentError(
      `Password missing from ${environmentName} and stdin`,
    );
  }
  return password;
}

function checkedInviteOutputPath(value) {
  const resolved = path.resolve(String(value ?? ''));
  if (
    path.extname(resolved).toLowerCase() !== '.json'
    || !resolved.toLowerCase().startsWith('d:\\codex\\')
  ) {
    throw new WorkbenchAdminArgumentError(
      'Invite output file must be a .json path under D:\\codex',
    );
  }
  return resolved;
}

async function writePrivateJson(filePath, document) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(
      temporary,
      `${JSON.stringify(document, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    );
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
  return filePath;
}

function safeOutput(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function runCommand({ command, options }, service) {
  if (command === 'bootstrap-owner') {
    const password = await readPassword('WORKBENCH_BOOTSTRAP_PASSWORD');
    return {
      command,
      ...(await service.bootstrapOwner({
        loginName: options.get('login'),
        password,
        displayName: options.get('display-name') ?? null,
      })),
    };
  }
  if (command === 'create-member') {
    const password = await readPassword('WORKBENCH_NEW_PASSWORD');
    return {
      command,
      ...(await service.createMember({
        actorMemberId: options.get('actor'),
        loginName: options.get('login'),
        password,
        displayName: options.get('display-name'),
        memberRole: options.get('role') ?? 'member',
      })),
    };
  }
  if (command === 'create-invite') {
    const invite = await service.createInvite({
      actorMemberId: options.get('actor'),
      loginName: options.get('login'),
      displayName: options.get('display-name'),
      memberRole: options.get('role') ?? 'member',
      expiresInSeconds: options.has('expires-minutes')
        ? parsePositiveMinutes(
          options.get('expires-minutes'),
          '--expires-minutes',
        ) * 60
        : undefined,
    });
    const inviteFile = checkedInviteOutputPath(options.get('output-file'));
    await writePrivateJson(inviteFile, {
      schema_version: 1,
      login_name: invite.loginName,
      invite_token: invite.inviteToken,
      expires_at: invite.expiresAt,
      invite_id: invite.inviteId,
    });
    return {
      command,
      ok: true,
      inviteId: invite.inviteId,
      loginName: invite.loginName,
      displayName: invite.displayName,
      memberRole: invite.memberRole,
      expiresAt: invite.expiresAt,
      inviteFile,
    };
  }
  if (command === 'list-members') {
    const members = await service.listMembers({
      actorMemberId: options.get('actor'),
    });
    return { command, ok: true, members };
  }
  if (command === 'set-active') {
    return {
      command,
      ok: true,
      ...(await service.setMemberActive({
        actorMemberId: options.get('actor'),
        targetMemberId: options.get('member'),
        active: parseBoolean(options.get('active'), '--active'),
      })),
    };
  }
  if (command === 'reset-password' || command === 'recover-password') {
    const password = await readPassword('WORKBENCH_NEW_PASSWORD');
    return {
      command,
      ok: true,
      ...(await service.resetMemberPassword({
        actorMemberId: command === 'reset-password'
          ? options.get('actor')
          : null,
        targetMemberId: options.get('member'),
        newPassword: password,
        localRecovery: command === 'recover-password',
      })),
    };
  }
  throw new WorkbenchAdminArgumentError(`Unhandled command: ${command}`);
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (argv.length === 0) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let parsed;
  try {
    parsed = parseAdminArguments(argv);
  } catch (error) {
    process.stderr.write(
      `Workbench admin arguments failed: ${error.message}\n`,
    );
    return 2;
  }
  const pool = getPool();
  const service = new WorkbenchAuthService({ pool });
  try {
    safeOutput(await runCommand(parsed, service));
    return 0;
  } catch (error) {
    process.stderr.write(
      `Workbench admin failed: ${error?.message ?? 'unknown error'}\n`,
    );
    return 1;
  } finally {
    await closePool();
  }
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  process.exitCode = await main();
}
