import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { isCaseAuthoring, planChat, planChatMaterials } from '../src/cloud/chat-planner.js';

const android = { platform: 'android' as const, appId: 'com.hangzhouchuda.huahuoai', files: [] };

test('branch preflight resolves the selected platform and keeps unverified setup requirements', async () => {
  const build = (condition: string) => ['## HH-APP-001 · 选择页面',
    '前置条件：' + condition, '如果可见「第一页面」：', '1. 检查「第一项目」可见。',
    '如果可见「第二页面」：', '1. 检查「第二项目」可见。', '汇合后：', '1. 检查「共同结果」可见。'].join('\n');
  const plan = async (platform: 'ios' | 'android', condition: string) =>
    (await planChatMaterials({ ...android, platform, text: build(condition) }, false, 'focused')).cases?.[0];
  const requirement = '所选测试版本的平台为 iOS';
  const ready = await plan('ios', requirement);
  assert.equal(ready?.steps[0]?.action, 'branch');
  assert.ok(ready.sourceText?.includes(requirement));
  assert.match((await plan('android', requirement))?.beforeRunIssue ?? '', /iOS/);
  assert.match((await plan('ios', requirement + '，短信服务可用'))?.beforeRunIssue ?? '', /短信服务可用/);
});

test('a delegated route is scoped to this request and still needs its actual result and authored actions', async (t) => {
  const original = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (original === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = original;
  });
  const step = (action: string, value: string) => ({ action, target: { using: 'text', value }, after: null, expectedText: null });
  const history = step('assertVisible', '历史记录'), recordings = step('assertVisible', '录音列表');
  const goal = '帮我找到历史记录，确认能看到录音列表，怎么进去由你看页面决定';
  let steps = [history, recordings];
  let excerpt = '';
  let discoverNavigation: boolean | undefined = true;
  t.mock.method(Agent.prototype, 'generate', async function (this: Agent) {
    const notes = { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions: [], data: [], steps: [] };
    const entry = { title: '检查录音列表', sourceText: excerpt, steps, issue: null,
      ...(discoverNavigation === undefined ? {} : { discoverNavigation }) };
    return { object: { kind: 'run', reply: '已整理', title: entry.title,
      cases: [this.id === 'huahuo-chat-materials' ? { ...entry, sourceId: null, notes } : entry] } };
  });
  const device = { ...android, platform: 'ios' as const };
  for (const plan of [
    (text: string) => planChat({ ...device, text }),
    (text: string) => planChatMaterials({ ...device, text }, false, 'focused'),
  ]) {
    discoverNavigation = true;
    steps = [history, recordings];
    excerpt = '帮我找到历史记录';
    const ready = (await plan(goal)).cases?.[0];
    assert.equal(ready?.recovery.discoverNavigation, true);
    assert.deepEqual(ready?.steps.map(s => s.action), ['assertVisible', 'assertVisible']);
    assert.match(ready.steps[1].target.value, /录音列表/u);
    assert.equal((await plan('帮我进入历史记录，确认能看到录音列表')).cases?.[0].recovery.discoverNavigation, true);
    steps = [history];
    assert.ok(!(await plan(goal)).cases?.some(c => c.steps.length));
    const ordered = '帮我进入历史记录，中途必须实际点击「试听」，然后确认能看到录音列表，路线由你决定';
    steps = [history, recordings];
    assert.ok(!(await plan(ordered)).cases?.some(c => c.steps.length));
    steps = [history, step('tap', '试听'), recordings];
    assert.deepEqual((await plan(ordered)).cases?.[0].steps.map(s => s.action), ['assertVisible', 'tap', 'assertVisible']);
    for (discoverNavigation of [undefined, false]) {
      excerpt = '帮我进入历史记录';
      steps = [history, recordings];
      assert.ok(!(await plan(ordered)).cases?.some(c => c.steps.length), 'a truncated quote must not discard the required tap');
      steps = [history, step('tap', '试听')];
      assert.ok(!(await plan(ordered)).cases?.some(c => c.steps.length), 'a truncated quote must not discard the result');
      steps = [history, step('tap', '试听'), recordings];
      const complete = (await plan(ordered)).cases?.[0];
      assert.deepEqual(complete?.steps.map(s => s.action), ['assertVisible', 'tap', 'assertVisible']);
      assert.equal(Boolean(complete?.recovery.discoverNavigation), discoverNavigation !== false);
    }
    discoverNavigation = undefined;
    for (const prefix of ['', '帮我进入历史记录，']) {
      const nonempty = prefix + '确认录音列表里至少有一条录音';
      excerpt = '录音列表';
      for (const target of ['录音列表', '录音']) {
        steps = [step('assertVisible', target)];
        const insufficient = await plan(nonempty);
        assert.ok(!insufficient.cases?.some(c => c.steps.length), 'a tab, heading or generic label cannot prove a list contains a row');
        assert.match(insufficient.reply, /列表项|记录行/u);
      }
      steps = [recordings, step('assertVisible', '周一晨会')];
      const proven = (await plan(nonempty + '，样例行标题为「周一晨会」')).cases?.[0];
      assert.equal(proven?.steps.length, 2);
    }
    const stages = '帮我进入历史记录，检查录音列表；再前往帮助中心，检查常见问题';
    const help = step('assertVisible', '帮助中心'), questions = step('assertVisible', '常见问题');
    steps = [step('assertVisible', '创作')];
    const buttonOnly = await plan('进入创作，入口由你决定');
    assert.ok(!buttonOnly.cases?.some(c => c.steps.length));
    assert.match(buttonOnly.reply, /独有|区分/u);
    steps = [recordings, help, questions];
    const midCase = await plan('先检查录音列表；再前往帮助中心，检查常见问题');
    assert.deepEqual(midCase.cases?.[0].recovery.navigationStepIds, ['step-2']);
    steps = [history, recordings, help, questions];
    const staged = (await plan(stages)).cases?.[0];
    assert.deepEqual(staged?.recovery.navigationStepIds, ['step-1', 'step-3']);
    steps = [history, recordings, help];
    assert.ok(!(await plan(stages)).cases?.some(c => c.steps.length), 'the content at the second stop is required');
    steps = [history, recordings, help, help, questions];
    assert.deepEqual((await plan(stages)).cases?.[0].recovery.navigationStepIds, ['step-1'], 'ambiguous matches do not authorize another search');
    steps = [history, recordings, questions];
    assert.ok(!(await plan(stages)).cases?.some(c => c.steps.length), 'the second named destination must be preserved');
    discoverNavigation = true;
    steps = [recordings];
    assert.ok(!(await plan('帮我找到历史记录，必须实际提交本次测试内容，确认能看到录音列表')).cases?.some(c => c.steps.length));
    const locked = await plan('只检查当前页面是否显示录音列表，不要自行导航');
    assert.ok(!locked.cases?.some(c => c.recovery.discoverNavigation));
    const vague = await plan('帮我看看这个行不行，怎么进去由你看页面决定');
    assert.ok(!vague.cases?.some(c => c.steps.length));
    assert.match(vague.reply, /页面|结果/u);
  }
  const attachment = { name: '其他用例.txt', status: 'read' as const, text: goal };
  const indirect = await planChatMaterials({ ...device, text: '按附件检查录音列表', files: [attachment] }, true, 'focused');
  assert.ok(!indirect.cases?.some(c => c.recovery.discoverNavigation));
  const prior = await planChatMaterials({ ...device, text: '确认录音列表是否可见',
    history: [{ text: goal, reply: '可以按现场选择入口' }] }, true, 'focused');
  assert.ok(!prior.cases?.some(c => c.recovery.discoverNavigation));
});

