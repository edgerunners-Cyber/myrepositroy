import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  COLLABORATION_CATALOG,
  COLLABORATION_CATALOG_SHA256,
  collaborationCatalogSummary,
  resolveRouteForCategory,
  validateCollaborationCatalog,
} from '../collaboration-platform/catalog.mjs';
import { CollaborationPlatformService } from '../collaboration-platform/service.mjs';
import { CollaborationPlatformWorker } from '../collaboration-platform/worker.mjs';

const FIXED_TIME = '2026-12-28T00:00:00.000Z';
const SG_SHOP_ID = '8647084055408379024';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function mutableCatalog() {
  return structuredClone(COLLABORATION_CATALOG);
}

function sourceCandidate(index = 1) {
  return {
    source_domain: 'business_platform',
    source_entity_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    category: 'approval_pending',
    priority: 'high',
    summary_code: 'approval.pending',
    evidence_sha256s: [HASH_A],
    scope_shop_id: SG_SHOP_ID,
    source_observed_at: '2026-12-27T23:00:00.000Z',
  };
}

function collaborationPool() {
  const releases = [];
  const todos = [];
  const routes = [];
  const sourceRows = [];
  let verificationRow = {
    migration_present: true,
    enabled_guards: 6,
    zero_write_constraints: 4,
  };

  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT set_config(')
      && query.includes("'collaboration.")
    ) {
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT release_id, catalog_sha256, active')
      && query.includes('FROM collaboration_platform.catalog_release')
    ) {
      const release = releases.find(
        (candidate) => candidate.catalogVersion === parameters[0],
      );
      return {
        rows: release
          ? [{
            release_id: release.releaseId,
            catalog_sha256: release.catalogSha256,
            active: release.active,
          }]
          : [],
      };
    }
    if (
      query.startsWith('UPDATE collaboration_platform.catalog_release')
      && query.includes('SET active = false')
    ) {
      for (const release of releases) {
        if (release.active) release.active = false;
      }
      return { rows: [] };
    }
    if (
      query.startsWith('INSERT INTO collaboration_platform.catalog_release')
    ) {
      releases.push({
        releaseId: parameters[0],
        catalogVersion: parameters[1],
        catalogSha256: parameters[2],
        categoryCount: parameters[3],
        routeCount: parameters[4],
        externalNotificationRouteCount: parameters[5],
        approvalAuthorityCount: parameters[6],
        dispatchAuthorityCount: parameters[7],
        catalog: JSON.parse(parameters[8]),
        active: true,
      });
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT catalog_version, catalog_sha256')
      && query.includes('FROM collaboration_platform.catalog_release')
      && query.includes('WHERE active = true')
    ) {
      const release = releases.find((candidate) => candidate.active);
      return {
        rows: release
          ? [{
            catalog_version: release.catalogVersion,
            catalog_sha256: release.catalogSha256,
          }]
          : [],
      };
    }
    if (query.includes('WITH candidates AS')) {
      const limit = parameters[0];
      const shopId = parameters[1];
      return {
        rows: sourceRows
          .filter(
            (row) => row.scope_shop_id === null || row.scope_shop_id === shopId,
          )
          .slice(0, limit),
      };
    }
    if (
      query.startsWith('SELECT todo_id, dedupe_key')
      && query.includes('FROM collaboration_platform.todo')
      && query.includes("WHERE status IN ('open', 'acknowledged')")
    ) {
      return {
        rows: todos
          .filter(
            (todo) => (
              ['open', 'acknowledged'].includes(todo.status)
              && (
                todo.scope_shop_id === parameters[0]
                || todo.scope_shop_id === null
              )
            ),
          )
          .sort((left, right) => left.todo_id.localeCompare(right.todo_id)),
      };
    }
    if (query.startsWith('INSERT INTO collaboration_platform.todo')) {
      const dedupeKey = parameters[1];
      if (todos.some((todo) => todo.dedupe_key === dedupeKey)) {
        return { rows: [] };
      }
      const todo = {
        todo_id: parameters[0],
        dedupe_key: dedupeKey,
        source_domain: parameters[2],
        source_entity_id: parameters[3],
        category: parameters[4],
        priority: parameters[5],
        status: 'open',
        scope_region: parameters[6],
        scope_shop_id: parameters[7],
        summary_code: parameters[8],
        evidence_sha256s: JSON.parse(parameters[9]),
        external_writes: 0,
        created_at: parameters[10],
        updated_at: parameters[10],
        resolved_at: null,
      };
      todos.push(todo);
      return { rows: [{ todo_id: todo.todo_id }] };
    }
    if (
      query.startsWith('SELECT todo_id, source_domain, source_entity_id')
      && query.includes('WHERE ($1::text IS NULL OR status = $1)')
    ) {
      const rows = todos
        .filter(
          (todo) => (
            (parameters[0] === null || todo.status === parameters[0])
            && (parameters[1] === null || todo.category === parameters[1])
            && (parameters[2] === null || todo.scope_shop_id === parameters[2])
          ),
        )
        .slice(0, parameters[3]);
      return { rows };
    }
    if (
      query.startsWith('SELECT route_intent_id, todo_id, route_code')
      && query.includes('FROM collaboration_platform.route_intent')
      && query.includes('WHERE todo_id = $1')
    ) {
      const route = routes.find((candidate) => (
        candidate.todo_id === parameters[0]
      ));
      return { rows: route ? [route] : [] };
    }
    if (
      query.startsWith('SELECT route_intent_id, todo_id, route_code')
      && query.includes('WHERE ($1::uuid IS NULL OR todo_id = $1)')
    ) {
      return {
        rows: routes
          .filter(
            (route) => parameters[0] === null || route.todo_id === parameters[0],
          )
          .slice(0, parameters[1]),
      };
    }
    if (
      query.startsWith('SELECT todo_id, source_domain, source_entity_id')
      && query.includes('WHERE todo_id = $1')
    ) {
      const todo = todos.find((candidate) => candidate.todo_id === parameters[0]);
      return { rows: todo ? [todo] : [] };
    }
    if (
      query.startsWith('INSERT INTO collaboration_platform.route_intent')
    ) {
      const route = {
        route_intent_id: parameters[0],
        todo_id: parameters[1],
        route_code: parameters[2],
        target_queue: parameters[3],
        delivery_mode: 'internal_pull',
        status: 'ready',
        evidence_sha256s: JSON.parse(parameters[4]),
        external_writes: 0,
        created_at: parameters[5],
      };
      routes.push(route);
      return { rows: [route] };
    }
    if (query.startsWith('UPDATE collaboration_platform.todo')) {
      const todo = todos.find((candidate) => (
        candidate.todo_id === parameters[0]
        && !['completed', 'dismissed'].includes(candidate.status)
      ));
      if (!todo) return { rows: [] };
      if (query.includes("SET status = 'dismissed'")) {
        todo.status = 'dismissed';
        todo.updated_at = parameters[1];
        todo.resolved_at = parameters[1];
        return { rows: [todo] };
      }
      todo.status = parameters[1];
      todo.updated_at = parameters[2];
      todo.resolved_at = parameters[3];
      return { rows: [todo] };
    }
    if (query.includes('AS active_catalog_version')) {
      const active = releases.find((release) => release.active) ?? null;
      return {
        rows: [{
          active_catalog_version: active?.catalogVersion ?? null,
          active_catalog_sha256: active?.catalogSha256 ?? null,
          category_count: active?.categoryCount ?? 0,
          route_count: active?.routeCount ?? 0,
          external_notification_route_count:
            active?.externalNotificationRouteCount ?? 0,
          approval_authority_count: active?.approvalAuthorityCount ?? 0,
          dispatch_authority_count: active?.dispatchAuthorityCount ?? 0,
          active_catalog_releases:
            releases.filter((release) => release.active).length,
          open_todos: todos.filter((todo) => todo.status === 'open').length,
          acknowledged_todos: todos.filter(
            (todo) => todo.status === 'acknowledged',
          ).length,
          completed_todos: todos.filter(
            (todo) => todo.status === 'completed',
          ).length,
          dismissed_todos: todos.filter(
            (todo) => todo.status === 'dismissed',
          ).length,
          todos_created_24h: todos.length,
          route_intents: routes.length,
          route_intents_24h: routes.length,
          external_write_todos: todos.filter(
            (todo) => todo.external_writes !== 0,
          ).length,
          external_write_routes: routes.filter(
            (route) => route.external_writes !== 0,
          ).length,
          external_write_actions: 0,
        }],
      };
    }
    if (query.includes('AS migration_present')) {
      return { rows: [verificationRow] };
    }
    throw new Error(`Unexpected collaboration query: ${query}`);
  }

  const client = {
    release() {},
    async query(sql, parameters) {
      return handleQuery(sql, parameters);
    },
  };
  return {
    pool: {
      async connect() {
        return client;
      },
      async query(sql, parameters) {
        return handleQuery(sql, parameters);
      },
    },
    releases,
    todos,
    routes,
    sourceRows,
    setVerificationRow(value) {
      verificationRow = value;
    },
  };
}

