import crypto from 'node:crypto';
import {
  validateWorkflowManifest,
  workflowManifestSha256,
} from './workflow-catalog.mjs';

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function manifestCore(manifest) {
  if (!plainObject(manifest)) {
    throw new Error('Workflow manifest must be an object');
  }
  const core = structuredClone(manifest);
  delete core.manifest_sha256;
  delete core.catalog_sha256;
  const errors = validateWorkflowManifest(core);
  if (errors.length > 0) {
    throw new Error(`Workflow manifest invalid: ${errors.join('; ')}`);
  }
  return core;
}

function safeDatabaseError(error, fallback) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 100)
    : fallback;
  return {
    ok: false,
    error_code: code,
  };
}

async function inTransaction(pool, work) {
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
      // Preserve the original onboarding error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class ToolWorkflowOnboardingService {
  constructor({
    pool,
    clock = () => new Date(),
    id = () => crypto.randomUUID(),
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Tool workflow onboarding requires PostgreSQL pool');
    }
    this.pool = pool;
    this.clock = clock;
    this.id = id;
  }

  async audit(client, {
    entityType,
    entityId,
    eventCode,
    metadata,
  }) {
    await client.query(
      `INSERT INTO tool_factory.audit_event (
           entity_type, entity_id, event_code, actor_role, metadata
       )
       VALUES ($1, $2, $3, 'tool_workflow_inspector', $4::jsonb)`,
      [
        entityType,
        entityId,
        eventCode,
        JSON.stringify(metadata),
      ],
    );
  }

  async registerManifest(manifest) {
    const core = manifestCore(manifest);
    const manifestSha256 = workflowManifestSha256(core);
    const registeredAt = new Date(this.clock());
    if (!Number.isFinite(registeredAt.getTime())) {
      throw new Error('Workflow registration time invalid');
    }
    return inTransaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT manifest_id, manifest_sha256
           FROM tool_factory.workflow_manifest
          WHERE workflow_code = $1
            AND manifest_version = $2`,
        [core.workflow_code, core.manifest_version],
      )).rows[0];
      if (existing) {
        if (existing.manifest_sha256 !== manifestSha256) {
          throw new Error(
            'Workflow manifest version content changed without a new version',
          );
        }
        return {
          workflowCode: core.workflow_code,
          manifestVersion: core.manifest_version,
          manifestSha256,
          duplicate: true,
          atomsRegistered: 0,
          atomsProposed: 0,
          executableAtoms: 0,
          externalWrites: 0,
        };
      }

      const manifestId = this.id();
      const externalWriteAtoms = core.atoms.filter(
        (atom) => atom.capability_class === 'external_write',
      ).length;
      await client.query(
        `INSERT INTO tool_factory.workflow_manifest (
             manifest_id, workflow_code, manifest_version,
             manifest_sha256, source_binding_status, source_project_ref,
             orchestration_owner, manifest, atom_count,
             external_write_atoms, executable_atoms, external_writes,
             registered_at
         )
         VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, 0, 0, $11
         )`,
        [
          manifestId,
          core.workflow_code,
          core.manifest_version,
          manifestSha256,
          core.source_binding_status,
          core.source_project_ref,
          core.orchestration_owner,
          JSON.stringify(core),
          core.atoms.length,
          externalWriteAtoms,
          registeredAt,
        ],
      );
      await this.audit(client, {
        entityType: 'workflow_manifest',
        entityId: manifestId,
        eventCode: 'workflow_proposed',
        metadata: {
          workflowCode: core.workflow_code,
          manifestVersion: core.manifest_version,
          manifestSha256,
          externalWriteAtoms,
          executableAtoms: 0,
          externalWrites: 0,
        },
      });

      for (const [index, atom] of core.atoms.entries()) {
        const current = (await client.query(
          `SELECT domain, capability_class, requires_approval,
                  maximum_attempts, registration_status
             FROM tool_factory.tool_registry
            WHERE tool_name = $1
            FOR UPDATE`,
          [atom.tool_name],
        )).rows[0];
        if (!current) {
          await client.query(
            `INSERT INTO tool_factory.tool_registry (
                 tool_name, domain, capability_class, requires_approval,
                 enabled, maximum_attempts, registration_status,
                 registration_updated_at
             )
             VALUES ($1, $2, $3, $4, false, $5, 'proposed', $6)`,
            [
              atom.tool_name,
              atom.domain,
              atom.capability_class,
              atom.requires_approval,
              atom.maximum_attempts,
              registeredAt,
            ],
          );
        } else if (
          current.domain !== atom.domain
          || current.capability_class !== atom.capability_class
          || current.requires_approval !== atom.requires_approval
          || Number(current.maximum_attempts) !== atom.maximum_attempts
          || current.registration_status !== 'proposed'
        ) {
          throw new Error(
            `Workflow atom conflicts with existing registry: ${atom.tool_name}`,
          );
        }
        await client.query(
          `INSERT INTO tool_factory.workflow_tool (
               workflow_code, manifest_version, capability_order,
               tool_name, capability_class, factory_registration,
               official_document_id, official_method,
               official_path_template, contract_status, handler_status,
               requires_approval, maximum_attempts, sensitive_outputs,
               external_writes, registered_at
           )
           VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               $12, $13, $14::jsonb, 0, $15
           )`,
          [
            core.workflow_code,
            core.manifest_version,
            index + 1,
            atom.tool_name,
            atom.capability_class,
            atom.factory_registration,
            atom.official.document_id,
            atom.official_method,
            atom.official_path_template,
            atom.contract_status,
            atom.handler_status,
            atom.requires_approval,
            atom.maximum_attempts,
            JSON.stringify(atom.sensitive_outputs),
            registeredAt,
          ],
        );
        await this.audit(client, {
          entityType: 'workflow_tool',
          entityId: `${core.workflow_code}:${atom.tool_name}`,
          eventCode: 'workflow_atom_proposed',
          metadata: {
            workflowCode: core.workflow_code,
            manifestVersion: core.manifest_version,
            toolName: atom.tool_name,
            capabilityClass: atom.capability_class,
            factoryRegistration: atom.factory_registration,
            handlerStatus: atom.handler_status,
            executable: false,
            externalWrites: 0,
          },
        });
      }
      return {
        workflowCode: core.workflow_code,
        manifestVersion: core.manifest_version,
        manifestSha256,
        duplicate: false,
        atomsRegistered: core.atoms.length,
        atomsProposed: core.atoms.filter(
          (atom) => atom.factory_registration === 'proposed',
        ).length,
        atomsBlocked: core.atoms.filter(
          (atom) => atom.factory_registration === 'blocked',
        ).length,
        executableAtoms: 0,
        externalWrites: 0,
      };
    });
  }

  async status() {
    const rows = (await this.pool.query(
      `SELECT DISTINCT ON (workflow_code)
              workflow_code, manifest_version, manifest_sha256,
              source_binding_status, source_project_ref,
              atom_count, proposed_atoms, blocked_atoms,
              unbound_handlers, executable_atoms
         FROM (
             SELECT m.workflow_code, m.manifest_version, m.manifest_sha256,
                    m.source_binding_status, m.source_project_ref,
                    count(w.tool_name)::int AS atom_count,
                    count(*) FILTER (
                        WHERE w.factory_registration = 'proposed'
                    )::int AS proposed_atoms,
                    count(*) FILTER (
                        WHERE w.factory_registration = 'blocked'
                    )::int AS blocked_atoms,
                    count(*) FILTER (
                        WHERE w.handler_status = 'not_bound'
                    )::int AS unbound_handlers,
                    count(*) FILTER (
                        WHERE r.registration_status = 'ready'
                    )::int AS executable_atoms
               FROM tool_factory.workflow_manifest m
               JOIN tool_factory.workflow_tool w
                 ON w.workflow_code = m.workflow_code
                AND w.manifest_version = m.manifest_version
               JOIN tool_factory.tool_registry r
                 ON r.tool_name = w.tool_name
              GROUP BY m.workflow_code, m.manifest_version, m.manifest_sha256,
                       m.source_binding_status, m.source_project_ref
         ) versions
        ORDER BY workflow_code, manifest_version DESC`,
    )).rows;
    return {
      schema_version: 1,
      ok: true,
      workflows: rows.map((row) => ({
        workflowCode: row.workflow_code,
        manifestVersion: row.manifest_version,
        manifestSha256: row.manifest_sha256,
        sourceBindingStatus: row.source_binding_status,
        sourceProjectRef: row.source_project_ref,
        atomCount: Number(row.atom_count),
        proposedAtoms: Number(row.proposed_atoms),
        blockedAtoms: Number(row.blocked_atoms),
        unboundHandlers: Number(row.unbound_handlers),
        executableAtoms: Number(row.executable_atoms),
        externalWrites: 0,
      })),
      externalWrites: 0,
    };
  }

  async verify() {
    let row;
    try {
      row = (await this.pool.query(
        `WITH latest AS (
             SELECT DISTINCT ON (workflow_code)
                    workflow_code, manifest_version
               FROM tool_factory.workflow_manifest
              ORDER BY workflow_code, manifest_version DESC
         )
         SELECT
             to_regclass(
                 'tool_factory.workflow_manifest'
             ) IS NOT NULL AS migration_present,
             (
                 SELECT count(*)::int
                   FROM pg_trigger t
                  WHERE NOT t.tgisinternal
                    AND t.tgname IN (
                        'workflow_manifest_immutable',
                        'workflow_tool_immutable',
                        'workflow_tool_requires_proposed_registry'
                    )
             ) AS guards_present,
             (
                 SELECT count(*)::int
                   FROM tool_factory.workflow_tool w
                   JOIN latest l
                     ON l.workflow_code = w.workflow_code
                    AND l.manifest_version = w.manifest_version
                   JOIN tool_factory.tool_registry r
                     ON r.tool_name = w.tool_name
                  WHERE r.registration_status = 'ready'
                    AND (
                        w.handler_status <> 'bound_verified'
                        OR w.contract_status <> 'official_document_present'
                    )
             ) AS unsafe_ready_atoms,
             (
                 SELECT count(*)::int
                   FROM tool_factory.workflow_tool
                  WHERE external_writes <> 0
             ) AS write_violations`,
      )).rows[0];
    } catch (error) {
      return {
        schema_version: 1,
        ...safeDatabaseError(
          error,
          'WORKFLOW_ONBOARDING_VERIFY_FAILED',
        ),
        checks: {
          migrationPresent: false,
          immutableGuardsPresent: false,
          noUnsafeReadyAtoms: false,
          noOnboardingExternalWrites: false,
        },
        externalWrites: 0,
      };
    }
    const checks = {
      migrationPresent: row?.migration_present === true,
      immutableGuardsPresent: Number(row?.guards_present) === 3,
      noUnsafeReadyAtoms: Number(row?.unsafe_ready_atoms) === 0,
      noOnboardingExternalWrites: Number(row?.write_violations) === 0,
    };
    return {
      schema_version: 1,
      ok: Object.values(checks).every(Boolean),
      checks,
      unsafeReadyAtoms: Number(row?.unsafe_ready_atoms ?? 0),
      writeViolations: Number(row?.write_violations ?? 0),
      externalWrites: 0,
    };
  }
}