test('business actions require their occurrence, and account prerequisites verify current identity', async t => {
  const prior = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => { if (prior === undefined) delete process.env.HARNESS_PLANNER_MODEL; else process.env.HARNESS_PLANNER_MODEL = prior; });
  const read = (value: string, using = 'text', expectedText: string | null = null) => ({
    action: expectedText ? 'assertText' : 'assertVisible', target: { using, value }, expectedText, after: null });
  const human = (prompt: string, proof: string, verifyAction: boolean) =>
    ({ ...read(proof), action: 'handoff', prompt, completionDescription: '显示「' + proof + '」', verifyAction });
  const detail = read('文章详情'), editor = read('写文章页'), result = read('文章标题');
  let steps: Array<ReturnType<typeof read> | ReturnType<typeof human>> = [], excerpt = '文章标题';
  let preconditions: string[] = [];
  t.mock.method(Agent.prototype, 'generate', async function (this: Agent) {
    const entry = { title: '核对文章', sourceText: excerpt, steps, issue: null };
    const notes = { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions, data: [], steps: [] };
    return { object: { kind: 'run', reply: '已整理', title: entry.title,
      cases: [this.id.endsWith('materials') ? { ...entry, sourceId: null, notes } : entry] } };
  });
  const device = { ...android, platform: 'ios' as const };
  for (const plan of [(text: string) => planChat({ ...device, text }),
    (text: string) => planChatMaterials({ ...device, text }, false, 'focused')]) {
    preconditions = [];
    for (const op of ['创建文章', '新建文章', '保存文章', '切换到账号B']) {
      const text = '进入文章详情；再前往写文章页，由本人在手机上实际' + op + '，确认能看到文章标题';
      steps = [detail, editor, result];
      assert.ok(!(await plan(text)).cases?.some(c => c.steps.length), 'a final title cannot prove ' + op);
      if (op !== '切换到账号B') {
        steps = [detail, editor, human('实际' + op, '文章标题', true), result];
        assert.ok((await plan(text)).cases?.[0].steps.some(s => s.action === 'handoff' && s.verifyAction));
      }
    }
    for (const condition of ['要求已登录账号B', '前置条件：已登录账号B']) {
      const base = condition + '\n检查文章标题';
      for (const generic of ['', '，当前身份标志为「首页」', '，当前身份标志为「登录成功」', '，当前身份标志为「当前账号：A」']) {
        steps = [read(generic ? generic.split('「')[1].slice(0, -1) : '文章标题'), result];
        const blocked = await plan(condition + generic + '\n检查文章标题');
        assert.ok(!blocked.cases?.some(c => c.steps.length));
        assert.match(blocked.reply, /文字.*账号 B/u);
      }
      preconditions = ['已登录账号B'];
      const identified = condition + '，当前身份标志为「当前账号：B」\n检查文章标题';
      steps = [read('当前账号：B'), result];
      assert.deepEqual((await plan(identified)).cases?.[0].steps.map(s => s.action), ['assertVisible', 'assertVisible']);
      steps = [human('请在手机上核对当前身份', '当前账号：B', false), result];
      const handoff = (await plan(identified)).cases?.[0].steps[0];
      assert.ok(handoff?.action === 'handoff' && !handoff.verifyAction);
      steps = [result, read('当前账号：B')];
      assert.ok(!(await plan(identified)).cases?.some(c => c.steps.length), 'a start condition must precede the business check');
      assert.ok(!(await plan(base)).cases?.some(c => c.steps.length));
    }
    preconditions = [];
    excerpt = '文章标题';
    const change = '由本人在手机上实际切换到账号B，当前身份标志为「当前账号：B」，确认能看到文章标题';
    steps = [human('实际切换到账号B', '文章标题', true), result];
    assert.ok(!(await plan(change)).cases?.some(c => c.steps.length));
    steps = [human('实际切换到账号B', '当前账号：B', true), result];
    assert.ok((await plan(change)).cases?.[0].steps.some(s => s.action === 'handoff' && s.verifyAction));
    steps = [result];
    assert.match((await plan('实际换账号，检查文章标题')).reply, /哪个测试账号/u);
    steps = [read('我的资产'), result];
    assert.deepEqual((await plan('要求已登录状态，登录后独有标志为「我的资产」，检查文章标题')).cases?.[0].steps.map(s => s.action),
      ['assertVisible', 'assertVisible']);
    for (const [evidence, target] of [
      ['当前账号字段 id=currentAccount 显示 B', read('currentAccount', 'id', 'B')],
      ['账号B的专属标志是「B的个人空间」', read('B的个人空间')],
    ] as const) {
      const text = '要求已登录账号B，' + evidence + '，检查文章标题';
      steps = [target, result];
      assert.equal((await plan(text)).cases?.[0].steps.length, 2);
      steps = [read(target.target.value, target.target.using, 'A'), result];
      assert.ok(!(await plan(text)).cases?.some(c => c.steps.length));
    }
    steps = [read('菜单有B'), result];
    assert.ok(!(await plan('要求已登录账号B，账号B的专属标志是「菜单有B」，检查文章标题')).cases?.some(c => c.steps.length));
    const create = '实际创建文章，点击「新建文章」，检查「文章已创建」可见';
    steps = [{ ...read('新建文章'), action: 'tap' }, read('文章已创建')];
    assert.deepEqual((await plan(create)).cases?.[0].steps.map(s => s.action), ['tap', 'assertVisible']);
    steps = [read('文章已创建')];
    assert.ok(!(await plan(create)).cases?.some(c => c.steps.length));
    steps = [{ ...read('新建账号'), action: 'tap' }, read('文章已创建')];
    assert.ok(!(await plan(create.replace('新建文章', '新建账号'))).cases?.some(c => c.steps.length));
    steps = [result];
    const formal = await plan('前置条件：已安装指定字体\n检查文章标题');
    assert.ok(!formal.cases?.some(c => c.steps.length));
    assert.match(formal.reply, /指定字体/);
  }
});

