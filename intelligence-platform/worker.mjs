import path from 'node:path';
import {
  INTELLIGENCE_POLICY_CATALOG,
} from './policies.mjs';
import { scanKnowledgeRegistry } from './knowledge-registry.mjs';

export class IntelligenceWorker {
  constructor({ service, projectRoot, now = () => new Date() }) {
    if (
      !service
      || typeof service.publishPolicyCatalog !== 'function'
      || typeof service.proposeKnowledgeReview !== 'function'
      || typeof service.reconcileKnowledgeReviews !== 'function'
    ) {
      throw new Error('Intelligence worker requires intelligence service');
    }
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
      throw new Error('Intelligence worker projectRoot must be absolute');
    }
    if (typeof now !== 'function') {
      throw new Error('Intelligence worker clock invalid');
    }
    this.service = service;
    this.projectRoot = projectRoot;
    this.now = now;
  }

  async runOnce({ asOf = this.now() } = {}) {
    const policies = await this.service.publishPolicyCatalog(
      INTELLIGENCE_POLICY_CATALOG,
    );
    const registry = await scanKnowledgeRegistry({
      projectRoot: this.projectRoot,
      asOf,
    });
    let created = 0;
    let existing = 0;
    const proposals = [];
    for (const candidate of registry.proposals) {
      const result = await this.service.proposeKnowledgeReview(candidate);
      if (result.created) created += 1;
      else existing += 1;
      proposals.push({
        proposalId: String(result.proposalId),
        knowledgeId: result.knowledgeId,
        reasonCode: result.reasonCode,
        status: result.status,
        created: result.created,
      });
    }
    const reconciliation = await this.service.reconcileKnowledgeReviews({
      activeDedupeKeys: registry.proposals.map(
        (candidate) => candidate.dedupeKey,
      ),
    });
    return {
      schemaVersion: 'intelligence-worker-result.v1',
      asOfDate: registry.asOfDate,
      policy: {
        catalogVersion: policies.catalogVersion,
        catalogSha256: policies.catalogSha256,
        policyCount: policies.policyCount,
        created: policies.created,
        active: policies.active,
      },
      knowledge: {
        discovered: registry.discovered,
        knowledgeIds: registry.knowledgeIds,
        inspectedProposals: registry.proposals.length,
        created,
        existing,
        proposals,
        reconciled: reconciliation,
      },
      externalWrites: 0,
      knowledgeFilesModified: 0,
    };
  }
}
