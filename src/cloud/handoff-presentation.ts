import type { HandoffState } from '../shared/protocol.js';

type HandoffSummary = Pick<HandoffState, 'challenge' | 'reply' | 'operatorControls'> & Partial<Pick<HandoffState, 'prompt' | 'monitoring'>>;

// Embedded in Admin and used by notification channels. Job state and decisions
// still come from the Runner and are validated again when the operator replies.
export function handoffPresentation(request: HandoffSummary, completion?: string, caseTitle?: string) {
  const task = {
    permission: ['手机在等你授权', '请在手机上按用例要求选择。'],
    picker: ['手机在等你选文件', '请选这次要用的照片或文件。'],
    biometric: ['手机在等你验证身份', '请按手机上的提示操作。'],
    membership: ['手机出现了会员提示', '请看看页面显示了什么，填到下面。'],
    'manual-verification': ['需要你确认结果', '请看手机，确认后点「确认并继续」。'],
    'assertion-review': ['还没看到预期结果', '请看一下手机现在显示什么。'],
    'unexpected-prompt': ['手机弹出了提示', '请保留弹窗，把标题和选项填到下面。'],
    'pairing-button': ['设备还没配对', '请按用例要求在测试设备上操作。'],
  };
  const [title, fallback] = request.challenge ? task[request.challenge] : [
    '测试需要你操作一下', '请在测试手机上完成这一步。',
  ];
  const prompt = request.prompt?.trim();
  const assertionDetail = completion ? prompt?.replace(/^本步预期显示「[^」]+」。\s*/, '').trim() : prompt;
  const instruction = request.challenge === 'assertion-review'
    ? [assertionDetail, fallback].filter(Boolean).join(' ')
    : prompt || fallback;
  const caseName = caseTitle === prompt || /^等待人工「|^请求人工「/.test(caseTitle || '') ? undefined : caseTitle;
  const blocked = request.reply?.decision === 'blocked';
  const feedback = blocked ? undefined : {
    label: '你看到了什么？',
    placeholder: request.challenge === 'assertion-review'
      ? '例如：还在加载'
      : '例如：弹窗写着什么',
    help: '别填密码或验证码。',
  };
  type Choice = { decision: NonNullable<HandoffState['reply']>['decision']; label: string };
  const choices: Choice[] = [];
  if (blocked) return { title, instruction, completion, caseName, feedback, choices };
  if (request.challenge === 'manual-verification') {
    if (!request.reply) choices.push({ decision: 'confirmed', label: '确认并继续' });
  } else {
    choices.push({ decision: 'recheck', label: '再检查一次' });
    if (!request.reply && request.operatorControls) {
      if (!request.challenge) choices.push({ decision: 'attested', label: '这一步已完成' });
      choices.push({ decision: 'skipped', label: '跳过这一步' }, { decision: 'stopped', label: '停止这条用例' });
    } else if (!request.reply && request.challenge !== 'assertion-review') {
      choices.push({ decision: 'blocked', label: '我处理不了' });
    }
  }
  return { title, instruction, completion, caseName, feedback, choices };
}