test('a deterministic material confirms a declared account with the supplied current-account field', async t => {
  t.mock.method(Agent.prototype, 'generate', () => { throw Error('This case has all executable assertions'); });
  const text = ['前置条件：已登录账号B，当前账号字段 id=currentAccount 显示 B', '断言文本 id: currentAccount => B', '检查「文章标题」可见'].join('\n');
  const plan = await planChatMaterials({ ...android, text }, false, 'focused');
  assert.deepEqual(plan.cases?.[0].steps.map(s => s.action), ['assertText', 'assertVisible']);
});

test('a scoped draft revision keeps its earlier UI labels without borrowing actions or other cases', async (t) => {
  const original = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (original === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = original;
  });
  const text = '同意改为本人在手机上完成验证码登录，保留登录前后检查';
  const source = '检查「验证码登录」，原步骤点击「原按钮」。通过条件：本次登录后出现「我的资产」。测试占位密码为「example-value」。';
  const request = { ...android, platform: 'ios' as const, text, revisionEvidence: source, history: [
    { text: '其他用例检查「其他页面」', reply: '助手曾猜测「未证实的页面」' },
    { text: source, reply: '原测试方案' },
  ] };
  const step = (action: string, value: string, using = 'text') =>
    ({ action, target: { using, value }, after: null, expectedText: null });
  const first = step('assertVisible', '验证码登录');
  const handoff = { ...step('handoff', '我的资产'), prompt: '请在手机上完成验证码登录',
    completionDescription: '可见「我的资产」', verifyAction: true };
  const notes = { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions: [], data: [], steps: [] };
  const entry = { title: '在手机上登录', sourceText: text, sourceId: null, issue: null, notes,
    steps: [first, handoff, step('assertVisible', '我的资产')] };
  let cases = [entry];
  t.mock.method(Agent.prototype, 'generate', async () =>
    ({ object: { kind: 'run', reply: '已整理', title: entry.title, cases } }));
  const plan = (input = request) => planChatMaterials(input, true, 'focused');
  assert.equal(isCaseAuthoring(text, true), true);
  assert.equal(isCaseAuthoring(text, false), false);
  assert.deepEqual((await plan()).cases?.[0].steps.map(s => s.action), ['assertVisible', 'handoff', 'assertVisible']);
  assert.equal((await plan({ ...request, revisionEvidence: '' })).cases?.[0].steps.length, 0);
  for (const [value, using] of [['其他页面', 'text'], ['未证实的页面', 'text'], ['我的资产', 'id'], ['example-value', 'text']]) {
    cases = [{ ...entry, steps: [step('assertVisible', value, using), handoff] }];
    assert.equal((await plan()).cases?.[0].steps.length, 0);
  }
  cases = [{ ...entry, sourceText: '', steps: [step('assertVisible', '其他页面'), handoff] }];
  assert.equal((await plan()).cases?.[0].steps.length, 0);
  cases = [{ ...entry, steps: [step('tap', '原按钮'), handoff, first] }];
  assert.equal((await plan()).cases?.[0].steps.length, 0);
  const unapprovedHandoff = { ...handoff, prompt: '请删除账号' };
  cases = [{ ...entry, steps: [first, unapprovedHandoff] }];
  assert.equal((await plan()).cases?.[0].steps.length, 0);
  cases = [entry, { ...entry, title: '另一条' }];
  assert.ok((await plan()).cases?.every(c => c.steps.length === 0));
});

