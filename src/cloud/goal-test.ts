import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { createCodeMode, createTool } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { z } from 'zod';
import { AppBackgrounded, GoalAndroid, type Control } from '../runner/goal-android.js';
import { harnessModels } from './model-selection.js';
import { describeCheck, type Finding } from './goal/report.js';
import { goalProgram, instructions } from './goal-program.js';

export function goalEnabled() {
  return process.env.NODE_ENV === 'test' && !process.env.HARNESS_GOAL_DEVICE && !!process.env.HARNESS_GOAL_ANDROID && (process.env.HARNESS_BIND_HOST || '127.0.0.1') === '127.0.0.1'
    && !process.env.HUAHUO_AUTH_URL;
}

export function isGoal(text: string) {
  return goalEnabled() && text.length > 0 && text.length <= 4000
    && !/用例|测试方案|测试计划|测试清单|先别|先不|仅预览|只预览|(?:不要|不用|不必|无需|禁止|请勿|暂不)\s*(?:执行|运行|测试|操作|下发|跑|测)|^(?:只|仅)(?:写|生成|整理)|^#{1,6}\s/m.test(text)
    && /测|验证|检查|试试|体验|复现|跑一|看看|找出|排查|确认|打开|能否|能不能|会不会|是否|有没有|test|verify|check|reproduce/i.test(text);
}

function evidenceDir(id: string) {
  return resolve(process.env.HARNESS_GOAL_EVIDENCE || '.harness/goals', z.uuid().parse(id));
}

export function recordShot(id: string, frame: number, encoded: string) {
  const data = Buffer.from(encoded, 'base64');
  if (data.subarray(0,8).toString('hex') !== '89504e470d0a1a0a') throw Error('截图不可用');
  const dir = evidenceDir(id);
  mkdirSync(dir, {recursive:true, mode:0o700});
  const file = join(dir, String(frame).padStart(3, '0') + '.png');
  if (!existsSync(file)) writeFileSync(file, data, {flag:'wx',mode:0o600});
}

export function goalEvidence(id: string) {
  if ((!goalEnabled() && !process.env.HARNESS_GOAL_DEVICE) || !z.uuid().safeParse(id).success) return [];
  const dir = evidenceDir(id);
  if (!existsSync(dir)) return [];
  // Earlier local runs used descriptive filenames.
  return readdirSync(dir).filter(name => /^\d{2,3}(?:-[a-z-]+)?\.png$/.test(name)).sort()
    .map(name => ({ key: name.slice(0, -4), label: '现场 ' + name.split(/[.-]/)[0] }));
}

export function goalScreenshot(id: string, key: string) {
  if (!goalEvidence(id).some(shot => shot.key === key)) return;
  return readFileSync(join(evidenceDir(id), key + '.png')).toString('base64');
}

const id = z.string().regex(/^\d+\.\d+$/);
const action = z.discriminatedUnion('op', [
  z.object({ op: z.literal('scenario'), name: z.string().trim().min(1).max(64), risk: z.string().trim().min(1).max(140) }),
  z.object({ op: z.literal('tap'), id, anchor: z.enum(['start', 'center', 'end']).optional() }),
  z.object({ op: z.literal('enter'), id }),
  z.object({ op: z.literal('type'), id, value: z.string().regex(/^[a-zA-Z0-9-]{1,96}$/) }),
  z.object({ op: z.literal('scroll'), id, direction: z.enum(['up', 'down', 'left', 'right']) }),
  z.object({ op: z.enum(['back', 'wait', 'restart', 'observe', 'capture']) }),
  z.object({ op: z.literal('check'), expected: z.string().trim().max(96),
    match: z.enum(['present', 'absent', 'exact']), id: id.optional(), reason: z.string().trim().min(1).max(100) }),
  z.object({ op: z.literal('finish'), summary: z.string().trim().min(1).max(300) }),
]);
type Action = z.infer<typeof action>;

