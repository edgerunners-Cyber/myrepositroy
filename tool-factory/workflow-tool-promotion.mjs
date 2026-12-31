import crypto from 'node:crypto';

import { WORKFLOW_CATALOG } from './workflow-catalog.mjs';

const TOOL_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,6}$/;
const REVIEWER = /^[A-Za-z0-9_.:-]{3,120}$/;

function sha256Text(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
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
      // Preserve original promotion failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

function catalogAtoms(catalog) {
  const atoms = new Map();
  for (const workflow of catalog.workflows) {
    for (const atom of workflow.atoms) {
      atoms.set(atom.tool_name, {
        workflowCode: workflow.workflow_code,
        manifestVersion: workflow.manifest_version,
        manifestSha256: workflow.manifest_sha256,
        atom,
      });
    }
  }
  return atoms;
}

export class WorkflowToolPromotionService {
  constructor({
    pool,
    catalog = WORKFLOW_CATALOG,
    clock = () => new Date(),
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Workflow tool promotion requires PostgreSQL pool');
    }
    this.pool = pool;
    this.catalog = catalog;
    this.clock = clock;
  }

  async review({ toolNames = null } = {}) {
    const atoms = catalogAtoms(this.catalog);
    const selected = toolNames === null
      ? [...atoms.keys()]
      : [...new Set(toolNames)];
    if (
      selected.length === 0
      || selected.some((toolName) => !TOOL_NAME.test(toolName))
    ) {
      throw new Error('Workflow promotion tool selection invalid');
    }
    const unknown = selected.filter((toolName) => !atoms.has(toolName));
    if (unknown.length > 0) {
      throw new Error(`Workflow promotion tool unknown: ${unknown[0]}`);
    }
    const latest = new Map((await this.pool.query(
      `SELECT DISTINCT ON (workflow_code)
              workflow_code, manifest_version, manifest_sha256
         FROM tool_factory.workflow_manifest
        ORDER BY workflow_code, manifest_version DESC`,
    )).rows.map((row) => [row.workflow_code, row]));
    const registry = new Map((await this.pool.query(
      `SELECT tool_name, registration_status, enabled
         FROM tool_factory.tool_registry
        WHERE tool_name = ANY($1::text[])`,
      [selected],
    )).rows.map((row) => [row.tool_name, row]));
    const results = selected.map((toolName) => {
      const entry = atoms.get(toolName);
      const currentManifest = latest.get(entry.workflowCode);
      const currentRegistry = registry.get(toolName);
      const blockers = [];
      if (!currentManifest) {
        blockers.push('manifest_not_registered');
      } else if (currentManifest.manifest_sha256 !== entry.manifestSha256) {
        blockers.push('catalog_manifest_not_active');
      }
      if (!currentRegistry) {
        blockers.push('tool_registry_missing');
      } else if (
        !['proposed', 'ready', 'disabled'].includes(
          currentRegistry.registration_status,
        )
      ) {
        blockers.push('registration_status_not_promotable');
      }
      if (entry.atom.handler_status !== 'bound_verified') {
        blockers.push('handler_not_verified');
      }
      if (entry.atom.contract_status !== 'official_document_present') {
        blockers.push('official_contract_not_present');
      }
      if (![
        'verified',
        'official_write_response',
      ].includes(entry.atom.readback?.status)) {
        blockers.push('terminal_evidence_not_bound');
      }
      if (
        !Array.isArray(entry.atom.integration_blockers)
        || entry.atom.integration_blockers.length > 0
      ) {
        blockers.push('integration_blockers_present');
      }
      if (
        entry.atom.maximum_attempts !== 1
        || entry.atom.capability_class !== 'external_write'
      ) {
        blockers.push('write_attempt_boundary_invalid');
      }
      return {
        toolName,
        workflowCode: entry.workflowCode,
        manifestVersion: entry.manifestVersion,
        manifestSha256: entry.manifestSha256,
        registrationStatus:
          currentRegistry?.registration_status ?? null,
        handlerStatus: entry.atom.handler_status,
        evidenceStatus: entry.atom.readback?.status ?? null,
        eligible: blockers.length === 0,
        blockers,
      };
    });
    return {
      schemaVersion: 'workflow-tool-promotion-review.v1',
      ok: results.every((item) => item.eligible),
      catalogVersion: this.catalog.catalog_version,
      reviewedAt: new Date(this.clock()).toISOString(),
      tools: results,
      externalWrites: 0,
    };
  }

  async promote({
    toolNames,
    reason,
    reviewer,
    reviewed,
  }) {
    if (reviewed !== true) {
      throw new Error('Workflow tool promotion requires explicit review');
    }
    if (
      typeof reason !== 'string'
      || !reason.trim()
      || reason.length > 300
      || typeof reviewer !== 'string'
      || !REVIEWER.test(reviewer)
    ) {
      throw new Error('Workflow tool promotion authorization invalid');
    }
    const review = await this.review({ toolNames });
    if (!review.ok) {
      const blocked = review.tools
        .filter((item) => !item.eligible)
        .map((item) => `${item.toolName}:${item.blockers.join(',')}`);
      throw new Error(`Workflow tool promotion blocked: ${blocked.join('; ')}`);
    }
    const promotedAt = new Date(this.clock()).toISOString();
    const reasonSha256 = sha256Text(reason.trim());
    const results = await transaction(this.pool, async (client) => {
      const updated = [];
      for (const item of review.tools) {
        const current = (await client.query(
          `SELECT registration_status
             FROM tool_factory.tool_registry
            WHERE tool_name = $1
            FOR UPDATE`,
          [item.toolName],
        )).rows[0];
        if (current.registration_status !== 'ready') {
          await client.query(
            `UPDATE tool_factory.tool_registry
                SET registration_status = 'ready',
                    enabled = true,
                    registration_updated_at = $2
              WHERE tool_name = $1`,
            [item.toolName, promotedAt],
          );
        }
        await client.query(
          `INSERT INTO tool_factory.audit_event (
               entity_type, entity_id, event_code, actor_role, metadata
           ) VALUES (
               'tool_registry', $1, 'registration_ready_reviewed',
               'workflow_tool_reviewer', $2::jsonb
           )`,
          [
            item.toolName,
            JSON.stringify({
              reviewer,
              reasonSha256,
              previousStatus: current.registration_status,
              catalogVersion: review.catalogVersion,
              manifestVersion: item.manifestVersion,
              manifestSha256: item.manifestSha256,
              evidenceStatus: item.evidenceStatus,
            }),
          ],
        );
        updated.push({
          toolName: item.toolName,
          previousStatus: current.registration_status,
          status: 'ready',
        });
      }
      return updated;
    });
    return {
      schemaVersion: 'workflow-tool-promotion-result.v1',
      ok: true,
      reviewer,
      reasonSha256,
      promotedAt,
      catalogVersion: review.catalogVersion,
      results,
      promotedCount: results.filter(
        (item) => item.previousStatus !== 'ready',
      ).length,
      externalWrites: 0,
    };
  }
}