test('phone and SMS sign-in requests explain the human step without sending data to a model', async (context) => {
  const originalModel = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  context.after(() => {
    if (originalModel === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = originalModel;
  });
  const generate = context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const syntheticPhone = '2025550100';
  const short = `手机号${syntheticPhone}登陆`;
  const explicit = `检查登录页，输入手机号${syntheticPhone}，点击发送验证码，登陆进去`;
  for (const input of [
    { ...android, text: short },
    { ...android, text: explicit, files: [{ name: '登录页.png', status: 'read' as const, image: { mimeType: 'image/png', data: 'YQ==' } }] },
    { ...android, text: '登录页面', history: [{ text: short, reply: '请补充准确的页面和按钮。' }] },
  ]) {
    const plan = await planChat(input);
    assert.equal(plan.kind, 'answer');
    assert.equal(plan.cases, undefined);
    assert.match(plan.reply, /Runner.*文字输入.*验证码.*目标手机/);
    assert.doesNotMatch(JSON.stringify(plan), new RegExp(syntheticPhone));
  }
  assert.equal(generate.mock.callCount(), 0);
});

test('a natural Android login-page check only asserts the proven release title and two editable controls', async (context) => {
  const generate = context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  for (const text of ['检查花火登录页', '看一下花火登录页面']) {
    const plan = await planChat({ ...android, text, history: [{ text: '用手机号登录', reply: '之前的回复' }] });
    assert.equal(plan.kind, 'run');
    assert.deepEqual(plan.cases?.[0].steps.map(({ action, target }) => [action, target]), [
      ['assertVisible', { using: '-android uiautomator', value: 'new UiSelector().text("验证码登录");new UiSelector().description("验证码登录")' }],
      ['assertVisible', { using: '-android uiautomator', value: 'new UiSelector().className("android.widget.EditText").enabled(true).focusable(true).instance(0)' }],
      ['assertVisible', { using: '-android uiautomator', value: 'new UiSelector().className("android.widget.EditText").enabled(true).focusable(true).instance(1)' }],
    ]);
  }
  assert.equal(generate.mock.callCount(), 0);
  assert.notEqual((await planChat({ ...android, platform: 'ios', text: '检查花火登录页' })).kind, 'run');
});

test('chat blocks known send-code and login-submit targets while it may assert the button is visible', async () => {
  for (const text of [
    '点击「获取验证码」，检查「验证码」可见',
    '点击「重发验证码」，检查「验证码」可见',
    '点击「登录」，检查「首页」可见',
    '点击 id: com.hangzhouchuda.huahuoai:id/get_sms_code，检查「验证码」可见',
    '点击 accessibility id: login-button，检查「首页」可见',
  ]) {
    assert.notEqual((await planChat({ ...android, text })).kind, 'run', text);
  }
  const readOnly = await planChat({ ...android, text: '检查「获取验证码」按钮是否可见' });
  assert.deepEqual(readOnly.cases?.[0].steps.map(({ action }) => action), ['assertVisible']);
});

test('an exact conversation assertion becomes a bounded native text locator without calling a model', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const result = await planChat({ ...android, text: '打开花火，检查登录页是否显示「手机号」' });
  assert.equal(result.kind, 'run');
  assert.deepEqual(result.cases?.[0].steps, [{
    id: 'step-1', action: 'assertVisible', timeoutMs: 5_000,
    target: { using: '-android uiautomator', value: 'new UiSelector().text("手机号");new UiSelector().description("手机号")' },
  }]);

  const iosResult = await planChat({ ...android, platform: 'ios', text: '确认「A\'s "page"」可见' });
  assert.equal(iosResult.kind, 'run');
  assert.match(iosResult.cases?.[0].steps[0].target.value ?? '', /@label=concat\('A',"'",'s "page"'\)/);
});

