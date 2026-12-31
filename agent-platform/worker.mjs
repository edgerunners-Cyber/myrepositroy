import {
  AGENT_WORKFORCE_CATALOG,
  agentWorkforceSummary,
} from './catalog.mjs';

export class AgentPlatformWorker {
  constructor({ service }) {
    if (
      !service
      || typeof service.publishWorkforceCatalog !== 'function'
      || typeof service.recoverExpiredCapabilityRuns !== 'function'
      || typeof service.snapshot !== 'function'
    ) {
      throw new Error('Agent platform worker requires agent service');
    }
    this.service = service;
  }

  async runOnce() {
    const leaseRecovery = await this.service.recoverExpiredCapabilityRuns();
    const release = await this.service.publishWorkforceCatalog(
      AGENT_WORKFORCE_CATALOG,
    );
    return {
      schemaVersion: 'agent-platform-worker-result.v1',
      catalog: {
        ...release,
        ...agentWorkforceSummary(AGENT_WORKFORCE_CATALOG),
      },
      approvalAuthority: false,
      dispatchAuthority: false,
      leaseRecovery,
      externalWrites: 0,
    };
  }
}
