import type { Missions } from './state.js';

export function goalPlatform() {
  return process.env.HARNESS_GOAL_PLATFORM === 'ios' ? 'ios' : 'android';
}

export function goalTarget() {
  const device = process.env.HARNESS_GOAL_DEVICE;
  if (device && /^[a-f0-9]{64}$/.test(device) && (process.env.HARNESS_BIND_HOST || '127.0.0.1') === '127.0.0.1'
    && !process.env.HUAHUO_AUTH_URL) return device;
}

export function executionIntent(text: string) {
  if (text.length > 4000 || /用例|测试方案|测试计划|测试清单|先别|先不|仅预览|只预览|不要|不用|不必|无需|禁止|请勿|暂不|仅讨论|怎么测|如何测|能不能帮我|可以帮我|注意事项|^(?:只|仅)|^#{1,6}\s/im.test(text)) return false;
  return /^(?:请|麻烦|你|帮我|给我|直接|现在|去|先|再|我们|来|试着|顺便|马上|可以|能否|一下|真机|自动|自主|\s)*(?:测(?:试)?|验证|检查|试试|体验|复现|跑一|看看|排查|找出|test\b|verify\b|check\b|reproduce\b)/i.test(text);
}

export function goalMessage(missions: Missions, id: string, conversation: string) {
  const state = missions.load(id)?.state;
  if (!state || state.conversation !== conversation) return;
  return { status: state.status === 'finished' ? 'completed' : 'planning',
    reply: state.report ?? state.progress, goalStatus: state.status };
}
