import assert from 'node:assert/strict';
import test from 'node:test';

import { wmsCredentialRoot } from '../lib/wms/core/credential-vault.mjs';
import {
  evaluateOnboardingReadiness,
  WMS_ONBOARDING_STAGES,
} from '../lib/wms/provider-onboarding.mjs';
import {
  supportedWmsProviderCodes,
} from '../lib/wms/registry.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';

test('new warehouse onboarding starts at profile and cannot claim readiness', () => {
  const readiness = evaluateOnboardingReadiness({
    onboarding: {
      provider_code: null,
      verification_evidence_sha256: null,
    },
  });
  assert.deepEqual(readiness, {
    prerequisiteChecks: {
      identityAssigned: false,
      manifestValid: false,
      adapterImplemented: false,
      providerRegisteredDisabled: false,
      accountRegisteredDisabled: false,
      credentialNamespaceIsolated: false,
      capabilitiesRecorded: false,
    },
    prerequisitesSatisfied: false,
    checks: {
      identityAssigned: false,
      manifestValid: false,
      adapterImplemented: false,
      providerRegisteredDisabled: false,
      accountRegisteredDisabled: false,
      credentialNamespaceIsolated: false,
      capabilitiesRecorded: false,
      verificationEvidenceRecorded: false,
    },
    readyForActivation: false,
    nextRequired: 'assign_provider_identity',
  });
  assert.equal(WMS_ONBOARDING_STAGES[0], 'profile');
});

test('readiness requires isolated namespace, disabled account and capability evidence', () => {
  const sha256 = 'a'.repeat(64);
  const readiness = evaluateOnboardingReadiness({
    onboarding: {
      provider_code: 'demo_wms',
      verification_evidence_sha256: sha256,
    },
    manifestState: {
      valid: true,
      adapterSupported: true,
      sha256,
    },
    provider: {
      provider_code: 'demo_wms',
      enabled: false,
      manifest_sha256: sha256,
    },
    account: {
      provider_code: 'demo_wms',
      enabled: false,
      credential_ref: 'dpapi:wms/demo_wms',
    },
    capabilities: [{ support_status: 'supported' }],
  });
  assert.equal(readiness.readyForActivation, true);
  assert.equal(readiness.nextRequired, 'activate');

  const contaminated = evaluateOnboardingReadiness({
    onboarding: { provider_code: 'demo_wms' },
    manifestState: { valid: true, adapterSupported: true, sha256 },
    provider: {
      provider_code: 'demo_wms',
      enabled: false,
      manifest_sha256: sha256,
    },
    account: {
      provider_code: 'demo_wms',
      enabled: false,
      credential_ref: 'dpapi:wms/boostware',
    },
    capabilities: [{ support_status: 'supported' }],
  });
  assert.equal(contaminated.checks.credentialNamespaceIsolated, false);
  assert.equal(contaminated.readyForActivation, false);
});

test('unsupported warehouse systems fail closed and use provider-scoped vaults', () => {
  assert.deepEqual(
    supportedWmsProviderCodes(),
    ['boostware', 'miaoshou_erp'],
  );
  assert.throws(
    () => createWmsRuntime({ providerCode: 'demo_wms' }),
    (error) => error.code === 'WMS_ADAPTER_NOT_IMPLEMENTED',
  );
  assert.match(
    wmsCredentialRoot('demo_wms'),
    /[\\/]\.secrets[\\/]wms[\\/]demo_wms$/,
  );
  assert.notEqual(
    wmsCredentialRoot('demo_wms'),
    wmsCredentialRoot('boostware'),
  );
});
