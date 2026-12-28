import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  SOURCE_CONNECTOR_CATALOG,
  validateConnectorCatalog,
} from '../source-platform/catalog.mjs';

const CATALOG_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/;
const TASK_ID = /^[a-z][a-z0-9_.-]{2,119}$/;
const STATES = new Set(['enabled', 'blocked', 'planned']);
const EXECUTION_MODES = new Set(['collector', 'derived']);
const TRIGGER_KINDS = new Set(['scheduled', 'manual', 'recovery']);
const RUN_STATUSES = new Set([
  'succeeded',
  'partial',
  'failed',
  'blocked',
  'skipped_overlap',
  'outcome_unknown',
]);
const FORBIDDEN_KEY =
  /^(?:token|accessToken|refreshToken|apiKey|secret|password|cookie|authorization|credential|credentials)$/i;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function assertNoCredentialFields(value, path = 'scheduleCatalog') {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      assertNoCredentialFields(child, `${path}[${index}]`);
    }
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`Schedule catalog credential field forbidden: ${path}.${key}`);
    }
    assertNoCredentialFields(child, `${path}.${key}`);
  }
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

export function buildScheduleCatalog(
  sourceCatalog = SOURCE_CONNECTOR_CATALOG,
) {
  validateConnectorCatalog(sourceCatalog);
  const tasks = [];
  for (const connector of sourceCatalog.connectors) {
    for (const capability of connector.capabilities) {
      if (capability.accessMode !== 'read_only') continue;
      const derived = capability.derivedFromCapability !== undefined;
      tasks.push({
        taskId: `${connector.id}.${capability.id}`,
        connectorId: connector.id,
        capabilityId: capability.id,
        dataset: capability.dataset,
        state: derived
          ? 'planned'
          : capability.state === 'permission_blocked'
            ? 'blocked'
            : capability.state,
        executionMode: derived ? 'derived' : 'collector',
        schedule: {
          timezone: 'UTC',
          intervalMinutes: capability.schedule.intervalMinutes,
          maximumAgeMinutes: capability.schedule.maximumAgeMinutes,
          missedRunPolicy: 'record_gap_only',
          catchUp: false,
          overlapPolicy: 'singleton',
          leaseSeconds: Math.max(
            300,
            Math.min(3600, capability.schedule.intervalMinutes * 60),
          ),
        },
        retry: {
          backoff: 'exponential',
          baseSeconds: 60,
          maximumSeconds: 3600,
          maximumAttempts: 3,
        },
        dependsOn: derived
          ? [`${connector.id}.${capability.derivedFromCapability}`]
          : [],
        internalOnly: true,
        externalWriteAllowed: false,
      });
    }
  }
  return deepFreeze({
    schemaVersion: 'schedule-task-catalog.v1',
    catalogVersion: sourceCatalog.catalogVersion,
    derivedFromSourceCatalogVersion: sourceCatalog.catalogVersion,
    tasks: tasks.sort((left, right) => left.taskId.localeCompare(right.taskId)),
  });
}

export const SCHEDULE_TASK_CATALOG = buildScheduleCatalog();
export const SCHEDULE_TASK_CATALOG_SHA256 = sha256Json(SCHEDULE_TASK_CATALOG);