function serviceFor(fake, ids = []) {
  let next = 0;
  return new CollaborationPlatformService({
    pool: fake.pool,
    id: () => {
      if (ids.length > 0) return ids[next++];
      return `00000000-0000-4000-8000-${String(next++ + 1).padStart(12, '0')}`;
    },
    now: () => new Date(FIXED_TIME),
  });
}

test('collaboration catalog is immutable and has no approval or external route authority', () => {
  assert.equal(validateCollaborationCatalog(), COLLABORATION_CATALOG);
  assert.equal(
    COLLABORATION_CATALOG_SHA256,
    sha256Json(COLLABORATION_CATALOG),
  );
  assert.equal(Object.isFrozen(COLLABORATION_CATALOG), true);
  assert.equal(Object.isFrozen(COLLABORATION_CATALOG.routes[0]), true);
  assert.deepEqual(collaborationCatalogSummary(), {
    categoryCount: 6,
    routeCount: 4,
    internalRouteCount: 4,
    externalNotificationRouteCount: 0,
    approvalAuthorityCount: 0,
    dispatchAuthorityCount: 0,
    externalWrites: 0,
  });
  for (const category of [
    'approval_pending',
    'safety_event',
    'operations_escalation',
    'knowledge_review',
    'agent_proposal',
    'data_or_collection_incident',
  ]) {
    const route = resolveRouteForCategory(category);
    assert.equal(route.deliveryMode, 'internal_pull');
    assert.equal(route.externalSendAllowed, false);
    assert.equal(route.approvalAuthority, false);
    assert.equal(route.dispatchAuthority, false);
  }
});