test('a handoff journey stays together; a verified reusable destination can satisfy its preparation', async t => {
  t.mock.method(Agent.prototype, 'generate', () => { throw Error('An exact journey needs no inference'); });
  const text = ['1. 检查「设备列表」可见。','2. 等待人工「连接指定测试硬件」直到看到「设备详情」。','3. 检查「硬件型号」可见。'].join('\n');
  const full = await planChat({...android,text});
  assert.deepEqual(full.cases?.map(c => c.steps.map(s => s.action)), [['assertVisible','handoff','assertVisible']]);
  for (const platform of ['ios','android'] as const) {
    const source = '## HW-001 · 核对已连接硬件的型号\n起点处理：若已在「设备详情」，跳过准备步骤。\n' + text;
    const plan = await planChatMaterials({...android,platform,text:'',files:[{name:'case.md',status:'read',text:source}]},
      false,'focused',[{id:'HW-001',title:'核对已连接硬件的型号',text:source,sourceName:'case.md:1'}]);
    assert.deepEqual(plan.cases?.map(c => c.steps.map(s => s.action)), [['handoff','assertVisible']]);
    const handoff = plan.cases![0].steps[0];
    assert.ok(handoff.action === 'handoff' && !handoff.verifyAction && handoff.prompt.includes('设备列表'));
  }
});

test('numbered independent checks stay in separate cases', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const result = await planChat({ ...android, text: '1. 检查「不存在」可见\n2. 检查「手机号」可见' });
  assert.equal(result.kind, 'run');
  assert.deepEqual(result.cases?.map((entry) => [entry.caseId, entry.steps.length]), [['case-1', 1], ['case-2', 1]]);
});

test('each approved case keeps its own sourced business rules and pass condition, even with no model', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const cases = [
    { id: 'standard', title: '普通用户的语音入口', sourceName: '权益清单.md:3',
      text: '测试目标：核对普通用户的语音入口\n通过条件：出现开通提示\n业务规则：普通用户使用语音时显示开通提示。\n检查「请开通会员」可见' },
    { id: 'member', title: '会员语音', sourceName: '权益清单.md:10',
      text: '测试目标：核对有效会员的语音\n通过条件：语音消息可见\n业务规则：有效会员可以发送语音。\n检查「语音消息」可见' },
  ];
  const result = await planChatMaterials({ ...android, text: '按原顺序整理' }, true, 'focused', cases);
  assert.equal(result.kind, 'run');
  assert.deepEqual(result.cases?.map((c) => c.businessContext), [
    { goal: '核对普通用户的语音入口', passCondition: '出现开通提示', rules: [
      { source: '权益清单.md:3', text: '普通用户使用语音时显示开通提示。' }] },
    { goal: '核对有效会员的语音', passCondition: '语音消息可见', rules: [
      { source: '权益清单.md:10', text: '有效会员可以发送语音。' }] },
  ]);
});

test('a model rule must match a complete statement in the named source, preserving negation', async (t) => {
  const model = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => { if (model === undefined) delete process.env.HARNESS_PLANNER_MODEL; else process.env.HARNESS_PLANNER_MODEL = model; });
  const original = '核对蓝牙绑定后显示的硬件编号';
  t.mock.method(Agent.prototype, 'generate', async () => ({ object: { kind: 'run', title: original, reply: '草稿', cases: [
    { title: original, sourceText: original, issue: null,
      steps: [{ action: 'assertVisible', target: { using: 'text', value: '硬件编号' }, expectedText: null, after: null }],
      businessContext: { goal: original, passCondition: '从未提供的通过条件', rules: [
        { source: '说明.md', text: '本型号不允许长按配对键。' },
        { source: '说明.md', text: '允许长按配对键。' },
        { source: '另一份说明.md', text: '按下配对键两次。' },
      ] } },
  ] } }));
  const plan = await planChat({ ...android, text: '执行附件用例', files: [
    { name: '用例.md', status: 'read', text: original },
    { name: '说明.md', status: 'read', text: '本型号不允许长按配对键。' },
  ] });
  assert.deepEqual(plan.cases?.[0].businessContext, {
    goal: original, passCondition: '「硬件编号」可见', rules: [{ source: '说明.md', text: '本型号不允许长按配对键。' }],
  });
});

