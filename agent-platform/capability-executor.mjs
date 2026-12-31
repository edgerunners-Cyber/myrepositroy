import {
  assertNoCredentialFields,
} from '../lib/control-plane-contracts.mjs';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  AGENT_WORKFORCE_CATALOG,
  resolveRegisteredCapabilityAgent,
  validateAgentWorkforceCatalog,
} from './catalog.mjs';

const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const MAXIMUM_INPUT_BYTES = 1024 * 1024;
const MAXIMUM_OUTPUT_BYTES = 256 * 1024;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function serializedSize(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function safeErrorCode(error, fallback) {
  return typeof error?.code === 'string' && ERROR_CODE.test(error.code)
    ? error.code
    : fallback;
}

export class CapabilityAgentExecutor {
  constructor({
    service,
    handlers,
    catalog = AGENT_WORKFORCE_CATALOG,
    heartbeatIntervalMs = 30_000,
    maximumRuntimeMs = 300_000,
  }) {
    if (
      !service
      || typeof service.startCapabilityRun !== 'function'
      || typeof service.heartbeatCapabilityRun !== 'function'
      || typeof service.completeCapabilityRun !== 'function'
    ) {
      throw new Error('Capability agent executor requires agent service');
    }
    if (!plainObject(handlers)) {
      throw new Error('Capability agent handlers invalid');
    }
    if (
      !Number.isSafeInteger(heartbeatIntervalMs)
      || heartbeatIntervalMs < 1_000
      || heartbeatIntervalMs > 60_000
    ) {
      throw new Error('Capability agent heartbeat interval invalid');
    }
    if (
      !Number.isSafeInteger(maximumRuntimeMs)
      || maximumRuntimeMs < 10
      || maximumRuntimeMs > 1_800_000
    ) {
      throw new Error('Capability agent runtime limit invalid');
    }
    validateAgentWorkforceCatalog(catalog);
    this.service = service;
    this.handlers = handlers;
    this.catalog = catalog;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.maximumRuntimeMs = maximumRuntimeMs;
  }

  async execute({ agentId, capability, input = {} }) {
    const candidate = resolveRegisteredCapabilityAgent(
      agentId,
      this.catalog,
    );
    if (candidate.status !== 'active') {
      throw new Error('Capability agent inactive');
    }
    const definition = candidate.capabilities.find(
      (item) => item.capability === capability,
    );
    if (!definition) {
      throw new Error('Capability unavailable for agent');
    }
    const handler = this.handlers[capability];
    if (typeof handler !== 'function') {
      throw new Error('Capability handler unavailable');
    }
    if (
      !plainObject(input)
      || serializedSize(input) > MAXIMUM_INPUT_BYTES
    ) {
      throw new Error('Capability input invalid');
    }
    assertNoCredentialFields(input, 'capabilityInput');
    const inputSha256 = sha256Json(input);
    const run = await this.service.startCapabilityRun({
      agentId,
      capability,
      inputSha256,
      catalog: this.catalog,
    });
    let output;
    let heartbeatError = null;
    let heartbeatInFlight = Promise.resolve();
    const heartbeat = () => {
      if (heartbeatError !== null) return;
      heartbeatInFlight = heartbeatInFlight.then(async () => {
        if (heartbeatError !== null) return;
        try {
          await this.service.heartbeatCapabilityRun({
            runId: run.runId,
            leaseToken: run.leaseToken,
          });
        } catch (error) {
          heartbeatError = error;
        }
      });
    };
    const heartbeatTimer = setInterval(
      heartbeat,
      this.heartbeatIntervalMs,
    );
    heartbeatTimer.unref?.();
    const abortController = new AbortController();
    let runtimeTimer;
    try {
      const runtime = new Promise((_, reject) => {
        runtimeTimer = setTimeout(() => {
          const error = new Error('Capability handler exceeded runtime limit');
          error.code = 'CAPABILITY_RUN_TIMEOUT';
          abortController.abort(error);
          reject(error);
        }, this.maximumRuntimeMs);
        runtimeTimer.unref?.();
      });
      output = await Promise.race([
        Promise.resolve().then(() => handler(
          structuredClone(input),
          { signal: abortController.signal },
        )),
        runtime,
      ]);
      if (
        !plainObject(output)
        || serializedSize(output) > MAXIMUM_OUTPUT_BYTES
        || (output.externalWrites !== undefined && output.externalWrites !== 0)
      ) {
        const error = new Error('Capability output invalid');
        error.code = 'CAPABILITY_OUTPUT_INVALID';
        throw error;
      }
      assertNoCredentialFields(output, 'capabilityOutput');
    } catch (error) {
      clearTimeout(runtimeTimer);
      clearInterval(heartbeatTimer);
      await heartbeatInFlight;
      const failure = heartbeatError ?? error;
      const errorCode = safeErrorCode(
        failure,
        'CAPABILITY_EXECUTION_FAILED',
      );
      try {
        await this.service.completeCapabilityRun({
          runId: run.runId,
          leaseToken: run.leaseToken,
          status: 'failed',
          errorCode,
        });
      } catch {
        // The run remains leased until recovery marks it failed. Never retry.
      }
      return {
        ok: false,
        runId: run.runId,
        agentId,
        capability,
        status: 'failed',
        errorCode,
        attemptCount: 1,
        externalWrites: 0,
      };
    }
    clearTimeout(runtimeTimer);
    clearInterval(heartbeatTimer);
    await heartbeatInFlight;
    if (heartbeatError !== null) {
      const errorCode = safeErrorCode(
        heartbeatError,
        'CAPABILITY_LEASE_LOST',
      );
      try {
        await this.service.completeCapabilityRun({
          runId: run.runId,
          leaseToken: run.leaseToken,
          status: 'failed',
          errorCode,
        });
      } catch {
        // Expired-run recovery is the final owner of an unconfirmed finish.
      }
      return {
        ok: false,
        runId: run.runId,
        agentId,
        capability,
        status: 'failed',
        errorCode,
        attemptCount: 1,
        externalWrites: 0,
      };
    }
    const outputSha256 = sha256Json(output);
    try {
      await this.service.completeCapabilityRun({
        runId: run.runId,
        leaseToken: run.leaseToken,
        status: 'succeeded',
        outputSha256,
      });
    } catch {
      return {
        ok: false,
        runId: run.runId,
        agentId,
        capability,
        status: 'failed',
        errorCode: 'CAPABILITY_COMPLETION_FAILED',
        attemptCount: 1,
        externalWrites: 0,
      };
    }
    return {
      ok: true,
      runId: run.runId,
      agentId,
      capability,
      status: 'succeeded',
      outputSha256,
      output,
      attemptCount: 1,
      externalWrites: 0,
    };
  }
}
