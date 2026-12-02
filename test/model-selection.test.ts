import assert from 'node:assert/strict';
import test from 'node:test';
import { harnessModels, visionRecoveryEnabled } from '../src/cloud/model-selection.js';

test('shared test defaults to vision recovery and an explicit override wins', () => {
  assert.equal(visionRecoveryEnabled({}), false);
  assert.equal(visionRecoveryEnabled({ HUAHUO_AUTH_ENVIRONMENT: 'production' }), false);
  assert.equal(visionRecoveryEnabled({ HUAHUO_AUTH_ENVIRONMENT: 'test' }), true);
  assert.equal(visionRecoveryEnabled({ HUAHUO_AUTH_ENVIRONMENT: 'test', HARNESS_VISION_RECOVERY: '0' }), false);
  assert.equal(visionRecoveryEnabled({ HARNESS_VISION_RECOVERY: '1' }), true);
});

test('a provider key or a utility override alone does not turn on planning, screenshot analysis or summaries', () => {
  const off = { planner: undefined, vision: undefined, utility: undefined };
  assert.deepEqual(harnessModels({ OPENAI_API_KEY: 'test' }), off);
  assert.deepEqual(harnessModels({ HARNESS_UTILITY_MODEL: 'openai/summary-fixture' }), off);
});

test('enabled decision roles select Terra and utility work selects mini', () => {
  assert.deepEqual(harnessModels({ HARNESS_PLANNER_MODEL: 'default' }), {
    planner: 'openai/gpt-6.1-terra', vision: 'openai/gpt-6.1-terra', utility: 'openai/gpt-5.4-mini',
  });
  assert.deepEqual(harnessModels({ HARNESS_VISION_MODEL: 'default' }), {
    planner: undefined, vision: 'openai/gpt-6.1-terra', utility: 'openai/gpt-5.4-mini',
  });
});

test('vision inherits an explicit planner and supports an independent override, including offline models', () => {
  assert.equal(harnessModels({ HARNESS_PLANNER_MODEL: 'openai/fixture' }).vision, 'openai/fixture');
  assert.deepEqual(harnessModels({
    HARNESS_PLANNER_MODEL: 'openai/planner', HARNESS_VISION_MODEL: 'openai/vision', HARNESS_UTILITY_MODEL: 'openai/summary',
  }), { planner: 'openai/planner', vision: 'openai/vision', utility: 'openai/summary' });
});