const sensitive = /密码|验证码|手机号|身份证|password|passcode|otp|credential/i;
const restricted = /删除|清空|移除|注销|退出登录|切换账号|付款|购买|订阅|支付|发送|共享|分享|发布|授权|允许|绑定|解绑|卸载|恢复出厂|delete|remove|erase|purchase|pay\b|logout|send\b|share|grant|allow|publish/i;
const commit = /保存|提交|确认|确定|完成|save|submit|confirm|done/i;

function publicLabel(c: Control, tag: string) {
  if (sensitive.test(c.label)) return '敏感控件';
  const lines = c.label.split('\n');
  if (c.label.includes(tag)) return lines.filter(s => s.includes(tag)).join(' ').slice(0, 240);
  if (c.field && c.label && !/^(?:请)?(?:输入|填写|搜索|Enter|Search).{0,18}$/i.test(c.label)) return '已隐藏';
  if (lines.length === 2 && c.clickable && c.bounds[3] - c.bounds[1] < 180 && lines[0].length <= 12) return lines[0];
  if (lines.length > 1 || c.label.length > 48 || /\d{6,}|[\w.-]+@[\w.-]+/.test(c.label)) return '已隐藏';
  return c.label;
}

function customField(c: Control) {
  return c.kind === 'View' && c.focusable && !c.clickable && c.bounds[3] - c.bounds[1] > 350;
}

function item(c: Control, tag: string, id: string) {
  return { id, label: publicLabel(c, tag), kind: c.field ? 'input' : customField(c) ? 'custom' : c.kind,
    ...(c.resource ? { resource: c.resource } : {}), bounds: c.bounds,
    ...(c.clickable ? { tap: true } : {}), ...(c.scrollable ? { scroll: true } : {}),
    ...(c.focused ? { focus: true } : {}), ...(c.disabled ? { disabled: true } : {}) };
}

type Check = Finding;
const maxSteps = 88;
const maxRounds = 28;
let active = false;

type Checkpoint = {
  goal: string; app: string; tag: string; version: string; history: string[]; checks: Check[];
  scenarios: Record<string, string>; scenario: string; inputs: string[]; frame: number; round: number;
  elapsedMs: number; modelCalls: number; actions: number;
};

function checkpoint(trace: string, goal: string, app: string): Checkpoint | undefined {
  if (!existsSync(trace)) return;
  const rows = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const first = rows[0];
  const last = rows.at(-1);
  if (first?.goal !== goal || first.app !== app || !/^QA[a-f0-9]{8}$/.test(first.tag)
    || !last?.report?.startsWith('中断 · ') || !last.scenarios) return;
  // Only resume at an acknowledged boundary. A pending write requires
  // reconciliation before any new device operation.
  let pending: string | undefined;
  for (const row of rows) {
    if (row.pending) pending = row.pending.op;
    if (row.action?.op === pending) pending = undefined;
    if (row.report && pending) return;
  }
  const history = rows.flatMap(r => r.note ? [r.note] : []);
  const checks = rows.flatMap(r => r.check ? [r.check] : []);
  const inputs = rows.flatMap(r => r.action?.op === 'type' ? [r.action.value] : []);
  return { goal, app, tag: first.tag, version: first.note.split(' · ').at(-1), history, checks,
    scenarios: last.scenarios, scenario: rows.slice().reverse().find(r => r.scenario)?.scenario ?? '', inputs,
    frame: Math.max(...rows.map(r => r.page?.frame ?? 0)), round: last.round,
    elapsedMs: rows.reduce((sum, r) => sum + (r.metrics?.totalMs ?? 0), 0),
    modelCalls: rows.reduce((sum, r) => sum + (r.metrics?.modelCalls ?? 0), 0),
    actions: rows.reduce((sum, r) => sum + (r.metrics?.actions ?? 0), 0) };
}

