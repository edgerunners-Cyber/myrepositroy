import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { projectRoot } from '../runtime.mjs';
import {
  loadProviderManifests,
  validateProviderManifest,
} from '../wms-provider-contract.mjs';
import { supportedWmsProviderCodes } from './registry.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_CODE = /^[a-z][a-z0-9_]{1,63}$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/;
const REASON = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SYSTEM_CATEGORIES = new Set([
  'external_wms',
  'third_party_warehouse',
  'erp_warehouse',
  'other',
]);
const STAGES = new Set([
  'profile',
  'protocol',
  'credentials',
  'verification',
  'ready',
  'active',
  'paused',
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function checkedUuid(value, label = 'onboarding-id') {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw codedError('WMS_ONBOARDING_ID_INVALID', `${label} invalid`);
  }
  return value.toLowerCase();
}

function checkedProviderCode(value, { allowEmpty = false } = {}) {
  if (allowEmpty && (value === null || value === undefined)) return null;
  if (
    typeof value !== 'string'
    || !PROVIDER_CODE.test(value)
    || value === 'boostware'
  ) {
    throw codedError(
      'WMS_ONBOARDING_PROVIDER_CODE_INVALID',
      'provider code must be a new lowercase code distinct from boostware',
    );
  }
  return value;
}

function checkedActor(value) {
  if (typeof value !== 'string' || !ACTOR.test(value)) {
    throw codedError('WMS_ONBOARDING_ACTOR_INVALID', 'actor invalid');
  }
  return value;
}

function checkedReason(value) {
  if (typeof value !== 'string' || !REASON.test(value)) {
    throw codedError('WMS_ONBOARDING_REASON_INVALID', 'reason code invalid');
  }
  return value;
}

function checkedSha256(value, label) {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw codedError('WMS_ONBOARDING_HASH_INVALID', `${label} invalid`);
  }
  return value;
}

function checkedText(value, label, maximum = 120) {
  if (typeof value !== 'string') {
    throw codedError(
      'WMS_ONBOARDING_VALUE_INVALID',
      `${label} must be a non-empty string`,
    );
  }
  const normalized = value.replaceAll(/\s+/g, ' ').trim();
  if (normalized.length < 2 || normalized.length > maximum) {
    throw codedError(
      'WMS_ONBOARDING_VALUE_INVALID',
      `${label} length invalid`,
    );
  }
  return normalized;
}

