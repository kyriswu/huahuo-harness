// Missing primary model settings keep the original deterministic-only paths active.
const decisionDefault = 'openai/gpt-6.1-terra';
const utilityDefault = 'openai/gpt-5.4-mini';

function primary(value: string | undefined) {
  const id = value?.trim();
  return id === 'default' ? decisionDefault : id || undefined;
}

export function harnessModels(env: NodeJS.ProcessEnv = process.env) {
  const planner = primary(env.HARNESS_PLANNER_MODEL);
  const vision = primary(env.HARNESS_VISION_MODEL) ?? planner;
  const utility = vision ? env.HARNESS_UTILITY_MODEL?.trim() || utilityDefault : undefined;
  return { planner, vision, utility };
}

export function visionRecoveryEnabled(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.HARNESS_VISION_RECOVERY;
  return configured === undefined ? env.HUAHUO_AUTH_ENVIRONMENT === 'test' : configured === '1';
}
