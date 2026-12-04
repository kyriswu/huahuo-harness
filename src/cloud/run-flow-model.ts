import type { HandoffState, JobEvent, JobResult, JobStep, Locator } from '../shared/protocol.js';

type FlowRun = {
  job: { steps: JobStep[] };
  status: 'queued' | 'running' | 'completed' | 'interrupted';
  events: JobEvent[];
  handoffs?: HandoffState[];
  result?: JobResult;
  installPrompt?: { instruction: string };
  stepMonitoring?: { stepId: string; sequence: number; message: string; windowRecovery?: 'waiting' | 'verified' };
  caseStartedAt?: number;
  interruptionReason?: string;
  reviewPending?: boolean;
};

type FlowNode = {
  id: string;
  title: string;
  state: 'pending' | 'done' | 'current' | 'waiting' | 'problem' | 'skipped';
  label: string;
  events: JobEvent[];
  requests: HandoffState[];
  fork?: { first: string; second: string; firstSteps: number; secondSteps: number; choice?: 'first' | 'second' };
};

// The admin embeds this function in its browser script. Keep its runtime dependencies explicit.
export function flowSteps(run: FlowRun, displayText?: (target: Locator) => string | undefined):
  { nodes: FlowNode[]; currentId?: string; summary: string } {
  const verbs = { branch:'选择路径', wait: '等待出现', tap: '点按', assertVisible: '检查可见', assertText: '核对文字', typeText: '输入文字', handoff: '人工操作' };
  const nodes = run.job.steps.map((step): FlowNode => {
    const { using, value } = step.target;
    let name = displayText?.(step.target);
    if (!name && using === 'xpath') {
      const field = /^\(\/\/(?:android\.widget\.EditText|XCUIElementTypeTextField|XCUIElementTypeSecureTextField)\)\[([1-9]\d{0,3})\](?:\[@focused=(['"])(true|false)\2\])?$/.exec(value);
      if (field) name = '第 ' + field[1] + ' 个输入框' + (field[3] === 'true' ? '（有光标）' : field[3] === 'false' ? '（无光标）' : '');
    } else if (!name && using === '-android uiautomator') {
      const field = /^new UiSelector\(\)\.className\("android\.widget\.EditText"\)\.enabled\(true\)\.focusable\(true\)\.instance\((\d{1,4})\)$/.exec(value);
      if (field) name = '第 ' + (Number(field[1]) + 1) + ' 个可用输入框';
      else name = /^new UiSelector\(\)\.(?:text|description)\("([^"\\]+)"\)$/.exec(value)?.[1];
    }
    name ||= using === 'accessibility id' || using === 'id' ? value : step.id;
    if (step.action === 'branch') return { id:step.id, title:'按页面选择路径', state:'pending', label:'待执行', events:[], requests:[],
      fork:{ first:displayText?.(step.target) || step.target.value, second:displayText?.(step.alternative) || step.alternative.value,
        firstSteps:step.firstSteps, secondSteps:step.secondSteps } };
    const title = step.action === 'handoff' ? step.prompt : verbs[step.action] + ' · ' + name;
    return { id: step.id, title, state: 'pending', label: '待执行', events: [], requests: [] };
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  let started = run.caseStartedAt != null;
  for (const event of run.events) {
    if (event.kind === 'started') started = true;
    const node = event.stepId && byId.get(event.stepId);
    if (!node) continue;
    node.events.push(event);
    if (event.kind === 'step') {
      node.state = event.completionSource === 'operator-skipped' || event.completionSource === 'branch-not-taken' ? 'skipped' : 'done';
      node.label = event.completionSource === 'branch-not-taken' ? '本次未走' : node.state === 'skipped' ? '人工跳过' : '已完成';
      if (node.fork && event.branchPath) node.fork.choice = event.branchPath;
    }
  }
  for (const request of run.handoffs || []) byId.get(request.stepId)?.requests.push(request);
  for (const [i, node] of nodes.entries()) {
    const fork = node.fork;
    if (!fork?.choice) continue;
    const from = i + 1 + (fork.choice === 'first' ? fork.firstSteps : 0);
    const count = fork.choice === 'first' ? fork.secondSteps : fork.firstSteps;
    for (const unused of nodes.slice(from, from + count)) { unused.state = 'skipped'; unused.label = '本次未走'; }
  }
  const pending = nodes.find(node => node.state === 'pending');
  if (run.status === 'queued') return { nodes, summary: nodes.some(node => node.fork)
    ? '已排队，等待支持分支的 Runner 领取。' : '已排队，等待 Runner 领取。' };
  if (run.status === 'completed' || run.status === 'interrupted') {
    for (const node of nodes) if (node.state === 'pending') node.label = '无完成回执';
    const result = run.result;
    const affected = result?.stepId && byId.get(result.stepId);
    if (affected && result.verdict !== 'passed' && affected.state !== 'skipped') {
      affected.state = 'problem';
      affected.label = { failed: '失败', inconclusive: '未能核实', blocked: '执行受阻', 'needs-review': run.reviewPending ? '待复核' : '未能核实' }[result.verdict];
    }
    let summary = run.status === 'interrupted'
      ? (run.interruptionReason === 'build-preparation-interrupted' ? '设备准备期间连接中断。' : '执行已中断。')
      : '本次执行已结束。';
    if (run.reviewPending) summary += '设备待复核后继续接单。';
    if (result?.message) return { nodes, summary: summary + ' ' + result.message };
    if (run.status === 'interrupted' && pending && started && run.interruptionReason !== 'build-preparation-interrupted') {
      return { nodes, summary: summary + '「' + pending.title + '」尚无完成回执。' };
    }
    return { nodes, summary };
  }
  if (!pending) return { nodes, summary: '步骤回执已齐，等待 Runner 上报最终结果。' };
  if (run.installPrompt) return { nodes, summary: run.installPrompt.instruction };
  if (!started && !nodes.some(node => node.events.length || node.requests.length)) {
    const preparation = run.events.filter(event => event.kind === 'preparation' || event.kind === 'warning').at(-1);
    return { nodes, summary: preparation?.message || 'Runner 已领取，正在准备设备。' };
  }
  const request = pending.requests.at(-1);
  const latest = pending.events.at(-1);
  const monitor = run.stepMonitoring?.stepId === pending.id ? run.stepMonitoring : undefined;
  let summary = (monitor && monitor.sequence === latest?.sequence ? monitor.message : latest?.message) || '正在执行「' + pending.title + '」。';
  pending.state = 'current';
  pending.label = '执行中';
  if (monitor?.windowRecovery === 'waiting' && (!request || request.state === 'waiting' && !request.reply)) {
    pending.state = 'waiting';
    pending.label = '等待 App 窗口';
    summary = monitor.message;
  } else if (request?.state === 'waiting' && !request.reply) {
    // A phone read can be recovering while the human request remains open.
    const read = pending.events.filter(event => event.handoffRead?.requestId === request.requestId).at(-1);
    if (read?.handoffRead?.phase === 'recovering') {
      pending.label = '恢复读取';
      summary = read.message;
    } else {
      pending.state = 'waiting';
      pending.label = request.monitoring ? '等待完成标志' : '等待人工';
      summary = request.prompt;
    }
  } else if (request?.reply?.decision === 'stopped') {
    pending.label = '人工已终止';
    summary = '测试员已终止本条用例，等待 Runner 上报结果。';
  } else if (request?.reply?.decision === 'blocked') {
    pending.label = '人工无法处理';
    summary = '测试员反馈无法完成本步，等待 Runner 上报结果。';
  } else if (request?.state === 'expired' || request?.state === 'blocked') {
    pending.label = '等待处理结果';
    summary = request.state === 'expired' ? '本次人工请求已到期，等待 Runner 上报结果。' : '本次人工请求受阻，等待 Runner 上报结果。';
  } else if (request && (request.reply || request.state === 'completed')) {
    pending.label = '等待回执';
    summary = request.state === 'completed' ? '人工接手已结束，等待 Runner 上报本步结果。' : '已收到回复，等待 Runner 核验本步。';
  } else if (monitor?.windowRecovery === 'verified') {
    pending.label = 'App 窗口已恢复';
    summary = monitor.message;
  }
  return { nodes, currentId: pending.id, summary };
}
