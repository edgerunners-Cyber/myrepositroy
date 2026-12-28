import crypto from 'node:crypto';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  COLLABORATION_CATALOG,
  PRIORITIES,
  TODO_CATEGORIES,
  TODO_STATUSES,
  collaborationCatalogSummary,
  resolveCategory,
  resolveRoute,
  validateCollaborationCatalog,
} from './catalog.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[a-z][a-z0-9_.-]{2,79}$/;
const SOURCE_ENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,179}$/;
const SHOP_ID = /^[0-9]{8,32}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const STATUS_SET = new Set(TODO_STATUSES);
const PRIORITY_SET = new Set(PRIORITIES);
const CATEGORY_SET = new Set(TODO_CATEGORIES);

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function requireSha256(value, label) {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedLimit(value, label, maximum = 500) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${label} invalid`);
  }
  return number;
}

function checkedTimestamp(value, label) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`${label} invalid`);
  }
  return parsed.toISOString();
}

function storedTimestamp(value) {
  return value === null || value === undefined
    ? null
    : new Date(value).toISOString();
}

function jsonArray(value, label) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to the controlled validation error.
    }
  }
  throw new Error(`${label} invalid`);
}

function normalizedEvidenceHashes(value, {
  allowEmpty = false,
  label = 'Collaboration evidence hashes',
} = {}) {
  if (
    !Array.isArray(value)
    || value.length > 50
    || (!allowEmpty && value.length === 0)
    || value.some((item) => typeof item !== 'string' || !SHA256.test(item))
  ) {
    throw new Error(`${label} invalid`);
  }
  const normalized = [...new Set(value)].sort();
  if (normalized.length !== value.length) {
    throw new Error(`${label} duplicate`);
  }
  return normalized;
}

function actorRole(value) {
  if (!['human_operator', 'system'].includes(value)) {
    throw new Error('Collaboration actor role invalid');
  }
  return value;
}

function todoRecord(row) {
  return {
    todoId: String(row.todo_id),
    sourceDomain: row.source_domain,
    sourceEntityId: row.source_entity_id,
    category: row.category,
    priority: row.priority,
    status: row.status,
    scope: {
      region: row.scope_region,
      shopId: row.scope_shop_id ?? null,
    },
    summaryCode: row.summary_code,
    evidenceSha256s: jsonArray(
      row.evidence_sha256s,
      'Stored collaboration todo evidence',
    ),
    externalWrites: Number(row.external_writes),
    createdAt: storedTimestamp(row.created_at),
    updatedAt: storedTimestamp(row.updated_at),
    resolvedAt: storedTimestamp(row.resolved_at),
  };
}

function routeIntentRecord(row) {
  return {
    routeIntentId: String(row.route_intent_id),
    todoId: String(row.todo_id),
    routeCode: row.route_code,
    targetQueue: row.target_queue,
    deliveryMode: row.delivery_mode,
    status: row.status,
    evidenceSha256s: jsonArray(
      row.evidence_sha256s,
      'Stored collaboration route evidence',
    ),
    externalWrites: Number(row.external_writes),
    createdAt: storedTimestamp(row.created_at),
  };
}

async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original operation error.
    }
    throw error;
  } finally {
    client.release();
  }
}

function candidateRecord(row, catalog) {
  const sourceDomain = row.source_domain;
  const sourceEntityId = row.source_entity_id;
  const category = row.category;
  const priority = row.priority;
  const summaryCode = row.summary_code;
  const scopeShopId = row.scope_shop_id ?? null;
  const evidenceSha256s = normalizedEvidenceHashes(
    jsonArray(
      row.evidence_sha256s,
      'Projected collaboration evidence',
    ),
    { label: 'Projected collaboration evidence' },
  );
  if (
    typeof sourceDomain !== 'string'
    || !TOKEN.test(sourceDomain)
    || typeof sourceEntityId !== 'string'
    || !SOURCE_ENTITY.test(sourceEntityId)
    || !CATEGORY_SET.has(category)
    || !PRIORITY_SET.has(priority)
    || typeof summaryCode !== 'string'
  ) {
    throw new Error('Projected collaboration todo invalid');
  }
  const registered = resolveCategory(category, catalog);
  if (summaryCode !== registered.summaryCode) {
    throw new Error('Projected collaboration summary outside catalog');
  }
  if (
    scopeShopId !== null
    && (
      typeof scopeShopId !== 'string'
      || !SHOP_ID.test(scopeShopId)
      || !catalog.scope.shopIds.includes(scopeShopId)
    )
  ) {
    throw new Error('Projected collaboration scope outside catalog');
  }
  return {
    dedupeKey: sha256Json({
      sourceDomain,
      sourceEntityId,
      category,
    }),
    sourceDomain,
    sourceEntityId,
    category,
    priority,
    scopeRegion: catalog.scope.region,
    scopeShopId,
    summaryCode,
    evidenceSha256s,
  };
}

export class CollaborationPlatformService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    now = () => new Date(),
  }) {
    if (
      !pool
      || typeof pool.query !== 'function'
      || typeof pool.connect !== 'function'
    ) {
      throw new Error(
        'Collaboration platform service requires PostgreSQL pool',
      );
    }
    if (typeof id !== 'function' || typeof now !== 'function') {
      throw new Error('Collaboration platform service dependency invalid');
    }
    this.pool = pool;
    this.id = id;
    this.now = now;
  }

  async publishCatalog(catalog = COLLABORATION_CATALOG) {
    validateCollaborationCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const summary = collaborationCatalogSummary(catalog);
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT release_id, catalog_sha256, active
           FROM collaboration_platform.catalog_release
          WHERE catalog_version = $1
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (existing) {
        if (existing.catalog_sha256 !== catalogSha256) {
          throw new Error('Collaboration catalog version content changed');
        }
        return {
          releaseId: String(existing.release_id),
          catalogVersion: catalog.catalogVersion,
          catalogSha256,
          ...summary,
          created: false,
          active: existing.active === true,
        };
      }
      await client.query(
        `UPDATE collaboration_platform.catalog_release
            SET active = false, superseded_at = now()
          WHERE active = true`,
      );
      const releaseId = this.id();
      await client.query(
        `INSERT INTO collaboration_platform.catalog_release (
             release_id, catalog_version, catalog_sha256,
             category_count, route_count,
             external_notification_route_count,
             approval_authority_count, dispatch_authority_count,
             external_writes, catalog, active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9::jsonb, true)`,
        [
          releaseId,
          catalog.catalogVersion,
          catalogSha256,
          summary.categoryCount,
          summary.routeCount,
          summary.externalNotificationRouteCount,
          summary.approvalAuthorityCount,
          summary.dispatchAuthorityCount,
          JSON.stringify(catalog),
        ],
      );
      return {
        releaseId,
        catalogVersion: catalog.catalogVersion,
        catalogSha256,
        ...summary,
        created: true,
        active: true,
      };
    });
  }

  async syncTodos({
    limit = 500,
    shopId = COLLABORATION_CATALOG.scope.shopIds[0],
    catalog = COLLABORATION_CATALOG,
  } = {}) {
    validateCollaborationCatalog(catalog);
    const validatedLimit = checkedLimit(limit, 'Collaboration sync limit');
    if (
      typeof shopId !== 'string'
      || !SHOP_ID.test(shopId)
      || !catalog.scope.shopIds.includes(shopId)
    ) {
      throw new Error('Collaboration sync shop outside catalog');
    }
    const catalogSha256 = sha256Json(catalog);
    return transaction(this.pool, async (client) => {
      const activeCatalog = (await client.query(
        `SELECT catalog_version, catalog_sha256
           FROM collaboration_platform.catalog_release
          WHERE active = true
          LIMIT 1
          FOR SHARE`,
      )).rows[0];
      if (
        !activeCatalog
        || activeCatalog.catalog_version !== catalog.catalogVersion
        || activeCatalog.catalog_sha256 !== catalogSha256
      ) {
        throw new Error('Collaboration catalog not active');
      }
      const rows = (await client.query(
        `WITH candidates AS (
             SELECT 'business_platform'::text AS source_domain,
                    a.approval_id::text AS source_entity_id,
                    'approval_pending'::text AS category,
                    CASE c.risk_level
                        WHEN 'low' THEN 'low'
                        WHEN 'medium' THEN 'normal'
                        WHEN 'high' THEN 'high'
                        ELSE 'critical'
                    END::text AS priority,
                    'approval.pending'::text AS summary_code,
                    jsonb_build_array(a.card_sha256) AS evidence_sha256s,
                    s.shop_id AS scope_shop_id,
                    a.requested_at AS source_observed_at
               FROM business_platform.approval_request a
               JOIN business_platform.business_card c
                 ON c.card_id = a.card_id
               JOIN business_platform.signal s
                 ON s.signal_id = c.signal_id
              WHERE a.status = 'pending'

             UNION ALL

             SELECT 'business_platform'::text,
                    e.safety_event_id::text,
                    'safety_event'::text,
                    'critical'::text,
                    'safety.outcome_unknown'::text,
                    jsonb_build_array(c.card_sha256),
                    s.shop_id,
                    e.created_at
               FROM business_platform.safety_event e
               JOIN business_platform.business_card c
                 ON c.card_id = e.card_id
               JOIN business_platform.signal s
                 ON s.signal_id = c.signal_id
              WHERE e.status IN ('open', 'readback_requested')

             UNION ALL

             SELECT 'operations_platform'::text,
                    cf.case_id::text,
                    'operations_escalation'::text,
                    CASE
                        WHEN cf.status IN (
                            'awaiting_human', 'awaiting_business_card'
                        ) THEN 'high'
                        ELSE 'normal'
                    END,
                    'operations.case.attention_required'::text,
                    jsonb_build_array(s.evidence_sha256),
                     s.shop_id,
                    cf.created_at
               FROM operations.case_file cf
               JOIN operations.signal s
                 ON s.signal_id = cf.signal_id
              WHERE cf.status IN (
                    'open', 'recovering',
                    'awaiting_business_card', 'awaiting_human'
              )

             UNION ALL

             SELECT 'intelligence_platform'::text,
                     proposal_id::text,
                    'knowledge_review'::text,
                    CASE
                        WHEN review_by IS NOT NULL
                             AND review_by <= current_date THEN 'high'
                        ELSE 'normal'
                    END,
                    'knowledge.review.open'::text,
                    jsonb_build_array(content_sha256),
                    NULL::text,
                    created_at
               FROM intelligence.knowledge_review_proposal
              WHERE status IN ('open', 'acknowledged')

             UNION ALL

             SELECT 'agent_platform'::text,
                     p.proposal_id::text,
                    'agent_proposal'::text,
                    'normal'::text,
                    'agent.proposal.triage_required'::text,
                     jsonb_build_array(p.payload_sha256),
                     run.scope_shop_id,
                     p.created_at
               FROM agent_platform.proposal p
               JOIN agent_platform.agent_run run
                 ON run.run_id = p.run_id
         )
         SELECT source_domain, source_entity_id, category, priority,
                summary_code, evidence_sha256s, scope_shop_id,
                source_observed_at
           FROM candidates
          WHERE scope_shop_id IS NULL OR scope_shop_id = $2
          ORDER BY source_observed_at DESC, source_entity_id
          LIMIT $1`,
        [validatedLimit, shopId],
      )).rows;
      let created = 0;
      let existing = 0;
      const todoIds = [];
      const activeDedupeKeys = new Set();
      for (const row of rows) {
        const candidate = candidateRecord(row, catalog);
        activeDedupeKeys.add(candidate.dedupeKey);
        const todoId = this.id();
        const inserted = (await client.query(
          `INSERT INTO collaboration_platform.todo (
               todo_id, dedupe_key, source_domain, source_entity_id,
               category, priority, status, scope_region, scope_shop_id,
               summary_code, evidence_sha256s, external_writes,
               created_at, updated_at, resolved_at
           )
           VALUES (
               $1, $2, $3, $4, $5, $6, 'open', $7, $8, $9,
               $10::jsonb, 0, $11, $11, NULL
           )
           ON CONFLICT (dedupe_key) DO NOTHING
           RETURNING todo_id`,
          [
            todoId,
            candidate.dedupeKey,
            candidate.sourceDomain,
            candidate.sourceEntityId,
            candidate.category,
            candidate.priority,
            candidate.scopeRegion,
            candidate.scopeShopId,
            candidate.summaryCode,
            JSON.stringify(candidate.evidenceSha256s),
            checkedTimestamp(this.now(), 'Collaboration todo creation time'),
          ],
        )).rows[0];
        if (inserted) {
          created += 1;
          todoIds.push(String(inserted.todo_id));
        } else {
          existing += 1;
        }
      }
      const cappedAtLimit = rows.length === validatedLimit;
      let autoResolved = 0;
      const autoResolvedTodoIds = [];
      if (!cappedAtLimit) {
        const openRows = (await client.query(
          `SELECT todo_id, dedupe_key
             FROM collaboration_platform.todo
            WHERE status IN ('open', 'acknowledged')
              AND (scope_shop_id = $1 OR scope_shop_id IS NULL)
            ORDER BY todo_id
            FOR UPDATE`,
          [shopId],
        )).rows;
        for (const row of openRows) {
          if (activeDedupeKeys.has(row.dedupe_key)) continue;
          await client.query(
            `SELECT set_config('collaboration.actor_role', 'system', true)`,
          );
          await client.query(
            `SELECT set_config(
                 'collaboration.reason_code',
                 'SOURCE_NO_LONGER_ACTIVE',
                 true
             )`,
          );
          const updated = (await client.query(
            `UPDATE collaboration_platform.todo
                SET status = 'dismissed',
                    updated_at = $2,
                    resolved_at = $2
              WHERE todo_id = $1
                AND status IN ('open', 'acknowledged')
              RETURNING todo_id`,
            [
              row.todo_id,
              checkedTimestamp(
                this.now(),
                'Collaboration todo automatic resolution time',
              ),
            ],
          )).rows[0];
          if (!updated) {
            throw new Error('Collaboration todo automatic resolution failed');
          }
          autoResolved += 1;
          autoResolvedTodoIds.push(String(row.todo_id));
        }
      }
      return {
        schemaVersion: 'collaboration-platform-sync.v1',
        projected: rows.length,
        created,
        existing,
        autoResolved,
        autoResolvedTodoIds,
        cappedAtLimit,
        reconciliationSkipped: cappedAtLimit,
        todoIds,
        approvalAuthority: false,
        dispatchAuthority: false,
        externalNotificationAllowed: false,
        externalWrites: 0,
      };
    });
  }

  async listTodos({
    status = null,
    category = null,
    shopId = null,
    limit = 50,
  } = {}) {
    if (status !== null && !STATUS_SET.has(status)) {
      throw new Error('Collaboration todo status filter invalid');
    }
    if (category !== null && !CATEGORY_SET.has(category)) {
      throw new Error('Collaboration todo category filter invalid');
    }
    if (
      shopId !== null
      && (typeof shopId !== 'string' || !SHOP_ID.test(shopId))
    ) {
      throw new Error('Collaboration todo shop filter invalid');
    }
    const checked = checkedLimit(limit, 'Collaboration todo limit');
    const rows = (await this.pool.query(
      `SELECT todo_id, source_domain, source_entity_id, category,
              priority, status, scope_region, scope_shop_id,
              summary_code, evidence_sha256s, external_writes,
              created_at, updated_at, resolved_at
         FROM collaboration_platform.todo
        WHERE ($1::text IS NULL OR status = $1)
          AND ($2::text IS NULL OR category = $2)
          AND ($3::text IS NULL OR scope_shop_id = $3)
        ORDER BY created_at DESC, todo_id
        LIMIT $4`,
      [status, category, shopId, checked],
    )).rows;
    return rows.map(todoRecord);
  }

  async listRouteIntents({ todoId = null, limit = 50 } = {}) {
    if (todoId !== null) requireUuid(todoId, 'Collaboration route todo id');
    const checked = checkedLimit(limit, 'Collaboration route intent limit');
    const rows = (await this.pool.query(
      `SELECT route_intent_id, todo_id, route_code, target_queue,
              delivery_mode, status, evidence_sha256s, external_writes,
              created_at
         FROM collaboration_platform.route_intent
        WHERE ($1::uuid IS NULL OR todo_id = $1)
        ORDER BY created_at DESC, route_intent_id
        LIMIT $2`,
      [todoId, checked],
    )).rows;
    return rows.map(routeIntentRecord);
  }

  async routeTodo({
    todoId,
    routeCode,
    evidenceSha256s = [],
    actorRole: requestedActor = 'human_operator',
    catalog = COLLABORATION_CATALOG,
  }) {
    validateCollaborationCatalog(catalog);
    const id = requireUuid(todoId, 'Collaboration todo id');
    const route = resolveRoute(routeCode, catalog);
    const actor = actorRole(requestedActor);
    const evidence = normalizedEvidenceHashes(evidenceSha256s, {
      allowEmpty: true,
      label: 'Collaboration route evidence',
    });
    const catalogSha256 = sha256Json(catalog);
    return transaction(this.pool, async (client) => {
      const activeCatalog = (await client.query(
        `SELECT catalog_version, catalog_sha256
           FROM collaboration_platform.catalog_release
          WHERE active = true
          LIMIT 1
          FOR SHARE`,
      )).rows[0];
      if (
        !activeCatalog
        || activeCatalog.catalog_version !== catalog.catalogVersion
        || activeCatalog.catalog_sha256 !== catalogSha256
      ) {
        throw new Error('Collaboration catalog not active');
      }
      const todo = (await client.query(
        `SELECT todo_id, source_domain, source_entity_id, category,
                priority, status, scope_region, scope_shop_id,
                summary_code, evidence_sha256s, external_writes,
                created_at, updated_at, resolved_at
           FROM collaboration_platform.todo
          WHERE todo_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!todo) throw new Error('Collaboration todo not found');
      const existing = (await client.query(
        `SELECT route_intent_id, todo_id, route_code, target_queue,
                delivery_mode, status, evidence_sha256s, external_writes,
                created_at
           FROM collaboration_platform.route_intent
          WHERE todo_id = $1`,
        [id],
      )).rows[0];
      if (existing) {
        if (existing.route_code !== routeCode) {
          throw new Error('Collaboration todo already routed differently');
        }
        return {
          ...routeIntentRecord(existing),
          created: false,
          approvalAuthority: false,
          dispatchAuthority: false,
          externalNotificationSent: false,
        };
      }
      if (['completed', 'dismissed'].includes(todo.status)) {
        throw new Error('A finished collaboration todo is immutable');
      }
      if (!route.allowedCategories.includes(todo.category)) {
        throw new Error('Collaboration route category mismatch');
      }
      await client.query(
        `SELECT set_config('collaboration.actor_role', $1, true)`,
        [actor],
      );
      const routeIntentId = this.id();
      const inserted = (await client.query(
        `INSERT INTO collaboration_platform.route_intent (
             route_intent_id, todo_id, route_code, target_queue,
             delivery_mode, status, evidence_sha256s, external_writes,
             created_at
         )
         VALUES (
             $1, $2, $3, $4, 'internal_pull', 'ready',
             $5::jsonb, 0, $6
         )
         RETURNING route_intent_id, todo_id, route_code, target_queue,
                   delivery_mode, status, evidence_sha256s,
                   external_writes, created_at`,
        [
          routeIntentId,
          id,
          route.routeCode,
          route.internalQueue,
          JSON.stringify(evidence),
          checkedTimestamp(
            this.now(),
            'Collaboration route intent creation time',
          ),
        ],
      )).rows[0];
      return {
        ...routeIntentRecord(inserted),
        created: true,
        approvalAuthority: false,
        dispatchAuthority: false,
        externalNotificationSent: false,
      };
    });
  }

  async transitionTodo({
    todoId,
    status,
    reasonCode = null,
    actorRole: requestedActor = 'human_operator',
  }) {
    const id = requireUuid(todoId, 'Collaboration todo id');
    if (!['acknowledged', 'completed', 'dismissed'].includes(status)) {
      throw new Error('Collaboration todo target status invalid');
    }
    const actor = actorRole(requestedActor);
    if (
      reasonCode !== null
      && (typeof reasonCode !== 'string' || !REASON_CODE.test(reasonCode))
    ) {
      throw new Error('Collaboration todo reason code invalid');
    }
    return transaction(this.pool, async (client) => {
      const todo = (await client.query(
        `SELECT todo_id, source_domain, source_entity_id, category,
                priority, status, scope_region, scope_shop_id,
                summary_code, evidence_sha256s, external_writes,
                created_at, updated_at, resolved_at
           FROM collaboration_platform.todo
          WHERE todo_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!todo) throw new Error('Collaboration todo not found');
      if (todo.status === status) {
        return {
          ...todoRecord(todo),
          transitioned: false,
          approvalAuthority: false,
          dispatchAuthority: false,
          externalWrites: 0,
        };
      }
      if (['completed', 'dismissed'].includes(todo.status)) {
        throw new Error('A finished collaboration todo is immutable');
      }
      if (
        todo.status === 'acknowledged'
        && status === 'acknowledged'
      ) {
        throw new Error('Collaboration todo transition invalid');
      }
      await client.query(
        `SELECT set_config('collaboration.actor_role', $1, true)`,
        [actor],
      );
      if (reasonCode !== null) {
        await client.query(
          `SELECT set_config('collaboration.reason_code', $1, true)`,
          [reasonCode],
        );
      }
      const now = checkedTimestamp(
        this.now(),
        'Collaboration todo transition time',
      );
      const resolvedAt = ['completed', 'dismissed'].includes(status)
        ? now
        : null;
      const updated = (await client.query(
        `UPDATE collaboration_platform.todo
            SET status = $2,
                updated_at = $3,
                resolved_at = $4
          WHERE todo_id = $1
            AND status NOT IN ('completed', 'dismissed')
          RETURNING todo_id, source_domain, source_entity_id, category,
                    priority, status, scope_region, scope_shop_id,
                    summary_code, evidence_sha256s, external_writes,
                    created_at, updated_at, resolved_at`,
        [id, status, now, resolvedAt],
      )).rows[0];
      if (!updated) throw new Error('Collaboration todo transition failed');
      return {
        ...todoRecord(updated),
        transitioned: true,
        approvalAuthority: false,
        dispatchAuthority: false,
        externalWrites: 0,
      };
    });
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT catalog_version
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_version,
          (SELECT catalog_sha256
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_sha256,
          (SELECT category_count
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS category_count,
          (SELECT route_count
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS route_count,
          (SELECT external_notification_route_count
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS external_notification_route_count,
          (SELECT approval_authority_count
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS approval_authority_count,
          (SELECT dispatch_authority_count
             FROM collaboration_platform.catalog_release
            WHERE active = true
            LIMIT 1) AS dispatch_authority_count,
          (SELECT count(*)
             FROM collaboration_platform.catalog_release
            WHERE active = true) AS active_catalog_releases,
          (SELECT count(*)
             FROM collaboration_platform.todo
            WHERE status = 'open') AS open_todos,
          (SELECT count(*)
             FROM collaboration_platform.todo
            WHERE status = 'acknowledged') AS acknowledged_todos,
          (SELECT count(*)
             FROM collaboration_platform.todo
            WHERE status = 'completed') AS completed_todos,
          (SELECT count(*)
             FROM collaboration_platform.todo
            WHERE status = 'dismissed') AS dismissed_todos,
          (SELECT count(*)
             FROM collaboration_platform.todo
            WHERE created_at > now() - interval '24 hours') AS todos_created_24h,
          (SELECT count(*)
             FROM collaboration_platform.route_intent) AS route_intents,
          (SELECT count(*)
             FROM collaboration_platform.route_intent
            WHERE created_at > now() - interval '24 hours') AS route_intents_24h,
          (SELECT count(*)
             FROM collaboration_platform.todo
            WHERE external_writes <> 0) AS external_write_todos,
          (SELECT count(*)
             FROM collaboration_platform.route_intent
            WHERE external_writes <> 0) AS external_write_routes,
          (SELECT count(*)
             FROM collaboration_platform.todo_action
            WHERE external_writes <> 0) AS external_write_actions`,
    )).rows[0];
    return {
      activeCatalogVersion: row.active_catalog_version ?? null,
      activeCatalogSha256: row.active_catalog_sha256 ?? null,
      categoryCount: Number(row.category_count ?? 0),
      routeCount: Number(row.route_count ?? 0),
      externalNotificationRouteCount: Number(
        row.external_notification_route_count ?? 0,
      ),
      approvalAuthorityCount: Number(row.approval_authority_count ?? 0),
      dispatchAuthorityCount: Number(row.dispatch_authority_count ?? 0),
      activeCatalogReleases: Number(row.active_catalog_releases ?? 0),
      openTodos: Number(row.open_todos ?? 0),
      acknowledgedTodos: Number(row.acknowledged_todos ?? 0),
      completedTodos: Number(row.completed_todos ?? 0),
      dismissedTodos: Number(row.dismissed_todos ?? 0),
      todosCreated24h: Number(row.todos_created_24h ?? 0),
      routeIntents: Number(row.route_intents ?? 0),
      routeIntents24h: Number(row.route_intents_24h ?? 0),
      externalWriteTodos: Number(row.external_write_todos ?? 0),
      externalWriteRoutes: Number(row.external_write_routes ?? 0),
      externalWriteActions: Number(row.external_write_actions ?? 0),
      externalWrites: 0,
    };
  }

  async verify() {
    const row = (await this.pool.query(
      `SELECT
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'collaboration_platform_001_foundation'
          ) AS migration_present,
          (SELECT count(*)::int
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'collaboration_platform'
              AND t.tgname = ANY($1::text[])
              AND t.tgisinternal = false
              AND t.tgenabled <> 'D') AS enabled_guards,
          (SELECT count(DISTINCT c.relname)::int
             FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'collaboration_platform'
              AND c.relname = ANY($2::text[])
              AND con.contype = 'c'
              AND pg_get_constraintdef(con.oid)
                    LIKE '%external_writes = 0%') AS zero_write_constraints`,
      [[
        'collaboration_catalog_guard',
        'collaboration_todo_guard',
        'collaboration_todo_created_audit',
        'collaboration_route_intent_guard',
        'collaboration_route_intent_audit',
        'collaboration_todo_action_append_only',
      ], [
        'catalog_release',
        'todo',
        'route_intent',
        'todo_action',
      ]],
    )).rows[0];
    const snapshot = await this.snapshot();
    const guardCount = Number(row.enabled_guards ?? 0);
    const zeroWriteCount = Number(row.zero_write_constraints ?? 0);
    const checks = {
      migrationPresent: row.migration_present === true,
      catalogGuardPresent: guardCount >= 6,
      todoGuardPresent: guardCount >= 6,
      todoCreationAuditPresent: guardCount >= 6,
      routeGuardPresent: guardCount >= 6,
      routeAuditPresent: guardCount >= 6,
      actionAppendOnlyGuardPresent: guardCount >= 6,
      zeroExternalWriteConstraintsPresent: zeroWriteCount >= 4,
      singleActiveCatalog: snapshot.activeCatalogReleases === 1,
      noExternalNotificationRoutes:
        snapshot.externalNotificationRouteCount === 0,
      noApprovalAuthority: snapshot.approvalAuthorityCount === 0,
      noDispatchAuthority: snapshot.dispatchAuthorityCount === 0,
      noExternalWriteTodos: snapshot.externalWriteTodos === 0,
      noExternalWriteRoutes: snapshot.externalWriteRoutes === 0,
      noExternalWriteActions: snapshot.externalWriteActions === 0,
    };
    return {
      ok: Object.values(checks).every(Boolean),
      schemaVersion: 'collaboration-platform-verification.v1',
      checks,
      snapshot,
    };
  }
}