export function validateScheduleCatalog(catalog = SCHEDULE_TASK_CATALOG) {
  if (
    !plainObject(catalog)
    || catalog.schemaVersion !== 'schedule-task-catalog.v1'
    || typeof catalog.catalogVersion !== 'string'
    || !CATALOG_VERSION.test(catalog.catalogVersion)
    || typeof catalog.derivedFromSourceCatalogVersion !== 'string'
    || !CATALOG_VERSION.test(catalog.derivedFromSourceCatalogVersion)
    || !Array.isArray(catalog.tasks)
    || catalog.tasks.length === 0
  ) {
    throw new Error('Schedule task catalog invalid');
  }
  assertNoCredentialFields(catalog);
  const taskIds = new Set();
  for (const task of catalog.tasks) {
    if (
      !plainObject(task)
      || typeof task.taskId !== 'string'
      || !TASK_ID.test(task.taskId)
    ) {
      throw new Error('Schedule task identity invalid');
    }
    if (taskIds.has(task.taskId)) {
      throw new Error(`Schedule task duplicate: ${task.taskId}`);
    }
    taskIds.add(task.taskId);
    if (!STATES.has(task.state)) {
      throw new Error(`Schedule task state invalid: ${task.taskId}`);
    }
    if (!EXECUTION_MODES.has(task.executionMode)) {
      throw new Error(`Schedule task execution mode invalid: ${task.taskId}`);
    }
    if (
      typeof task.connectorId !== 'string'
      || typeof task.capabilityId !== 'string'
      || typeof task.dataset !== 'string'
      || task.internalOnly !== true
      || task.externalWriteAllowed !== false
    ) {
      throw new Error(`Schedule task boundary invalid: ${task.taskId}`);
    }
    const schedule = task.schedule;
    if (
      !plainObject(schedule)
      || schedule.timezone !== 'UTC'
      || !positiveInteger(schedule.intervalMinutes)
      || schedule.intervalMinutes < 5
      || schedule.intervalMinutes > 10080
      || !positiveInteger(schedule.maximumAgeMinutes)
      || schedule.maximumAgeMinutes < schedule.intervalMinutes
      || schedule.maximumAgeMinutes > 43200
      || schedule.missedRunPolicy !== 'record_gap_only'
      || schedule.catchUp !== false
      || schedule.overlapPolicy !== 'singleton'
      || !positiveInteger(schedule.leaseSeconds)
      || schedule.leaseSeconds < 300
      || schedule.leaseSeconds > 3600
    ) {
      throw new Error(`Schedule task schedule invalid: ${task.taskId}`);
    }
    const retry = task.retry;
    if (
      !plainObject(retry)
      || retry.backoff !== 'exponential'
      || retry.baseSeconds !== 60
      || retry.maximumSeconds !== 3600
      || retry.maximumAttempts !== 3
    ) {
      throw new Error(`Schedule task retry policy invalid: ${task.taskId}`);
    }
    if (!Array.isArray(task.dependsOn)) {
      throw new Error(`Schedule task dependencies invalid: ${task.taskId}`);
    }
    if (
      task.executionMode === 'derived'
      && (task.state !== 'planned' || task.dependsOn.length !== 1)
    ) {
      throw new Error(`Derived schedule task invalid: ${task.taskId}`);
    }
  }
  for (const task of catalog.tasks) {
    for (const dependency of task.dependsOn) {
      if (!taskIds.has(dependency) || dependency === task.taskId) {
        throw new Error(`Schedule task dependency invalid: ${task.taskId}`);
      }
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const byId = new Map(catalog.tasks.map((task) => [task.taskId, task]));
  const visit = (taskId) => {
    if (visiting.has(taskId)) {
      throw new Error(`Schedule task dependency cycle: ${taskId}`);
    }
    if (visited.has(taskId)) return;
    visiting.add(taskId);
    for (const dependency of byId.get(taskId).dependsOn) visit(dependency);
    visiting.delete(taskId);
    visited.add(taskId);
  };
  for (const task of catalog.tasks) visit(task.taskId);
  return catalog;
}

export function scheduleCatalogSummary(catalog = SCHEDULE_TASK_CATALOG) {
  validateScheduleCatalog(catalog);
  return {
    taskCount: catalog.tasks.length,
    enabledTaskCount: catalog.tasks.filter((task) => task.state === 'enabled').length,
    blockedTaskCount: catalog.tasks.filter((task) => task.state === 'blocked').length,
    plannedTaskCount: catalog.tasks.filter((task) => task.state === 'planned').length,
    externalWriteTaskCount: catalog.tasks.filter(
      (task) => task.externalWriteAllowed,
    ).length,
  };
}

export function resolveScheduledTask(
  taskId,
  catalog = SCHEDULE_TASK_CATALOG,
) {
  validateScheduleCatalog(catalog);
  const task = catalog.tasks.find((candidate) => candidate.taskId === taskId);
  if (!task) throw new Error(`Scheduled task not found: ${taskId}`);
  return task;
}

export function requireRunnableTask(
  taskId,
  catalog = SCHEDULE_TASK_CATALOG,
) {
  const task = resolveScheduledTask(taskId, catalog);
  if (task.state !== 'enabled' || !task.internalOnly || task.externalWriteAllowed) {
    throw new Error(`Scheduled task unavailable: ${taskId}`);
  }
  return task;
}

export { RUN_STATUSES, TRIGGER_KINDS };
