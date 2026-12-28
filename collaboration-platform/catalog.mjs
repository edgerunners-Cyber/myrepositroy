import { sha256Json } from '../lib/domain-crypto.mjs';

const CATALOG_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/;
const CODE = /^[a-z][a-z0-9_.-]{2,79}$/;
const FORBIDDEN_KEY =
  /^(?:token|accessToken|refreshToken|apiKey|secret|password|cookie|authorization|credential|credentials|webhook|provider|email|phone|mobile|url)$/i;
const UNSAFE_TEXT =
  /@|https?:\/\/|mailto:|tel:|(?:^|[^a-z0-9])(?:signature|token)\s*=|bearer\s+/i;

export const TODO_CATEGORIES = Object.freeze([
  'approval_pending',
  'safety_event',
  'operations_escalation',
  'knowledge_review',
  'agent_proposal',
  'data_or_collection_incident',
]);

export const PRIORITIES = Object.freeze([
  'low',
  'normal',
  'high',
  'critical',
]);

export const TODO_STATUSES = Object.freeze([
  'open',
  'acknowledged',
  'completed',
  'dismissed',
]);

export const INTERNAL_QUEUES = Object.freeze([
  'human_review_queue',
  'operations_queue',
  'knowledge_review_queue',
  'data_steward_queue',
]);

export const FORBIDDEN_ACTIONS = Object.freeze([
  'approve_request',
  'reject_request',
  'dispatch_external_action',
  'send_external_message',
  'execute_registered_tool',
  'write_external_platform',
  'read_credentials',
  'copy_raw_business_payload',
]);

const CATEGORY_SET = new Set(TODO_CATEGORIES);
const QUEUE_SET = new Set(INTERNAL_QUEUES);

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

function uniqueStrings(value) {
  return Array.isArray(value)
    && value.length > 0
    && value.every((item) => typeof item === 'string' && item.length > 0)
    && new Set(value).size === value.length;
}

function assertNoForbiddenFields(value, path = 'collaborationCatalog') {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertNoForbiddenFields(child, `${path}[${index}]`);
    });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`Collaboration catalog forbidden field: ${path}.${key}`);
    }
    if (typeof child === 'string' && UNSAFE_TEXT.test(child)) {
      throw new Error(`Collaboration catalog unsafe text: ${path}.${key}`);
    }
    assertNoForbiddenFields(child, `${path}.${key}`);
  }
}

export const COLLABORATION_CATALOG = deepFreeze({
  schemaVersion: 'collaboration-platform-catalog.v1',
  catalogVersion: '2026-12-28.1',
  scope: {
    region: 'SG',
    shopIds: ['8647084055408379024'],
  },
  boundaries: {
    approvalAuthority: false,
    dispatchAuthority: false,
    externalWriteAllowed: false,
    externalNotificationAllowed: false,
    credentialAccess: false,
    rawPayloadCopyAllowed: false,
    deliveryMode: 'internal_pull',
  },
  forbiddenActions: [...FORBIDDEN_ACTIONS],
  forbiddenPayloadKinds: [
    'credential',
    'url',
    'email',
    'phone',
    'buyer_pii',
    'raw_business_payload',
  ],
  categories: [
    {
      category: 'approval_pending',
      sourceDomain: 'business_platform',
      defaultPriority: 'high',
      summaryCode: 'approval.pending',
    },
    {
      category: 'safety_event',
      sourceDomain: 'business_platform',
      defaultPriority: 'critical',
      summaryCode: 'safety.outcome_unknown',
    },
    {
      category: 'operations_escalation',
      sourceDomain: 'operations_platform',
      defaultPriority: 'high',
      summaryCode: 'operations.case.attention_required',
    },
    {
      category: 'knowledge_review',
      sourceDomain: 'intelligence_platform',
      defaultPriority: 'normal',
      summaryCode: 'knowledge.review.open',
    },
    {
      category: 'agent_proposal',
      sourceDomain: 'agent_platform',
      defaultPriority: 'normal',
      summaryCode: 'agent.proposal.triage_required',
    },
    {
      category: 'data_or_collection_incident',
      sourceDomain: 'data_platform',
      defaultPriority: 'high',
      summaryCode: 'data.collection.incident',
    },
  ],
  routes: [
    {
      routeCode: 'human_review_queue',
      internalQueue: 'human_review_queue',
      allowedCategories: ['approval_pending', 'safety_event'],
      deliveryMode: 'internal_pull',
      externalSendAllowed: false,
      approvalAuthority: false,
      dispatchAuthority: false,
    },
    {
      routeCode: 'operations_queue',
      internalQueue: 'operations_queue',
      allowedCategories: ['operations_escalation', 'data_or_collection_incident'],
      deliveryMode: 'internal_pull',
      externalSendAllowed: false,
      approvalAuthority: false,
      dispatchAuthority: false,
    },
    {
      routeCode: 'knowledge_review_queue',
      internalQueue: 'knowledge_review_queue',
      allowedCategories: ['knowledge_review'],
      deliveryMode: 'internal_pull',
      externalSendAllowed: false,
      approvalAuthority: false,
      dispatchAuthority: false,
    },
    {
      routeCode: 'agent_proposal_review_queue',
      internalQueue: 'human_review_queue',
      allowedCategories: ['agent_proposal'],
      deliveryMode: 'internal_pull',
      externalSendAllowed: false,
      approvalAuthority: false,
      dispatchAuthority: false,
    },
  ],
});

export const COLLABORATION_CATALOG_SHA256 =
  sha256Json(COLLABORATION_CATALOG);

