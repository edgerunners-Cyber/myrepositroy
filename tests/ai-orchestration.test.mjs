import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyzeGenericAiEvent,
  validateGenericAnalysis,
} from '../ai-platform/generic-analyst.mjs';

test('generic AI analyst grounds output and forces every action to approval', async () => {
  let observedPayload;
  const result = await analyzeGenericAiEvent({
    event: {
      event_id: '1',
      event_type: 'operations.exception.detected',
      domain: 'maintenance',
      entity_type: 'service',
      entity_id: 'worker-1',
      payload: {
        failedRuns: 3,
        queueLag: 20,
        accessToken: 'must-not-send',
      },
    },
    requestJson: async ({ userPayload }) => {
      observedPayload = userPayload;
      return {
        model: 'deepseek-chat',
        usage: { totalTokens: 80 },
        document: {
          summary: '运行任务出现连续失败。',
          key_findings: ['失败运行 3 个', '队列延迟 20'],
          risks: ['可能继续积压'],
          recommended_actions: [{
            action_type: 'requeue_failed_runs',
            target_type: 'worker',
            target_id: 'worker-1',
            parameters: { limit: 3 },
            rationale: '先恢复已失败且可安全重排的任务',
            requires_approval: false,
          }],
          follow_up: { review_in_days: 1, notes: '观察下个周期' },
        },
      };
    },
  });
  assert.equal(Object.hasOwn(observedPayload.payload, 'accessToken'), false);
  assert.equal(result.analysis.recommendedActions[0].requiresApproval, true);
  assert.equal(result.analysis.externalWrites, 0);
  assert.equal(result.agentCode, 'maintenance_analyst');
  assert.equal(result.inputSha256.length, 64);
  assert.equal(result.outputSha256.length, 64);
});

test('generic event validation rejects malformed actions', () => {
  assert.throws(
    () => validateGenericAnalysis({
      summary: 'summary',
      recommended_actions: [{
        action_type: 'BAD ACTION',
        target_type: 'worker',
        target_id: 'worker-1',
        parameters: {},
        rationale: 'why',
      }],
    }),
    /AI_ACTION_TYPE_INVALID/u,
  );
});

test('generic AI analyst rejects events without a registered skill', async () => {
  await assert.rejects(
    () => analyzeGenericAiEvent({
      event: {
        event_id: '2',
        event_type: 'unknown.event',
        domain: 'platform',
        entity_type: 'entity',
        entity_id: 'x',
        payload: {},
      },
      requestJson: async () => {
        throw new Error('must not call model');
      },
    }),
    (error) => error.code === 'AI_EVENT_UNSUPPORTED',
  );
});