test('collaboration catalog rejects authority expansion, external queues and sensitive text', () => {
  for (const field of [
    'approvalAuthority',
    'dispatchAuthority',
    'externalWriteAllowed',
    'externalNotificationAllowed',
    'credentialAccess',
  ]) {
    const catalog = mutableCatalog();
    catalog.boundaries[field] = true;
    assert.throws(
      () => validateCollaborationCatalog(catalog),
      /boundary invalid/,
    );
  }
  const externalRoute = mutableCatalog();
  externalRoute.routes[0].internalQueue = 'email_queue';
  assert.throws(
    () => validateCollaborationCatalog(externalRoute),
    /route invalid/,
  );
  const credentials = mutableCatalog();
  credentials.categories[0].apiKey = 'forbidden';
  assert.throws(
    () => validateCollaborationCatalog(credentials),
    /forbidden field/,
  );
  const url = mutableCatalog();
  url.categories[0].sourceDomain = 'https://example.invalid';
  assert.throws(
    () => validateCollaborationCatalog(url),
    /unsafe text/,
  );
  const email = mutableCatalog();
  email.categories[0].sourceDomain = 'owner@example.invalid';
  assert.throws(
    () => validateCollaborationCatalog(email),
    /unsafe text/,
  );
  const phone = mutableCatalog();
  phone.categories[0].summaryCode = 'phone +6512345678';
  assert.throws(
    () => validateCollaborationCatalog(phone),
    /category invalid/,
  );
});

test('collaboration migration enforces restricted todos, pull routes and append-only audit', async () => {
  const sql = await fs.readFile(
    path.resolve(
      'collaboration-platform',
      'migrations',
      '001_collaboration_platform_foundation.sql',
    ),
    'utf8',
  );
  assert.match(sql, /external_writes integer NOT NULL DEFAULT 0 CHECK \(external_writes = 0\)/);
  assert.match(sql, /external_notification_route_count integer NOT NULL DEFAULT 0/);
  assert.match(sql, /approval_authority_count integer NOT NULL DEFAULT 0/);
  assert.match(sql, /delivery_mode text NOT NULL CHECK \(delivery_mode = 'internal_pull'\)/);
  assert.match(sql, /collaboration_platform\.is_sha256_array\(evidence_sha256s\)/);
  assert.match(sql, /collaboration todos cannot be deleted/);
  assert.match(sql, /finished collaboration todo is immutable/);
  assert.match(sql, /collaboration route intents are append-only/);
  assert.match(sql, /collaboration todo actions are append-only/);
  assert.match(sql, /collaboration route intent outside active catalog/);
});