export function validateCollaborationCatalog(
  catalog = COLLABORATION_CATALOG,
) {
  if (
    !plainObject(catalog)
    || catalog.schemaVersion !== 'collaboration-platform-catalog.v1'
    || typeof catalog.catalogVersion !== 'string'
    || !CATALOG_VERSION.test(catalog.catalogVersion)
    || !plainObject(catalog.scope)
    || catalog.scope.region !== 'SG'
    || !uniqueStrings(catalog.scope.shopIds)
    || catalog.scope.shopIds.length !== 1
    || !/^[0-9]{8,32}$/.test(catalog.scope.shopIds[0])
    || !plainObject(catalog.boundaries)
    || !uniqueStrings(catalog.forbiddenActions)
    || !FORBIDDEN_ACTIONS.every(
      (action) => catalog.forbiddenActions.includes(action),
    )
    || !uniqueStrings(catalog.forbiddenPayloadKinds)
  ) {
    throw new Error('Collaboration catalog invalid');
  }
  assertNoForbiddenFields(catalog);
  if (
    catalog.boundaries.approvalAuthority !== false
    || catalog.boundaries.dispatchAuthority !== false
    || catalog.boundaries.externalWriteAllowed !== false
    || catalog.boundaries.externalNotificationAllowed !== false
    || catalog.boundaries.credentialAccess !== false
    || catalog.boundaries.rawPayloadCopyAllowed !== false
    || catalog.boundaries.deliveryMode !== 'internal_pull'
  ) {
    throw new Error('Collaboration catalog boundary invalid');
  }
  if (!Array.isArray(catalog.categories) || catalog.categories.length === 0) {
    throw new Error('Collaboration catalog categories invalid');
  }
  const categoryCodes = new Set();
  for (const entry of catalog.categories) {
    if (
      !plainObject(entry)
      || typeof entry.category !== 'string'
      || !CATEGORY_SET.has(entry.category)
      || categoryCodes.has(entry.category)
      || typeof entry.sourceDomain !== 'string'
      || !CODE.test(entry.sourceDomain)
      || !PRIORITIES.includes(entry.defaultPriority)
      || typeof entry.summaryCode !== 'string'
      || !CODE.test(entry.summaryCode)
    ) {
      throw new Error('Collaboration catalog category invalid');
    }
    categoryCodes.add(entry.category);
  }
  if (categoryCodes.size !== CATEGORY_SET.size) {
    throw new Error('Collaboration catalog category coverage invalid');
  }
  if (!Array.isArray(catalog.routes) || catalog.routes.length === 0) {
    throw new Error('Collaboration catalog routes invalid');
  }
  const routeCodes = new Set();
  const routedCategories = new Set();
  for (const route of catalog.routes) {
    if (
      !plainObject(route)
      || typeof route.routeCode !== 'string'
      || !CODE.test(route.routeCode)
      || routeCodes.has(route.routeCode)
      || typeof route.internalQueue !== 'string'
      || !QUEUE_SET.has(route.internalQueue)
      || !uniqueStrings(route.allowedCategories)
      || route.allowedCategories.some((category) => !CATEGORY_SET.has(category))
      || route.deliveryMode !== 'internal_pull'
      || route.externalSendAllowed !== false
      || route.approvalAuthority !== false
      || route.dispatchAuthority !== false
    ) {
      throw new Error('Collaboration catalog route invalid');
    }
    routeCodes.add(route.routeCode);
    for (const category of route.allowedCategories) {
      if (routedCategories.has(category)) {
        throw new Error('Collaboration catalog category route ambiguous');
      }
      routedCategories.add(category);
    }
  }
  if (routedCategories.size !== CATEGORY_SET.size) {
    throw new Error('Collaboration catalog route coverage invalid');
  }
  return catalog;
}

export function collaborationCatalogSummary(
  catalog = COLLABORATION_CATALOG,
) {
  validateCollaborationCatalog(catalog);
  return {
    categoryCount: catalog.categories.length,
    routeCount: catalog.routes.length,
    internalRouteCount: catalog.routes.filter(
      (route) => QUEUE_SET.has(route.internalQueue),
    ).length,
    externalNotificationRouteCount: catalog.routes.filter(
      (route) => route.externalSendAllowed,
    ).length,
    approvalAuthorityCount: catalog.routes.filter(
      (route) => route.approvalAuthority,
    ).length,
    dispatchAuthorityCount: catalog.routes.filter(
      (route) => route.dispatchAuthority,
    ).length,
    externalWrites: 0,
  };
}

export function resolveCategory(
  category,
  catalog = COLLABORATION_CATALOG,
) {
  validateCollaborationCatalog(catalog);
  const entry = catalog.categories.find((item) => item.category === category);
  if (!entry) throw new Error(`Collaboration category not registered: ${category}`);
  return entry;
}

export function resolveRouteForCategory(
  category,
  catalog = COLLABORATION_CATALOG,
) {
  resolveCategory(category, catalog);
  const route = catalog.routes.find(
    (item) => item.allowedCategories.includes(category),
  );
  if (!route) throw new Error(`Collaboration route unavailable: ${category}`);
  return route;
}

export function resolveRoute(
  routeCode,
  catalog = COLLABORATION_CATALOG,
) {
  validateCollaborationCatalog(catalog);
  const route = catalog.routes.find((item) => item.routeCode === routeCode);
  if (!route) throw new Error(`Collaboration route not registered: ${routeCode}`);
  return route;
}