export async function runGoal(goal: string, app: string, id: string, progress: (reply: string) => void, resume = false) {
  if (active) return '中断 · 这台测试机正在执行另一项测试。';
  const dir = evidenceDir(id);
  const trace = join(dir, 'trace.jsonl');
  const previous = resume ? checkpoint(trace, goal, app) : undefined;
  if (resume && !previous) return '中断 · 没有可安全恢复的操作回执。';
  if (!resume && existsSync(trace)) return '本次测试已有执行记录，已停止重复操作。请核对现场后发起新测试。';
  const started = performance.now();
  const budget = 300_000;
  const signal = AbortSignal.timeout(budget);
  const phone = new GoalAndroid(process.env.HARNESS_GOAL_ANDROID!, app, signal);
  const tag = previous?.tag ?? 'QA' + randomBytes(4).toString('hex');
  const history = previous?.history ?? [];
  const checks = previous?.checks ?? [];
  const scenarios = new Map(Object.entries(previous?.scenarios ?? {}));
  let scenario = previous?.scenario ?? '';
  let lastRead = 0;
  let reads = 0;
  let readMs = 0;
  let modelMs = 0;
  let modelCalls = 0;
  let actionMs = 0;
  let actions = 0;
  let firstActionMs = 0;
  let needsReview = resume;
  let recovered = false;
  const visits = new Map<string, number>();
  const transitions: string[] = [];
  const inputs = new Set(previous?.inputs);
  let screen: Control[] = [];
  let frame = previous?.frame ?? 0;
  let version = '';
  let summary = '';
  let issue = '';
  let round = previous?.round ?? 0;
  let steps = 0;
  let pending = false;
  let inFlight: Promise<unknown> | undefined;
  let running = false;
  let wrote = inputs.size > 0;
  let restarted = 0;
  let actionFailure = '';
  let lastCommit = '';
  let ownedDialog = '';
  const page = () => ({ frame, items: screen.slice(0, 100).map((c, index) => item(c, tag, frame + '.' + (index + 1))) });
  const record = (data: object) => appendFileSync(trace, JSON.stringify({ time: new Date().toISOString(), round, ...data }) + '\n');
  function log(note: string, data: object = {}) {
    history.push(note);
    record({ note, scenario, page: page(), ...data });
    progress('正在实测 · ' + version + '\n' + history.slice(-5).join('\n'));
  }
  async function read() {
    // Only retry the read. An input or a submit may already have taken effect.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const begin = performance.now();
        const next = await phone.read();
        reads++;
        readMs += performance.now() - begin;
        if (next.length) {
          screen = next;
          lastRead = performance.now();
          frame++;
          return;
        }
      } catch (error) {
        if (error instanceof AppBackgrounded || attempt === 2 || signal.aborted) throw error;
      }
      await sleep(450, undefined, { signal });
    }
    throw new Error('当前页面没有可读控件。');
  }
  async function settle(ms = 250) {
    await sleep(ms, undefined, { signal });
    await read();
  }
  async function capture() {
    const key = String(frame).padStart(3, '0');
    if (!existsSync(join(dir, key + '.png'))) await phone.screenshot(dir, key);
    return key;
  }
  function locate(ref: string) {
    const [source, index] = ref.split('.').map(Number);
    if (source !== frame || index < 1 || index > 100) return;
    return screen[index - 1];
  }
  function reject(error: string) {
    log('调整操作 · ' + error);
    return { error, page: page() };
  }
  function visible() {
    return screen.map(c => publicLabel(c, tag));
  }
  async function check(input: Extract<Action, { op: 'check' }>) {
    const control = input.id ? locate(input.id) : undefined;
    if ((input.id && !control) || (input.match === 'exact' && !control)) return reject('请使用当前页面的控件编号。');
    if (!input.expected && !(input.match === 'exact' && control?.field)) return reject('空值仅用于核对指定输入框。');
    if (input.expected === '已隐藏' || input.expected === '敏感控件') return reject('请用可见的内容核对。');
    let labels = control ? [publicLabel(control, tag)] : visible();
    if (control && customField(control) && input.match === 'exact') {
      const [left, top, right, bottom] = control.bounds;
      const values = screen.filter(n => n !== control && n.label.includes(tag)
        && n.bounds[0] >= left && n.bounds[1] >= top && n.bounds[2] <= right && n.bounds[3] <= bottom);
      if (values.length !== 1) return reject('编辑区内容无法唯一定位，请核对可见文本。');
      labels = [publicLabel(values[0], tag)];
    }
    const found = labels.find(s => input.match === 'exact' ? s === input.expected : s.includes(input.expected));
    const ok = input.match === 'absent' ? found === undefined : found !== undefined;
    const actual = found || (control ? labels[0] || '空' : '当前画面未见');
    const entry = { scenario, frame, reason: input.reason, expected: input.expected, actual, ok, match: input.match };
    if (!ok) needsReview = true;
    const shot = await capture();
    checks.push(entry);
    log((ok ? '符合' : '差异') + ' · ' + input.reason + ' · ' + actual, { action: input, check: entry, shot });
    return { page: page(), check: entry };
  }
  async function act(input: Action) {
    signal.throwIfAborted();
    if (summary || ++steps > maxSteps) throw new Error('本轮已结束。');
    if (input.op === 'scenario') {
      scenario = input.name;
      if (!scenarios.has(scenario)) {
        scenarios.set(scenario, input.risk);
        log('探索 · ' + scenario + ' · ' + input.risk, { action: input });
      }
      return { page: page() };
    }
    if (input.op === 'finish') {
      summary = input.summary;
      return { page: page() };
    }
    if (input.op === 'check') return check(input);
    if (input.op === 'capture') {
      const shot = await capture();
      log('截图 ' + shot, { action: input, shot });
      return { page: page(), shot };
    }
    const before = JSON.stringify(screen);
    let note = '';
    let error = '';
    let shot: string | undefined;
    const target = 'id' in input ? locate(input.id) : undefined;
    if ('id' in input && !target) return reject('页面编号已过期，请重新定位。');
    if (target && (target.disabled || sensitive.test(target.label) || restricted.test(target.label))) return reject('控件受限或不可用。');
    if (input.op === 'observe' || input.op === 'wait') {
      await settle(input.op === 'wait' ? 900 : 0);
      note = input.op === 'wait' ? '等待并回读' : '观察';
    } else {
      const prior = screen;
      const index = target ? screen.indexOf(target) : -1;
      const navigation = input.op === 'tap' && target && !commit.test(target.label);
      // A fresh result can feed the next navigation in the same program. Inputs
      // and submissions always re-read. The driver independently checks touch and focus.
      const fresh = navigation && performance.now() - lastRead < 900;
      if (!fresh) await read();
      // A carousel may change text while a navigation target stays in place.
      const sameTarget = navigation && JSON.stringify(target) === JSON.stringify(screen[index])
        && screen.length === prior.length && screen.every((n, i) => n.kind === prior[i].kind
          && n.bounds.join() === prior[i].bounds.join() && n.clickable === prior[i].clickable);
      const samePage = (input.op === 'restart' || input.op === 'back') && screen.length === prior.length
        && screen.every((n, i) => JSON.stringify(n) === JSON.stringify(prior[i])
          || (n.scrollable && prior[i].scrollable && n.kind === prior[i].kind && n.bounds.join() === prior[i].bounds.join()));
      if (!sameTarget && !samePage && before !== JSON.stringify(screen)) return reject('操作前画面已变化，已更新现场。');
      const c = screen[index];
      const label = c ? publicLabel(c, tag) : '';
      if (input.op === 'tap') {
        if (!c.clickable) return reject('「' + label + '」当前不可点击，请检查控件状态，从其他路径验证或结束这个场景。');
        if (!label || label === '已隐藏') return reject('请选择可点击的公开控件或本轮数据。');
        if (commit.test(label)) {
          if (!wrote || (!visible().some(s => s.includes(tag)) && ownedDialog !== before)) return reject('提交前需核对本次生成的数据。');
          if (lastCommit === before) return reject('该画面已提交，请核实结果。');
          lastCommit = before;
        }
        note = '点击 ' + label;
      } else if (input.op === 'type') {
        if (!c.field && !customField(c)) return reject('请选择输入框或自定义编辑区。');
        if (!input.value.startsWith(tag)) return reject('测试文字请以本轮 tag 开头。');
        if (c.field && c.label && !inputs.has(c.label) && !/^(?:请)?(?:输入|填写|搜索|Enter|Search).{0,18}$/i.test(c.label)) {
          return reject('已有其他内容，不能覆盖。');
        }
        if (customField(c) && screen.some(n => n !== c && n.y >= c.bounds[1] && n.y < c.bounds[3]
          && n.label && !inputs.has(n.label) && n.label.length > 12)) return reject('编辑区内有其他数据。');
        note = '输入 ' + input.value + ' · ' + (label || c.kind);
      } else if (input.op === 'enter') {
        if (!c.field || !c.focused || !inputs.has(c.label)) return reject('只对当前聚焦的本轮输入框按回车。');
        note = '回车 · ' + label;
      } else if (input.op === 'scroll') {
        if (!c.scrollable) return reject('请选择可滚动区域。');
        note = '滚动 ' + input.direction;
      } else if (input.op === 'restart') {
        if (restarted >= 2 || screen.some(c => c.field && c.label.includes(tag))) return reject('请先确认输入已保存，或选择其他验证方式。');
        restarted++;
        note = '重启应用';
      } else note = '返回';
      const source = visible().filter(Boolean).slice(0, 12).join(' / ');
      const leavingOwnForm = (input.op === 'back' || input.op === 'tap' && !commit.test(label))
        && wrote && screen.some(n => n.label.includes(tag)) && screen.some(n => n.field || customField(n));
      ownedDialog = '';
      const route = source + ' → ' + note;
      const count = visits.get(route) ?? 0;
      if (count >= 2 && input.op === 'tap') {
        needsReview = true;
        return reject('已两次尝试同一入口，换一条路径或说明未覆盖项。');
      }
      visits.set(route, count + 1);
      transitions.push(route);
      record({ pending: input, frame, scenario, fresh: !!fresh });
      if (!actions) firstActionMs = performance.now() - started;
      actions++;
      pending = true;
      if (input.op === 'tap') await phone.tap(c, input.anchor);
      else if (input.op === 'scroll') await phone.scroll(c, input.direction);
      else if (input.op === 'restart') await phone.restart();
      else if (input.op === 'back') await phone.back();
      else if (input.op === 'enter') await phone.enter();
      else if (input.op === 'type') {
        if (!c.focused) {
          await phone.tap(c);
          await settle(180);
        }
        const focus = screen.find(n => n.focused && (n.field || customField(n)));
        if (!focus || focus.kind !== c.kind || focus.label !== c.label) {
          pending = false;
          return reject('焦点变化，请先观察再输入。');
        }
        const previous = inputs.has(focus.label) ? focus.label : '';
        await phone.type(input.value, previous);
        inputs.add(input.value);
      }
      await settle(input.op === 'tap' && commit.test(label) ? 450 : 100);
      pending = false;
      if (leavingOwnForm && screen.length <= 8 && !screen.some(n => n.field || n.label.includes(tag))
        && screen.some(n => n.clickable && commit.test(n.label)) && screen.some(n => n.clickable && /取消|关闭|cancel|close/i.test(n.label))) {
        ownedDialog = JSON.stringify(screen);
        shot = await capture();
      }
      if (input.op === 'type') {
        const combined = screen.find(n => n.label.endsWith(input.value) && inputs.has(n.label.slice(0, -input.value.length)));
        const edited = customField(c) && screen.find(n => n.label.includes(input.value)
          && [...inputs].some(value => n.label.replace(input.value, '') === value));
        if (edited && !combined) {
          inputs.add(edited.label);
          note += ' · 已插入原文，实际内容 ' + edited.label;
          shot = await capture();
        } else if (combined && customField(c)) {
          inputs.add(combined.label);
          note += ' · 已追加到原文';
          shot = await capture();
        } else if (!screen.some(n => n.label === input.value)) error = '输入后未读回完整内容，请核对当前页面。';
        else {
          wrote = true;
          shot = await capture();
        }
      }
    }
    const changed = before !== JSON.stringify(screen);
    if (input.op === 'tap' && target && target.bounds[2] - target.bounds[0] > 4 * (target.bounds[3] - target.bounds[1])
      && screen.some(n => n.label === target.label && n.bounds.join() === target.bounds.join())) {
      note += ' · 原控件仍在，核对是否有变化';
    }
    if (input.op === 'tap' && !changed) error = '画面未变化，尝试其他操作。';
    if (error) needsReview = true;
    log(note + (error ? ' · ' + error : ''), { action: input, changed, shot });
    return { page: page(), changed, ...(error ? { error } : {}) };
  }
  active = true;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!previous) writeFileSync(trace, '', { flag: 'wx', mode: 0o600 });
    version = await phone.start();
    if (previous && previous.version !== version) throw new Error('应用版本变化，无法沿用上次的证据。');
    await read();
    if (previous) log('恢复任务 · 已重新读取页面，保留此前的操作和核对结果', { resumed: true });
    else log('手机已连接 · ' + version, { goal, app, tag });
    const { planner: model, utility } = harnessModels();
    if (!model?.startsWith('openai/') || !process.env.OPENAI_API_KEY) throw new Error('未配置测试模型。');
    const tool = createTool({
      id: 'phone', description: '执行单个动作，返回最新页面和可选的检查结果。',
      inputSchema: action, execute: async input => {
        if (!running || inFlight || pending) throw new Error('上个动作尚未核实。');
        const begin = performance.now();
        inFlight = act(input);
        try {
          return await inFlight;
        } catch (error) {
          if (error instanceof AppBackgrounded && !pending && !recovered) {
            recovered = true;
            try {
              await phone.foreground();
              await read();
              needsReview = true;
              return reject('已拉回目标应用并刷新现场。请根据本轮数据和之前的证据继续。');
            } catch (restoreError) {
              actionFailure = restoreError instanceof Error ? restoreError.message : '未能恢复应用前台';
              throw restoreError;
            }
          }
          actionFailure = error instanceof Error ? error.message : '设备操作中断';
          throw error;
        } finally {
          actionMs += performance.now() - begin;
          inFlight = undefined;
        }
      },
    });
    const code = createCodeMode({ tools: { phone: tool }, timeout: 65_000, maxCalls: 12, maxConcurrentCalls: 1,
      maxResultBytes: 24_000, maxLogBytes: 0 }, new QuickJsCodeModeTransport({ memoryLimitMb: 48 }));
    const agent = new Agent({ id: 'goal-tester', name: '真机测试', model: model as `openai/${string}`, instructions });
    const fast = process.env.HARNESS_UTILITY_MODEL && utility?.startsWith('openai/') && utility !== model
      ? new Agent({ id: 'goal-navigation', name: '真机操作', model: utility as `openai/${string}`, instructions }) : agent;
    let feedback = previous ? '中断后已恢复。沿用原目标和本轮数据，优先完成中断前未核实的场景。先识别实际页面，避免重复创建或提交。' : '';
    const limit = round + maxRounds;
    for (round++; round <= limit && !summary && steps < maxSteps; round++) {
      const prompt = JSON.stringify({ goal, tag, page: page(), inputs: [...inputs], checks, history: history.slice(-12),
        roundsLeft: limit - round + 1,
        scenario, scenarios: Object.fromEntries(scenarios), visited: transitions.slice(-10),
        remaining: maxSteps - steps, secondsLeft: Math.round((budget - performance.now() + started) / 1000), feedback });
      const checksBefore = checks.length;
      const selected = needsReview || round >= limit - 1 ? agent : fast;
      needsReview = false;
      const begin = performance.now();
      modelCalls++;
      const response = await selected.generate(prompt, { maxSteps: 1, abortSignal: signal,
        modelSettings: { maxRetries: 0, timeout: { totalMs: 45_000 } }, providerOptions: { openai: { store: false } },
        tracingOptions: { hideInput: true, hideOutput: true } });
      const program = response.text.trim().replace(/^\x60{3}(?:javascript|js|typescript|ts)?\s*|\s*\x60{3}$/g, '');
      if (!program || !code.tool.execute) throw new Error('模型没有返回可执行动作。');
      const elapsed = performance.now() - begin;
      modelMs += elapsed;
      record({ program, model: selected === agent ? model : utility, modelMs: Math.round(elapsed) });
      running = true;
      const result = await code.tool.execute({ code: goalProgram(program, page(), tag) }, { abortSignal: signal });
      running = false;
      await inFlight;
      if (actionFailure) throw new Error(actionFailure + (pending ? ' · 操作结果未确认' : ''));
      const last = feedback;
      feedback = JSON.stringify(result).slice(0, 1200);
      record({ feedback });
      if (!result.success || feedback.includes('"error"')) needsReview = true;
      if (!summary && checks.length > checksBefore && checks.at(-1)?.scenario === scenario && checks.at(-1)?.ok) {
        needsReview = true;
      }
      if (feedback === last && !result.success) throw new Error('连续两次执行失败。');
      if (history.length >= 3 && history.slice(-3).every(note => note === history.at(-1)
        && note.startsWith('调整操作') && !note.includes('画面已变化'))) {
        if (history.at(-1)?.includes('当前不可点击')) {
          feedback = '已多次确认该控件不可用。停止当前分支，选择其他场景或用 done 汇报未核实项。';
          needsReview = true;
        } else throw new Error('多次尝试仍无法安全操作。');
      }
    }
    if (!summary) issue = '已达到本次探索预算。';
  } catch (error) {
    issue = signal.aborted ? '执行超时' : error instanceof Error ? error.message.slice(0, 120) : '执行中断';
  } finally {
    running = false;
    await inFlight?.catch(() => undefined);
    phone.close();
    active = false;
  }
  const differences = checks.filter(c => !c.ok).length;
  const title = issue ? '中断 · ' + issue : checks.length ? '已核对 ' + checks.length + ' 项 · 差异 ' + differences + ' 项' : '未核实 · 缺少检查证据';
  const findings = checks.map(describeCheck);
  const metrics = { totalMs: Math.round(performance.now() - started), firstActionMs: Math.round(firstActionMs),
    modelCalls, modelMs: Math.round(modelMs), actions, actionMs: Math.round(actionMs), reads, readMs: Math.round(readMs) };
  const timing = '累计执行 ' + ((metrics.totalMs + (previous?.elapsedMs ?? 0)) / 1000).toFixed(1)
    + ' 秒 · 模型 ' + (modelCalls + (previous?.modelCalls ?? 0)) + ' 轮 · 真机操作 ' + (actions + (previous?.actions ?? 0)) + ' 次';
  const report = [title, version + ' · ' + tag, timing, ...findings, '操作记录',
    ...history.filter(note => !/^(符合|差异) · /.test(note))].filter(Boolean).join('\n');
  record({ report, metrics, scenarios: Object.fromEntries(scenarios) });
  return report;
}