test('collaboration service publishes one active catalog idempotently', async () => {
  const fake = collaborationPool();
  const service = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000101',
  ]);
  const first = await service.publishCatalog();
  assert.equal(first.created, true);
  assert.equal(first.active, true);
  assert.equal(first.externalNotificationRouteCount, 0);
  assert.equal(first.approvalAuthorityCount, 0);
  assert.equal(first.dispatchAuthorityCount, 0);
  assert.equal(first.externalWrites, 0);

  const second = await service.publishCatalog();
  assert.equal(second.created, false);
  assert.equal(second.releaseId, first.releaseId);
  assert.equal(fake.releases.length, 1);

  const changed = mutableCatalog();
  changed.categories[0].defaultPriority = 'low';
  await assert.rejects(
    () => service.publishCatalog(changed),
    /version content changed/,
  );
});

test('collaboration sync projects restricted evidence hashes and is idempotent', async () => {
  const fake = collaborationPool();
  fake.sourceRows.push(sourceCandidate(11), sourceCandidate(12));
  const service = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000201',
    '00000000-0000-4000-8000-000000000202',
    '00000000-0000-4000-8000-000000000203',
  ]);
  await service.publishCatalog();
  const first = await service.syncTodos();
  assert.equal(first.projected, 2);
  assert.equal(first.created, 2);
  assert.equal(first.existing, 0);
  assert.equal(first.externalWrites, 0);
  assert.equal(first.approvalAuthority, false);
  assert.equal(first.dispatchAuthority, false);
  assert.equal(first.autoResolved, 0);

  const second = await service.syncTodos();
  assert.equal(second.created, 0);
  assert.equal(second.existing, 2);
  assert.equal(fake.todos.length, 2);

  const listed = await service.listTodos({ status: 'open' });
  assert.equal(listed.length, 2);
  assert.deepEqual(Object.keys(listed[0]).sort(), [
    'category',
    'createdAt',
    'evidenceSha256s',
    'externalWrites',
    'priority',
    'resolvedAt',
    'scope',
    'sourceDomain',
    'sourceEntityId',
    'status',
    'summaryCode',
    'todoId',
    'updatedAt',
  ]);
  assert.deepEqual(listed[0].evidenceSha256s, [HASH_A]);
  assert.equal(listed[0].externalWrites, 0);
});

test('collaboration sync automatically resolves todos whose source is no longer active', async () => {
  const fake = collaborationPool();
  fake.sourceRows.push(sourceCandidate(19));
  const service = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000199',
    '00000000-0000-4000-8000-000000000209',
  ]);
  await service.publishCatalog();
  await service.syncTodos();
  assert.equal(fake.todos[0].status, 'open');

  fake.sourceRows.length = 0;
  const reconciled = await service.syncTodos();
  assert.equal(reconciled.projected, 0);
  assert.equal(reconciled.autoResolved, 1);
  assert.deepEqual(reconciled.autoResolvedTodoIds, [fake.todos[0].todo_id]);
  assert.equal(reconciled.externalWrites, 0);
  assert.equal(fake.todos[0].status, 'dismissed');
  assert.notEqual(fake.todos[0].resolved_at, null);
});

test('collaboration routing stays internal, category-bound and idempotent', async () => {
  const fake = collaborationPool();
  fake.sourceRows.push(sourceCandidate(21));
  const service = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000301',
    '00000000-0000-4000-8000-000000000302',
    '00000000-0000-4000-8000-000000000303',
  ]);
  await service.publishCatalog();
  await service.syncTodos();
  const [todo] = await service.listTodos();

  await assert.rejects(
    () => service.routeTodo({
      todoId: todo.todoId,
      routeCode: 'knowledge_review_queue',
    }),
    /category mismatch/,
  );
  const routed = await service.routeTodo({
    todoId: todo.todoId,
    routeCode: 'human_review_queue',
    evidenceSha256s: [HASH_B],
  });
  assert.equal(routed.created, true);
  assert.equal(routed.targetQueue, 'human_review_queue');
  assert.equal(routed.deliveryMode, 'internal_pull');
  assert.equal(routed.externalWrites, 0);
  assert.equal(routed.externalNotificationSent, false);
  assert.equal(routed.approvalAuthority, false);
  assert.equal(routed.dispatchAuthority, false);

  const repeated = await service.routeTodo({
    todoId: todo.todoId,
    routeCode: 'human_review_queue',
  });
  assert.equal(repeated.created, false);
  assert.equal(fake.routes.length, 1);
  await assert.rejects(
    () => service.routeTodo({
      todoId: todo.todoId,
      routeCode: 'operations_queue',
    }),
    /already routed differently/,
  );
});