test('a mixed numbered request retains read-only tests and leaves phone sign-in for the tester', async (context) => {
  const generate = context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const syntheticPhone = '2025550100';
  const text = [
    '1. 检查「帮助中心」可见',
    '2. 手机号' + syntheticPhone + '登录',
    '3. 看一下花火登录页',
  ].join('\n');
  const plan = await planChat({ ...android, text });
  assert.equal(plan.kind, 'run');
  assert.deepEqual(plan.cases?.map(({ caseId, steps }) => [caseId, steps.length]), [['case-1', 1], ['case-2', 0], ['case-3', 3]]);
  assert.match(plan.cases?.[1].beforeRunIssue ?? '', /在目标手机上完成登录/);
  assert.doesNotMatch(JSON.stringify(plan), new RegExp(syntheticPhone));
  assert.equal(generate.mock.callCount(), 0);
});

test('explicit navigation requires a unique label, a postcondition, and no replay', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const result = await planChat({ ...android, text: '点击「帮助中心」，确认「常见问题」可见' });
  assert.equal(result.kind, 'run');
  const [tap, assertion] = result.cases?.[0].steps ?? [];
  assert.equal(tap?.action, 'tap');
  if (tap?.action !== 'tap') throw new Error('Missing tap');
  assert.equal(tap.repeatSafe, false);
  assert.equal(tap.purpose, undefined);
  const navigation = await planChat({ ...android, text: '仅打开页面「《隐私政策》」，检查「无限花火隐私政策」可见' });
  assert.equal(navigation.kind, 'run');
  const navigationStep = navigation.cases?.[0].steps[0];
  if (navigationStep?.action !== 'tap') throw new Error('Missing navigation');
  assert.equal(navigationStep.purpose, 'navigation');
  assert.equal(navigationStep.repeatSafe, false);
  assert.match(tap.target.value, /count\(.+\)=1/);
  assert.deepEqual(tap.after, assertion?.target);
  assert.deepEqual(result.cases?.[0].recovery.navigationLabels, ['帮助中心']);
  const readOnly = await planChat({ ...android, text: '检查「录音列表」可见' });
  assert.equal(readOnly.cases?.[0].recovery.navigationLabels?.length ?? 0, 0);

  const unsafe = await planChat({ ...android, text: '点击「发送」，确认「发送成功」可见' });
  assert.equal(unsafe.kind, 'needs-input');
  assert.equal(unsafe.cases, undefined);
});