function mapOnboarding(row) {
  return {
    onboarding_id: String(row.onboarding_id),
    display_name: row.display_name,
    system_category: row.system_category,
    provider_code: row.provider_code,
    region: row.region,
    timezone: row.timezone,
    default_currency: row.default_currency,
    stage: row.stage,
    metadata: row.metadata,
    verification_evidence_sha256: row.verification_evidence_sha256,
    created_by: row.created_by,
    updated_by: row.updated_by,
    activated_at: row.activated_at,
    paused_at: row.paused_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapEvent(row) {
  return {
    event_id: String(row.event_id),
    onboarding_id: String(row.onboarding_id),
    event_type: row.event_type,
    from_stage: row.from_stage,
    to_stage: row.to_stage,
    actor_ref: row.actor_ref,
    reason_code: row.reason_code,
    evidence_sha256: row.evidence_sha256,
    created_at: row.created_at,
  };
}

export function evaluateOnboardingReadiness({
  onboarding,
  manifestState,
  provider,
  account,
  capabilities = [],
}) {
  const providerCode = onboarding?.provider_code ?? null;
  const prerequisiteChecks = {
    identityAssigned: Boolean(providerCode),
    manifestValid: manifestState?.valid === true,
    adapterImplemented: manifestState?.adapterSupported === true,
    providerRegisteredDisabled:
      Boolean(provider)
      && provider.enabled === false
      && Boolean(manifestState?.sha256)
      && provider.manifest_sha256 === manifestState.sha256,
    accountRegisteredDisabled:
      Boolean(account)
      && account.enabled === false
      && account.provider_code === providerCode,
    credentialNamespaceIsolated:
      Boolean(providerCode)
      && providerCode !== 'boostware'
      && account?.credential_ref === `dpapi:wms/${providerCode}`,
    capabilitiesRecorded: capabilities.some(
      (capability) => capability.support_status === 'supported',
    ),
  };
  const prerequisitesSatisfied =
    Object.values(prerequisiteChecks).every(Boolean);
  const checks = {
    ...prerequisiteChecks,
    verificationEvidenceRecorded:
      SHA256.test(onboarding?.verification_evidence_sha256 ?? ''),
  };
  const readyForActivation =
    prerequisitesSatisfied && checks.verificationEvidenceRecorded;
  return {
    prerequisiteChecks,
    prerequisitesSatisfied,
    checks,
    readyForActivation,
    nextRequired: readyForActivation
      ? 'activate'
      : !prerequisiteChecks.identityAssigned
        ? 'assign_provider_identity'
        : !prerequisiteChecks.manifestValid
            || !prerequisiteChecks.adapterImplemented
          ? 'implement_and_register_adapter'
          : !prerequisiteChecks.accountRegisteredDisabled
              || !prerequisiteChecks.credentialNamespaceIsolated
              || !prerequisiteChecks.capabilitiesRecorded
            ? 'register_disabled_account_and_capabilities'
            : 'record_read_only_verification',
  };
}

export class WmsProviderOnboardingService {
  constructor({
    pool,
    providerRoot = path.join(projectRoot, 'config', 'wms', 'providers'),
    supportedProviderCodes = supportedWmsProviderCodes(),
    now = () => new Date(),
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('WMS onboarding service requires a PostgreSQL pool');
    }
    this.pool = pool;
    this.providerRoot = providerRoot;
    this.supportedProviderCodes = new Set(supportedProviderCodes);
    this.now = now;
  }

  async transaction(work) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async recordEvent(client, {
    onboardingId,
    eventType,
    fromStage,
    toStage,
    actor,
    reasonCode,
    evidenceSha256 = null,
  }) {
    const result = await client.query(
      `INSERT INTO wms.provider_onboarding_event (
         onboarding_id, event_type, from_stage, to_stage, actor_ref,
         reason_code, evidence_sha256, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        onboardingId,
        eventType,
        fromStage,
        toStage,
        actor,
        reasonCode,
        evidenceSha256,
        this.now(),
      ],
    );
    return mapEvent(result.rows[0]);
  }

  async createDraft({
    displayName,
    systemCategory = 'external_wms',
    region = 'SG',
    timezone = 'Asia/Singapore',
    defaultCurrency = 'SGD',
    actor,
  }) {
    const display = checkedText(displayName, 'display-name');
    if (!SYSTEM_CATEGORIES.has(systemCategory)) {
      throw codedError(
        'WMS_ONBOARDING_CATEGORY_INVALID',
        'system category invalid',
      );
    }
    if (!/^[A-Z]{2}$/.test(region)) {
      throw codedError('WMS_ONBOARDING_REGION_INVALID', 'region invalid');
    }
    if (typeof timezone !== 'string' || timezone.length > 64) {
      throw codedError('WMS_ONBOARDING_TIMEZONE_INVALID', 'timezone invalid');
    }
    if (!/^[A-Z]{3}$/.test(defaultCurrency)) {
      throw codedError(
        'WMS_ONBOARDING_CURRENCY_INVALID',
        'default currency invalid',
      );
    }
    const checkedActorValue = checkedActor(actor);
    const timestamp = this.now();
    const onboardingId = crypto.randomUUID();
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO wms.provider_onboarding (
           onboarding_id, display_name, system_category, region, timezone,
           default_currency, stage, created_by, updated_by, created_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'profile', $7, $7, $8, $8)`,
        [
          onboardingId,
          display,
          systemCategory,
          region,
          timezone,
          defaultCurrency,
          checkedActorValue,
          timestamp,
        ],
      );
      await this.recordEvent(client, {
        onboardingId,
        eventType: 'draft_created',
        fromStage: null,
        toStage: 'profile',
        actor: checkedActorValue,
        reasonCode: 'ONBOARDING_DRAFT_CREATED',
      });
      return this.get(onboardingId, client);
    });
  }

  async assignIdentity({
    onboardingId,
    providerCode,
    displayName,
    actor,
  }) {
    const id = checkedUuid(onboardingId);
    const code = checkedProviderCode(providerCode);
    const display = displayName === undefined || displayName === null
      ? null
      : checkedText(displayName, 'display-name');
    const checkedActorValue = checkedActor(actor);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (current.stage !== 'profile') {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'provider identity can only be assigned in profile stage',
        );
      }
      const existingProvider = await client.query(
        'SELECT 1 FROM wms.provider WHERE provider_code = $1',
        [code],
      );
      if (existingProvider.rowCount) {
        throw codedError(
          'WMS_ONBOARDING_PROVIDER_EXISTS',
          'provider code is already registered',
        );
      }
      const duplicate = await client.query(
        `SELECT onboarding_id
           FROM wms.provider_onboarding
          WHERE provider_code = $1 AND onboarding_id <> $2`,
        [code, id],
      );
      if (duplicate.rowCount) {
        throw codedError(
          'WMS_ONBOARDING_PROVIDER_DUPLICATE',
          'provider code already assigned to another onboarding',
        );
      }
      await client.query(
        `UPDATE wms.provider_onboarding
            SET provider_code = $2,
                display_name = COALESCE($3, display_name),
                updated_by = $4,
                updated_at = $5
          WHERE onboarding_id = $1`,
        [id, code, display, checkedActorValue, this.now()],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'identity_assigned',
        fromStage: current.stage,
        toStage: current.stage,
        actor: checkedActorValue,
        reasonCode: 'PROVIDER_IDENTITY_ASSIGNED',
      });
      return this.get(id, client);
    });
  }

  manifestState(providerCode) {
    const loaded = loadProviderManifests(this.providerRoot)
      .filter(({ manifest }) => manifest.providerCode === providerCode);
    if (loaded.length === 0) {
      return {
        valid: false,
        adapterSupported: this.supportedProviderCodes.has(providerCode),
        sha256: null,
        manifest: null,
      };
    }
    if (loaded.length !== 1) {
      return {
        valid: false,
        adapterSupported: this.supportedProviderCodes.has(providerCode),
        sha256: null,
        manifest: null,
      };
    }
    const [{ manifestPath, manifest }] = loaded;
    return {
      valid: validateProviderManifest(manifest).length === 0,
      adapterSupported: this.supportedProviderCodes.has(providerCode),
      sha256: crypto
        .createHash('sha256')
        .update(fs.readFileSync(manifestPath))
        .digest('hex'),
      manifest,
    };
  }

  async syncCapabilities(client, sourceAccountId, manifestState) {
    const entries = Object.entries(manifestState.manifest.capabilities ?? {});
    for (const [capabilityCode, value] of entries) {
      const supportStatus = value === 'supported'
        ? 'supported'
        : value === 'unsupported'
          ? 'unsupported'
          : 'unknown';
      await client.query(
        `INSERT INTO wms.provider_capability (
           source_account_id, capability_code, support_status,
           delivery_mode, semantics, evidence_sha256, verified_at,
           updated_at
         ) VALUES (
           $1::uuid, $2, $3, 'snapshot', $4::jsonb, $5, $6, $6
         )
         ON CONFLICT (source_account_id, capability_code) DO UPDATE SET
           support_status = EXCLUDED.support_status,
           delivery_mode = EXCLUDED.delivery_mode,
           semantics = EXCLUDED.semantics,
           evidence_sha256 = EXCLUDED.evidence_sha256,
           verified_at = EXCLUDED.verified_at,
           updated_at = EXCLUDED.updated_at`,
        [
          sourceAccountId,
          capabilityCode,
          supportStatus,
          JSON.stringify({
            manifest_version: manifestState.manifest.adapterVersion,
            source: 'onboarding_manifest',
          }),
          manifestState.sha256,
          this.now(),
        ],
      );
    }
    await client.query(
      `UPDATE wms.provider_capability
          SET support_status = 'unsupported',
              semantics = semantics || $3::jsonb,
              updated_at = $4
        WHERE source_account_id = $1::uuid
          AND NOT capability_code = ANY($2::text[])`,
      [
        sourceAccountId,
        entries.map(([capabilityCode]) => capabilityCode),
        JSON.stringify({ removed_from_manifest: true }),
        this.now(),
      ],
    );
  }

  async lock(client, onboardingId) {
    const result = await client.query(
      `SELECT *
         FROM wms.provider_onboarding
        WHERE onboarding_id = $1
        FOR UPDATE`,
      [onboardingId],
    );
    if (!result.rows[0]) {
      throw codedError(
        'WMS_ONBOARDING_NOT_FOUND',
        'warehouse system onboarding not found',
      );
    }
    return mapOnboarding(result.rows[0]);
  }

  async recordProtocol({
    onboardingId,
    actor,
    reasonCode = 'MANIFEST_AND_ADAPTER_VALIDATED',
  }) {
    const id = checkedUuid(onboardingId);
    const checkedActorValue = checkedActor(actor);
    const reason = checkedReason(reasonCode);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (!current.provider_code || current.stage !== 'profile') {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'provider identity and profile stage are required',
        );
      }
      const manifestState = this.manifestState(current.provider_code);
      if (!manifestState.valid) {
        throw codedError(
          'WMS_MANIFEST_REQUIRED',
          'a valid provider manifest is required',
        );
      }
      if (!manifestState.adapterSupported) {
        throw codedError(
          'WMS_ADAPTER_NOT_IMPLEMENTED',
          'a read-only adapter factory is required',
        );
      }
      const provider = await client.query(
        `SELECT enabled, manifest_sha256
           FROM wms.provider
          WHERE provider_code = $1`,
        [current.provider_code],
      );
      if (
        !provider.rows[0]
        || provider.rows[0].enabled !== false
        || provider.rows[0].manifest_sha256 !== manifestState.sha256
      ) {
        throw codedError(
          'WMS_PROVIDER_REGISTRATION_REQUIRED',
          'register the disabled provider manifest before protocol approval',
        );
      }
      const metadata = {
        ...current.metadata,
        protocol: {
          adapter_version: manifestState.manifest.adapterVersion,
          manifest_sha256: manifestState.sha256,
          documentation_version:
            manifestState.manifest.documentation?.apiVersion ?? null,
        },
      };
      await client.query(
        `UPDATE wms.provider_onboarding
            SET stage = 'protocol',
                metadata = $2::jsonb,
                updated_by = $3,
                updated_at = $4
          WHERE onboarding_id = $1`,
        [id, JSON.stringify(metadata), checkedActorValue, this.now()],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'protocol_registered',
        fromStage: current.stage,
        toStage: 'protocol',
        actor: checkedActorValue,
        reasonCode: reason,
        evidenceSha256: manifestState.sha256,
      });
      return this.get(id, client);
    });
  }

  async registerAccount({
    onboardingId,
    externalTenantId,
    accountDisplayName,
    actor,
  }) {
    const id = checkedUuid(onboardingId);
    const tenant = checkedText(externalTenantId, 'external-tenant-id', 200);
    const checkedActorValue = checkedActor(actor);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (current.stage !== 'protocol' || !current.provider_code) {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'protocol stage is required before registering an account',
        );
      }
      const manifestState = this.manifestState(current.provider_code);
      if (!manifestState.valid || !manifestState.adapterSupported) {
        throw codedError(
          'WMS_ONBOARDING_PROTOCOL_INVALID',
          'manifest and adapter are no longer ready',
        );
      }
      const display = checkedText(
        accountDisplayName ?? current.display_name,
        'account-display-name',
        200,
      );
      const credentialRef = `dpapi:wms/${current.provider_code}`;
      const account = await client.query(
        `INSERT INTO wms.source_account (
           provider_code, external_tenant_id, display_name, region, timezone,
           default_currency, credential_ref, enabled, metadata
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, false, $8::jsonb
         )
         ON CONFLICT (provider_code, external_tenant_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           region = EXCLUDED.region,
           timezone = EXCLUDED.timezone,
           default_currency = EXCLUDED.default_currency,
           credential_ref = EXCLUDED.credential_ref,
           metadata = wms.source_account.metadata || EXCLUDED.metadata,
           updated_at = now()
         RETURNING source_account_id::text, enabled, credential_ref`,
        [
          current.provider_code,
          tenant,
          display,
          current.region,
          current.timezone,
          current.default_currency,
          credentialRef,
          JSON.stringify({
            onboarding_id: id,
            credential_mode: 'provider_specific_hidden_vault',
            protocol_verified: false,
          }),
        ],
      );
      if (account.rows[0].enabled !== false) {
        throw codedError(
          'WMS_ONBOARDING_ACCOUNT_ENABLED',
          'existing source account is already enabled',
        );
      }
      await this.syncCapabilities(
        client,
        account.rows[0].source_account_id,
        manifestState,
      );
      await client.query(
        `UPDATE wms.provider_onboarding
            SET stage = 'credentials',
                metadata = metadata || $2::jsonb,
                updated_by = $3,
                updated_at = $4
          WHERE onboarding_id = $1`,
        [
          id,
          JSON.stringify({
            account: {
              source_account_id: account.rows[0].source_account_id,
              credential_ref: credentialRef,
              verified: false,
            },
          }),
          checkedActorValue,
          this.now(),
        ],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'account_registered',
        fromStage: current.stage,
        toStage: 'credentials',
        actor: checkedActorValue,
        reasonCode: 'DISABLED_ACCOUNT_REGISTERED',
      });
      return this.get(id, client);
    });
  }

  async readiness(onboarding, client = this.pool) {
    if (!onboarding.provider_code) {
      return evaluateOnboardingReadiness({ onboarding });
    }
    const manifestState = this.manifestState(onboarding.provider_code);
    const provider = await client.query(
      `SELECT provider_code, enabled, manifest_sha256
         FROM wms.provider
        WHERE provider_code = $1`,
      [onboarding.provider_code],
    );
    const account = await client.query(
      `SELECT source_account_id::text, provider_code, enabled, credential_ref
         FROM wms.source_account
        WHERE provider_code = $1
        ORDER BY created_at, source_account_id
        LIMIT 1`,
      [onboarding.provider_code],
    );
    const capabilities = account.rows[0]
      ? await client.query(
        `SELECT c.support_status
           FROM wms.provider_capability c
          WHERE c.source_account_id = $1::uuid`,
        [account.rows[0].source_account_id],
      )
      : { rows: [] };
    return evaluateOnboardingReadiness({
      onboarding,
      manifestState,
      provider: provider.rows[0] ?? null,
      account: account.rows[0] ?? null,
      capabilities: capabilities.rows,
    });
  }

  async get(onboardingId, client = this.pool) {
    const id = checkedUuid(onboardingId);
    const result = await client.query(
      `SELECT *
         FROM wms.provider_onboarding
        WHERE onboarding_id = $1`,
      [id],
    );
    if (!result.rows[0]) {
      throw codedError(
        'WMS_ONBOARDING_NOT_FOUND',
        'warehouse system onboarding not found',
      );
    }
    const onboarding = mapOnboarding(result.rows[0]);
    const events = await client.query(
      `SELECT *
         FROM wms.provider_onboarding_event
        WHERE onboarding_id = $1
        ORDER BY created_at, event_id`,
      [id],
    );
    return {
      ...onboarding,
      readiness: await this.readiness(onboarding, client),
      events: events.rows.map(mapEvent),
    };
  }

  async list({ stage = null, limit = 100 } = {}) {
    if (stage !== null && !STAGES.has(stage)) {
      throw codedError('WMS_ONBOARDING_STAGE_INVALID', 'stage invalid');
    }
    const bounded = Number.isSafeInteger(limit) && limit >= 1 && limit <= 500
      ? limit
      : 100;
    const result = await this.pool.query(
      `SELECT *
         FROM wms.provider_onboarding
        WHERE ($1::text IS NULL OR stage = $1)
        ORDER BY updated_at DESC, onboarding_id
        LIMIT $2`,
      [stage, bounded],
    );
    const rows = [];
    for (const row of result.rows) {
      const onboarding = mapOnboarding(row);
      rows.push({
        ...onboarding,
        readiness: await this.readiness(onboarding),
      });
    }
    return rows;
  }

  async recordVerification({
    onboardingId,
    evidenceSha256,
    actor,
    reasonCode = 'READ_ONLY_VERIFICATION_ACCEPTED',
  }) {
    const id = checkedUuid(onboardingId);
    const evidence = checkedSha256(
      evidenceSha256,
      'verification-evidence-sha256',
    );
    const checkedActorValue = checkedActor(actor);
    const reason = checkedReason(reasonCode);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (!['credentials', 'verification', 'paused'].includes(current.stage)) {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'credentials stage is required before verification',
        );
      }
      const manifestState = this.manifestState(current.provider_code);
      if (
        typeof current.metadata?.account?.source_account_id === 'string'
        && UUID.test(current.metadata.account.source_account_id)
      ) {
        await this.syncCapabilities(
          client,
          current.metadata.account.source_account_id,
          manifestState,
        );
      }
      const readiness = await this.readiness(current, client);
      const failed = Object.entries(readiness.prerequisiteChecks)
        .filter(([, passed]) => !passed)
        .map(([name]) => name);
      if (!readiness.prerequisitesSatisfied) {
        throw codedError(
          'WMS_ONBOARDING_NOT_READY',
          `verification prerequisites incomplete: ${failed.join(', ')}`,
        );
      }
      await client.query(
        `UPDATE wms.provider_onboarding
            SET stage = 'ready',
                verification_evidence_sha256 = $2,
                metadata = metadata || $3::jsonb,
                updated_by = $4,
                updated_at = $5
          WHERE onboarding_id = $1`,
        [
          id,
          evidence,
          JSON.stringify({
            verification: {
              evidence_sha256: evidence,
              accepted_by: checkedActorValue,
              accepted_at: this.now().toISOString(),
            },
          }),
          checkedActorValue,
          this.now(),
        ],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'ready',
        fromStage: current.stage,
        toStage: 'ready',
        actor: checkedActorValue,
        reasonCode: reason,
        evidenceSha256: evidence,
      });
      return this.get(id, client);
    });
  }

  async activate({
    onboardingId,
    evidenceSha256,
    actor,
    reasonCode = 'INDEPENDENT_ACTIVATION_APPROVED',
  }) {
    const id = checkedUuid(onboardingId);
    const evidence = checkedSha256(
      evidenceSha256,
      'activation-evidence-sha256',
    );
    const checkedActorValue = checkedActor(actor);
    const reason = checkedReason(reasonCode);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (
        current.stage !== 'ready'
        || current.verification_evidence_sha256 !== evidence
      ) {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'ready stage and matching verification evidence are required',
        );
      }
      const readiness = await this.readiness(current, client);
      if (!readiness.readyForActivation) {
        throw codedError(
          'WMS_ONBOARDING_NOT_READY',
          'warehouse system is not ready for activation',
        );
      }
      const timestamp = this.now();
      const updatedProvider = await client.query(
        `UPDATE wms.provider
            SET enabled = true,
                updated_at = $2
          WHERE provider_code = $1
            AND enabled = false`,
        [current.provider_code, timestamp],
      );
      if (updatedProvider.rowCount !== 1) {
        throw codedError(
          'WMS_ONBOARDING_PROVIDER_ACTIVATION_INVALID',
          'provider is not disabled or no longer matches onboarding',
        );
      }
      const updatedAccount = await client.query(
        `UPDATE wms.source_account
            SET enabled = true,
                updated_at = $2
          WHERE provider_code = $1
            AND enabled = false
          RETURNING source_account_id`,
        [current.provider_code, timestamp],
      );
      if (updatedAccount.rowCount !== 1) {
        throw codedError(
          'WMS_ONBOARDING_ACCOUNT_ACTIVATION_INVALID',
          'exactly one disabled source account is required',
        );
      }
      await client.query(
        `UPDATE wms.provider_onboarding
            SET stage = 'active',
                activated_at = $2,
                updated_by = $3,
                updated_at = $2
          WHERE onboarding_id = $1`,
        [id, timestamp, checkedActorValue],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'activated',
        fromStage: current.stage,
        toStage: 'active',
        actor: checkedActorValue,
        reasonCode: reason,
        evidenceSha256: evidence,
      });
      return this.get(id, client);
    });
  }

  async pause({ onboardingId, actor, reasonCode }) {
    const id = checkedUuid(onboardingId);
    const checkedActorValue = checkedActor(actor);
    const reason = checkedReason(reasonCode);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (
        current.stage === 'profile'
        || current.stage === 'paused'
        || !current.provider_code
      ) {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'only an assigned non-paused onboarding can be paused',
        );
      }
      const timestamp = this.now();
      await client.query(
        `UPDATE wms.source_account
            SET enabled = false,
                updated_at = $2
          WHERE provider_code = $1`,
        [current.provider_code, timestamp],
      );
      await client.query(
        `UPDATE wms.provider
            SET enabled = false,
                updated_at = $2
          WHERE provider_code = $1`,
        [current.provider_code, timestamp],
      );
      await client.query(
        `UPDATE wms.provider_onboarding
            SET stage = 'paused',
                paused_at = $2,
                updated_by = $3,
                updated_at = $2
          WHERE onboarding_id = $1`,
        [id, timestamp, checkedActorValue],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'paused',
        fromStage: current.stage,
        toStage: 'paused',
        actor: checkedActorValue,
        reasonCode: reason,
      });
      return this.get(id, client);
    });
  }

  async resume({
    onboardingId,
    evidenceSha256,
    actor,
    reasonCode = 'READ_ONLY_OPERATION_RESUMED',
  }) {
    const id = checkedUuid(onboardingId);
    const evidence = checkedSha256(
      evidenceSha256,
      'verification-evidence-sha256',
    );
    const checkedActorValue = checkedActor(actor);
    const reason = checkedReason(reasonCode);
    return this.transaction(async (client) => {
      const current = await this.lock(client, id);
      if (
        current.stage !== 'paused'
        || current.verification_evidence_sha256 !== evidence
      ) {
        throw codedError(
          'WMS_ONBOARDING_TRANSITION_INVALID',
          'paused stage and matching verification evidence are required',
        );
      }
      const readiness = await this.readiness(current, client);
      if (!readiness.prerequisitesSatisfied) {
        throw codedError(
          'WMS_ONBOARDING_NOT_READY',
          'paused provider prerequisites are no longer valid',
        );
      }
      const manifestState = this.manifestState(current.provider_code);
      if (
        typeof current.metadata?.account?.source_account_id === 'string'
        && UUID.test(current.metadata.account.source_account_id)
      ) {
        await this.syncCapabilities(
          client,
          current.metadata.account.source_account_id,
          manifestState,
        );
      }
      const metadata = {
        ...current.metadata,
        protocol: {
          adapter_version: manifestState.manifest.adapterVersion,
          manifest_sha256: manifestState.sha256,
          documentation_version:
            manifestState.manifest.documentation?.apiVersion ?? null,
        },
      };
      await client.query(
        `UPDATE wms.provider_onboarding
            SET stage = 'ready',
                paused_at = null,
                metadata = $2::jsonb,
                updated_by = $3,
                updated_at = $4
          WHERE onboarding_id = $1`,
        [
          id,
          JSON.stringify(metadata),
          checkedActorValue,
          this.now(),
        ],
      );
      await this.recordEvent(client, {
        onboardingId: id,
        eventType: 'resumed',
        fromStage: current.stage,
        toStage: 'ready',
        actor: checkedActorValue,
        reasonCode: reason,
        evidenceSha256: evidence,
      });
      return this.get(id, client);
    });
  }
}

export const WMS_ONBOARDING_STAGES = Object.freeze([...STAGES]);