test('collaboration todo lifecycle is audited by storage and terminal todos stay immutable', async () => {
  const fake = collaborationPool();
  fake.sourceRows.push(sourceCandidate(31));
  const service = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000401',
    '00000000-0000-4000-8000-000000000402',
  ]);
  await service.publishCatalog();
  await service.syncTodos();
  const [todo] = await service.listTodos();

  const acknowledged = await service.transitionTodo({
    todoId: todo.todoId,
    status: 'acknowledged',
    reasonCode: 'OPERATOR_ACCEPTED',
  });
  assert.equal(acknowledged.status, 'acknowledged');
  assert.equal(acknowledged.transitioned, true);
  assert.equal(acknowledged.externalWrites, 0);

  const completed = await service.transitionTodo({
    todoId: todo.todoId,
    status: 'completed',
    reasonCode: 'INTERNAL_TRIAGE_COMPLETE',
  });
  assert.equal(completed.status, 'completed');
  assert.notEqual(completed.resolvedAt, null);

  const idempotent = await service.transitionTodo({
    todoId: todo.todoId,
    status: 'completed',
    reasonCode: 'INTERNAL_TRIAGE_COMPLETE',
  });
  assert.equal(idempotent.transitioned, false);
  await assert.rejects(
    () => service.transitionTodo({
      todoId: todo.todoId,
      status: 'dismissed',
    }),
    /finished collaboration todo is immutable/,
  );
});

test('collaboration worker only publishes the catalog and projects todos', async () => {
  let syncCalls = 0;
  const worker = new CollaborationPlatformWorker({
    service: {
      async publishCatalog() {
        return {
          releaseId: '00000000-0000-4000-8000-000000000501',
          catalogVersion: COLLABORATION_CATALOG.catalogVersion,
          catalogSha256: COLLABORATION_CATALOG_SHA256,
          created: true,
          active: true,
        };
      },
      async syncTodos() {
        syncCalls += 1;
        return {
          projected: 2,
          created: 1,
          existing: 1,
        };
      },
      async snapshot() {
        return {};
      },
    },
  });
  const result = await worker.runOnce();
  assert.equal(syncCalls, 1);
  assert.equal(
    result.schemaVersion,
    'collaboration-platform-worker-result.v1',
  );
  assert.equal(result.catalog.categoryCount, 6);
  assert.equal(result.catalog.externalNotificationRouteCount, 0);
  assert.equal(result.approvalAuthority, false);
  assert.equal(result.dispatchAuthority, false);
  assert.equal(result.externalNotificationAllowed, false);
  assert.equal(result.externalWrites, 0);
});

test('collaboration verification fails closed without guards or zero-write storage', async () => {
  const fake = collaborationPool();
  const service = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000601',
  ]);
  await service.publishCatalog();
  const passed = await service.verify();
  assert.equal(passed.ok, true);
  assert.equal(
    passed.schemaVersion,
    'collaboration-platform-verification.v1',
  );
  assert.equal(passed.checks.migrationPresent, true);
  assert.equal(passed.checks.catalogGuardPresent, true);
  assert.equal(passed.checks.routeGuardPresent, true);
  assert.equal(passed.checks.actionAppendOnlyGuardPresent, true);
  assert.equal(passed.checks.zeroExternalWriteConstraintsPresent, true);
  assert.equal(passed.checks.singleActiveCatalog, true);
  assert.equal(passed.checks.noExternalNotificationRoutes, true);
  assert.equal(passed.checks.noApprovalAuthority, true);
  assert.equal(passed.checks.noDispatchAuthority, true);

  fake.setVerificationRow({
    migration_present: false,
    enabled_guards: 5,
    zero_write_constraints: 3,
  });
  const failed = await service.verify();
  assert.equal(failed.ok, false);
  assert.equal(failed.checks.migrationPresent, false);
  assert.equal(failed.checks.catalogGuardPresent, false);
  assert.equal(failed.checks.actionAppendOnlyGuardPresent, false);
  assert.equal(failed.checks.zeroExternalWriteConstraintsPresent, false);
});