test('the model receives image data and unsupported attachment cases are retained without executable steps', async (context) => {
  const originalModel = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  context.after(() => {
    if (originalModel === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = originalModel;
  });
  context.mock.method(Agent.prototype, 'generate', async (messages: unknown) => {
    assert.match(JSON.stringify(messages), /data:image\/png;base64,YQ==/);
    return { object: { kind: 'run', title: '附件用例', reply: '已整理', cases: [
      { title: '已知目标', sourceText: '检查「手机号」', steps: [{
        action: 'assertVisible', target: { using: 'text', value: '手机号' }, expectedText: null, after: null,
      }], issue: null },
      { title: '不明确的目标', sourceText: '检查附近标签', steps: [{
        action: 'assertVisible', target: { using: 'id', value: 'invented-selector' }, expectedText: null, after: null,
      }], issue: null },
      { title: '申请短信', sourceText: '点击「获取验证码」，检查「验证码」可见', steps: [{
        action: 'tap', target: { using: 'text', value: '获取验证码' }, expectedText: null, after: { using: 'text', value: '验证码' },
      }, {
        action: 'assertVisible', target: { using: 'text', value: '验证码' }, expectedText: null, after: null,
      }], issue: null },
    ] } };
  });
  const result = await planChat({ ...android, text: '执行附件用例', files: [
    { name: '用例.txt', status: 'read', text: '检查「手机号」\n检查附近标签\n点击「获取验证码」，检查「验证码」可见' },
    { name: '登录页.png', status: 'read', image: { mimeType: 'image/png', data: 'YQ==' } },
  ] });
  assert.equal(result.kind, 'run');
  assert.equal(result.cases?.[0].steps.length, 1);
  assert.equal(result.cases?.[1].steps.length, 0);
  assert.match(result.cases?.[1].beforeRunIssue ?? '', /定位符/);
  assert.equal(result.cases?.[2].steps.length, 0);
  assert.match(result.cases?.[2].beforeRunIssue ?? '', /请在目标手机上完成登录/);
});


test('a phone-side handoff with an explicit completion target becomes read-only Runner proof', async (context) => {
  const model = context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const request = { ...android, text: '等待人工「在测试手机完成验证码登录」直到看到「测试账号首页」' };
  const plan = await planChatMaterials(request, false, 'focused');
  assert.equal(plan.kind, 'run');
  assert.equal(model.mock.callCount(), 0);
  const step = plan.cases?.[0]?.steps[0];
  assert.equal(step?.action, 'handoff');
  if (step?.action !== 'handoff') throw new Error('Handoff was not compiled');
  assert.equal(step.completionDescription, '页面显示「测试账号首页」');
  assert.equal(step.prompt, '在测试手机完成验证码登录');
  assert.equal(step.waitMs, 1_800_000);
  assert.match(step.target.value, /测试账号首页/);
  assert.match(step.target.value, /count/);

  const dependentTap = await planChatMaterials({ ...android,
    text: '点击「打开协助」，等待人工「处理测试设备」直到看到「数据完成」',
  }, false, 'focused');
  assert.equal(dependentTap.kind, 'needs-input');
  assert.match(dependentTap.cases?.[0].beforeRunIssue ?? '', /点击还缺少可核对的结果/);
});

test('explicit on-device SMS login preserves its completion proof and every later read-only check', async (t) => {
  const previous = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = previous;
  });
  const model = t.mock.method(Agent.prototype, 'generate', () => { throw new Error('exact case should not call a model'); });
  const text = '请在手机完成验证码登录，直到出现『首页』，之后继续检查「语音记录」可见，再断言文本 id: audio-count => 3';
  for (const platform of ['android', 'ios'] as const) {
    const input = { ...android, platform, text };
    for (const plan of [await planChat(input), await planChatMaterials(input, false, 'focused'),
      await planChatMaterials({ ...input, text: '整理附件' }, true, 'focused',
        [{ id: 'row-1', title: '登录后检查', text, sourceName: '用例.xlsx · 第2行' }])]) {
      assert.equal(plan.kind, 'run');
      const steps = plan.cases?.[0].steps ?? [];
      assert.deepEqual(steps.map((step) => step.action), ['handoff', 'assertVisible', 'assertText']);
      assert.match(steps[0].target.value, /首页/);
      assert.match(steps[0].target.value, /count/);
      assert.match(steps[1].target.value, /语音记录/);
      assert.deepEqual(steps[2].target, { using: 'id', value: 'audio-count' });
      assert.equal(steps[2].action === 'assertText' && steps[2].expectedText, '3');
    }
  }
  assert.equal(model.mock.callCount(), 0);
});

test('on-device login can finish at its stated success marker; account setup still needs evidence', async (t) => {
  const model = t.mock.method(Agent.prototype, 'generate', () => { throw new Error('expected an exact case'); });
  for (const platform of ['android', 'ios'] as const) {
    const login = '请在手机上完成验证码登录，直到出现「我的工作台」。';
    for (const condition of ['已安装花火', '已安装花火，账号必须有会员权益']) {
      const source = '## HH-APP-001 · 登录检查\n前置条件：' + condition + '。\n1. ' + login;
      const plan = await planChatMaterials({ ...android, platform, text: '', files: [] }, true, 'focused',
        [{ id: 'HH-APP-001', title: '登录检查', text: source, sourceName: '登录.md:1' }]);
      const item = plan.cases?.[0];
      assert.ok(item);
      if (condition === '已安装花火') {
        assert.deepEqual(item.steps.map(s => s.action), ['handoff']);
        assert.match(item.steps[0].target.value, /我的工作台/);
        assert.equal(item.title, '登录检查');
      } else {
        assert.equal(item.steps.length, 0);
        assert.match(item.beforeRunIssue ?? '', /会员权益/);
      }
    }
  }
  assert.equal(model.mock.callCount(), 0);
});

test('the planner recognizes when SMS login needs the tester without asking them to label steps', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const request = { ...android, platform, text: '通过手机号验证码登录进入 App，登录成功后能看到「工作台」，检查「语音记录」可见' };
    for (const plan of [await planChat(request), await planChatMaterials(request, false, 'focused')]) {
      assert.equal(plan.kind, 'run');
      const steps = plan.cases?.[0].steps ?? [];
      assert.deepEqual(steps.map(step => step.action), ['handoff', 'assertVisible']);
      assert.match(steps[0].target.value, /工作台/);
      assert.match(steps[1].target.value, /语音记录/);
    }
    const readOnly = await planChatMaterials({ ...request, text: '检查「验证码登录」可见' }, false, 'focused');
    assert.deepEqual(readOnly.cases?.[0].steps.map(step => step.action), ['assertVisible']);
  }
});

