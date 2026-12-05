import type { HandoffState } from '../shared/protocol.js';

type HandoffSummary = Pick<HandoffState, 'challenge' | 'reply' | 'operatorControls'> & Partial<Pick<HandoffState, 'prompt' | 'monitoring'>>;

// Embedded in Admin and used by notification channels. Job state and decisions
// still come from the Runner and are validated again when the operator replies.
export function handoffPresentation(request: HandoffSummary, completion?: string) {
  const task = {
    permission: ['核对手机上的权限请求', '手机弹出了系统授权提示。', '看清权限名称，按本用例要求在测试手机上作出选择。'],
    picker: ['在手机上选择测试素材', '手机停在系统选择器。', '在测试手机上选择用例指定的照片或文件。'],
    biometric: ['在手机上完成本人验证', '手机正在等待本人验证。', '在测试手机上按系统提示完成本人验证。'],
    membership: ['核对当前账号的会员权益', '当前步骤出现会员权益提示。', '保留当前页面，核对测试账号权益，并说明屏幕显示的状态。'],
    'manual-verification': ['核对执行结果', 'Runner 需要你确认手机上的执行结果。', '查看测试手机，对照本步的完成条件。'],
    'assertion-review': ['查看断言复核结果', 'Runner 复查后仍未看到预期结果。', '对照预期检查测试手机。结果还在加载时可继续等待，页面异常时可描述现场或终止用例。'],
    'unexpected-prompt': ['查看手机上的弹窗', '手机上出现了阻塞当前步骤的提示。', '阅读弹窗标题和选项。若用例未指定怎么选，请保留弹窗并描述现场。'],
    'pairing-button': ['在测试硬件上完成配对操作', 'Runner 正在等待硬件配对信号。', '核对本次分配的硬件，再按用例要求进行配对。'],
  };
  const [title, situation, fallback] = request.challenge ? task[request.challenge] : [
    '完成测试手机上的操作', '用例停在需要你现场操作的一步。', '打开待办，在测试手机上完成当前步骤。处理后由 Runner 复查。',
  ];
  const blocked = request.reply?.decision === 'blocked';
  const feedback = blocked ? undefined : {
    label: '补充现场情况',
    placeholder: request.challenge === 'assertion-review'
      ? '例如：仍显示加载中，首页还未出现。'
      : '例如：弹窗标题和可见选项，或操作后停在哪一页。',
    help: '只填现场现象。密码和验证码请留在测试手机上。',
  };
  type Choice = { decision: NonNullable<HandoffState['reply']>['decision']; label: string };
  const choices: Choice[] = [];
  if (blocked) return { title, situation, instruction: request.prompt || fallback, completion, feedback, choices };
  if (request.challenge === 'manual-verification') {
    if (!request.reply) choices.push({ decision: 'confirmed', label: '确认并继续' });
  } else {
    choices.push({ decision: 'recheck', label: request.challenge === 'assertion-review' ? '继续等待复核' : '请 Runner 复查' });
    if (!request.reply && request.operatorControls) {
      if (!request.challenge) choices.push({ decision: 'attested', label: '人工确认本步完成' });
      choices.push({ decision: 'skipped', label: '跳过本步' }, { decision: 'stopped', label: '终止本条用例' });
    } else if (!request.reply && request.challenge !== 'assertion-review') {
      choices.push({ decision: 'blocked', label: '无法处理' });
    }
  }
  return { title, situation, instruction: request.prompt || fallback, completion, feedback, choices };
}