test('an incomplete or unsafe phone login chain never compiles a partial post-login case', async (t) => {
  t.mock.method(Agent.prototype, 'generate', () => { throw new Error('should keep incomplete login on device'); });
  for (const text of [
    '请在手机上完成验证码登录，之后检查「语音记录」可见',
    '请在手机上完成验证码登录，直到出现「验证码」，然后检查「语音记录」可见',
    '请在手机上完成验证码登录，直到出现「首页」，检查「语音记录」可见，然后点击「发送验证码」',
    '请在手机上完成验证码登录，直到出现「首页」，检查「语音记录」可见，接着创建一段录音',
    '请在手机上完成验证码登录，直到出现「首页」，断言文本 id: count => 3 然后点击「发送验证码」',
  ]) {
    const input = { ...android, text };
    for (const plan of [await planChat(input), await planChatMaterials(input, false, 'focused')]) {
      assert.equal(plan.cases?.some((c) => c.steps.length > 0) ?? false, false, text);
    }
  }
});

test('the chat planner copies a user-specified fallback result and declines invented confirmation wording', async t => {
  const previous = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => { if (previous === undefined) delete process.env.HARNESS_PLANNER_MODEL; else process.env.HARNESS_PLANNER_MODEL = previous; });
  const check = '看到帮助页面显示使用说明';
  const action = '点击「帮助」后应显示「使用说明」';
  const text = '请执行测试，' + action + '，如果读不到就转人工确认：' + check + '，最后检查「使用说明」可见';
  let wording: string | undefined = check;
  let sourceText = text;
  let addFilter = false;
  t.mock.method(Agent.prototype, 'generate', async function (this: Agent) {
    const entry = {
      title: '帮助测试', sourceText, issue: null,
      steps: [
        ...(addFilter ? [{ action: 'tap', target: { using: 'text', value: '筛选' }, after: { using: 'text', value: '收藏' }, expectedText: null }] : []),
        { action: 'tap', target: { using: 'text', value: '帮助' }, after: { using: 'text', value: '使用说明' }, expectedText: null, manualVerification: wording },
        { action: 'assertVisible', target: { using: 'text', value: '使用说明' }, after: null, expectedText: null },
      ],
    };
    const notes = { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions: [], data: [], steps: [] };
    const cases = [this.id === 'huahuo-chat-materials' ? { ...entry, sourceId: null, notes } : entry];
    return { object: { kind: 'run', title: entry.title, reply: '检查帮助页', cases } };
  });
  const input = { ...android, text: '按附件执行测试', files: [{ name: '用例.md', status: 'read' as const, text }] };
  for (const platform of ['android', 'ios'] as const) {
    const request = { ...input, platform };
    for (const plan of [() => planChat(request), () => planChatMaterials(request, false, 'focused')]) {
      wording = check;
      sourceText = text;
      const approved = (await plan()).cases?.[0].steps[0];
      assert.equal(approved?.action === 'tap' && approved.manualVerification, check);
      for (wording of ['直接确认通过', undefined]) {
        sourceText = action;
        const blocked = await plan();
        assert.equal(blocked.kind, 'needs-input');
        assert.match(blocked.reply, /人工核对/);
        assert.ok(!blocked.cases?.some(entry => entry.steps.length));
      }
    }
  }
  // The same condition mistakenly placed on a different tap must not authorize it.
  addFilter = true;
  wording = '看到收藏';
  sourceText = '点击「筛选」后显示「收藏」，读不到就转人工确认：看到收藏，然后点击「帮助」后检查「使用说明」可见';
  assert.equal((await planChat({ ...android, text: sourceText })).kind, 'needs-input');
  addFilter = false;
  wording = check;
  sourceText = action + '，看不清就让我确认，' + check;
  const natural = (await planChat({ ...android, text: sourceText })).cases?.[0].steps[0];
  assert.equal(natural?.action === 'tap' && natural.manualVerification, check);
  for (const extra of ['读不到也不要转人工确认', '不需要转人工确认', '检查「转人工确认」说明']) {
    sourceText = action + '，' + extra;
    wording = '转人工确认';
    const plan = await planChat({ ...android, text: sourceText });
    assert.equal(plan.kind, 'run', extra);
    assert.ok(!plan.cases?.[0].steps.some(s => s.action === 'tap' && s.manualVerification), extra);
  }
});

test('a phone-login draft accepts a prefilled form and asks for evidence of this login', async () => {
  for (const platform of ['android', 'ios'] as const) {
    const request = { ...android, platform, text: '通过手机号验证码登录进入 App，登录成功后能看到「工作台」' };
    for (const plan of [await planChat(request), await planChatMaterials(request, false, 'focused')]) {
      const steps = plan.cases?.[0].steps;
      assert.equal(steps?.length, 1);
      const handoff = steps?.[0];
      assert.ok(handoff?.action === 'handoff');
      assert.equal(handoff.verifyAction, true);
      assert.match(handoff.prompt, /号码正确.*补齐.*号码不符/);
      assert.match(handoff.target.value, /工作台/);
    }
  }
});
