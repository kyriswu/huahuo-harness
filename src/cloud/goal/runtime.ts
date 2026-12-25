import type { Missions, Mission } from './state.js';
import { Agent } from '@mastra/core/agent';
import { createTool, createCodeMode } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { z } from 'zod';
import { goalProgram, instructions } from '../goal-program.js';
import { harnessModels } from '../model-selection.js';
import { dispatch } from './transport.js';
import { alreadyTried, blockOrRetry } from './recovery.js';
import { results, selectBranch } from './explore.js';
import { describeCheck } from './report.js';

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

const action = z.discriminatedUnion('op', [
  z.object({ op: z.literal('scenario'), name: z.string().trim().min(1).max(64), risk: z.string().trim().min(1).max(140) }),
  z.object({ op: z.literal('tap'), id: z.string().regex(/^\d+\.\d+$/) }),
  z.object({ op: z.literal('type'), id:z.string().regex(/^\d+\.\d+$/), value:z.string().regex(/^QA[a-f0-9]{8}-[a-zA-Z0-9-]{1,64}$/) }),
  z.object({ op: z.enum(['observe','wait','capture','back']) }),
  z.object({ op: z.literal('check'), expected: z.string().trim().min(1).max(96), id: z.string().optional(),
    match: z.enum(['present','absent','exact']), reason: z.string().trim().min(1).max(100) }),
  z.object({ op: z.literal('finish'), summary: z.string().max(300) }),
]);

export function stopGoal(missions: Missions, id: string, conversation: string) {
  const stopped = missions.stop(id, conversation);
  if (!stopped) return false;
  workers.get(id)?.abort();
  missions.update(id, stopped.revision, state => {
    state.report = render(state);
  });
  return true;
}

export function render(state: Mission) {
  return [state.reason || '探索结束', state.goal, state.version, state.tag, ...results(state), ...state.checks.map(describeCheck),
    '耗时 ' + ((Date.now()-state.created)/1000).toFixed(1) + ' 秒 · 推理 ' + state.rounds + ' 轮 · 操作 ' + state.actions + ' 次 · 读屏 ' + state.reads + ' 次',
    state.pending && '待核对 · 存在未决操作，停止重复提交',
    state.facts.some(f => f.action === 'write') && '测试数据 · 保留本轮记录供复核',
    '操作记录', ...state.history].filter(Boolean).join('\n');
}

const workers = new Map<string, AbortController>();
export function startGoal(missions: Missions, id: string) {
  const state = missions.load(id)?.state;
  if (!state || workers.has(id) || state.status !== 'running' || state.pending) return;
  const controller = new AbortController();
  workers.set(id, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, state.deadline - Date.now()))]);
  void explore(missions, id, signal).catch(() => {
    const current = missions.load(id);
    if (current?.state.status === 'running') missions.update(id, current.revision, data => {
      data.status = 'stopping';
      data.reason = '未核实 · 测试中断';
      data.report = render(data);
    });
  }).finally(() => workers.delete(id));
}

async function explore(missions: Missions, id: string, signal: AbortSignal) {
  const { planner, utility } = harnessModels();
  if (!planner?.startsWith('openai/') || !process.env.OPENAI_API_KEY) throw Error('未配置模型');
  const agent = new Agent({ id:'goal-tester',name:'真机测试',model:planner as `openai/${string}`,instructions });
  const fast = utility?.startsWith('openai/') && process.env.HARNESS_UTILITY_MODEL && utility !== planner
    ? new Agent({ id:'goal-navigation', name:'真机操作', model:utility as `openai/${string}`, instructions }) : agent;
  let running = false;
  let feedback = '';
  let calls = 0;
  let inFlight = false;
  const tool = createTool({
    id:'phone', description:'执行单个真机操作并取回当前页面', inputSchema:action,
    execute:async input => {
      signal.throwIfAborted();
      if (!running || inFlight || ++calls > 12) throw Error('操作已过期');
      inFlight = true;
      try {
        const current = missions.load(id)!;
        const state = current.state;
        const page = state.page!;
        if (state.status !== 'running' || state.pending) throw Error('任务已暂停');
        if (input.op === 'finish') {
          missions.update(id, current.revision, data => {
            data.status = 'stopping';
            data.report = render(data);
          });
          return {page};
        }
        if (input.op === 'scenario') {
          missions.update(id, current.revision, data => {
            selectBranch(data, input.name, input.risk);
          });
          const updated = missions.load(id)?.state;
          if (!updated?.current || updated.branches[updated.current].risk !== input.risk || updated.branches[updated.current].status !== 'active') {
            return {page,error:'该风险已核对或受阻，请选择其他路径'};
          }
          return {page};
        }
        if (input.op === 'check') {
          const labels = page.items.filter(c => !input.id || c.id === input.id).map(c => c.label);
          const found = labels.find(s => input.match === 'exact' ? s === input.expected : s.includes(input.expected));
          const check = {scenario:state.current ? state.branches[state.current].name : '',frame:page.frame,reason:input.reason,match:input.match,expected:input.expected,
            actual:found || '当前画面未见',ok:input.match === 'absent' ? !found : !!found};
          missions.update(id, current.revision, data => {
            data.checks.push(check);
            if (data.current && !data.branches[data.current].evidence.includes(page.frame)) data.branches[data.current].evidence.push(page.frame);
          });
          return {page,check};
        }
        if (input.op === 'tap' && !page.items.some(c=>c.id===input.id && c.tap) || alreadyTried(state,input)) {
          const error = '此状态下控件不可操作或已尝试。请换路或换场景。';
          missions.update(id, current.revision, data => blockOrRetry(data,error));
          return {page,error};
        }
        if (input.op === 'type' && !input.value.startsWith(state.tag + '-')) return {page,error:'仅限本轮数据'};
        const result = await dispatch(missions,id,input,signal);
        return {page:result, error:result.error};
      } finally { inFlight=false; }
    },
  });
  const code = createCodeMode({tools:{phone:tool},timeout:65_000,maxCalls:12,maxConcurrentCalls:1,maxResultBytes:24_000,maxLogBytes:0},
    new QuickJsCodeModeTransport({memoryLimitMb:48}));
  while (!signal.aborted) {
    const current = missions.load(id)!;
    const state = current.state;
    if (state.status !== 'running' || !state.page || state.pending) return;
    if (state.rounds >= 28 || Date.now() >= state.deadline - 20_000) {
      missions.update(id, current.revision, data => {data.status='stopping';data.reason='到达探索预算';data.report=render(data);});
      return;
    }
    const next = missions.update(id,current.revision,data=>{data.rounds++;});
    if (!next || next.state.status !== 'running') return;
    const prompt = JSON.stringify({ goal:state.goal,tag:state.tag,page:state.page,checks:state.checks,inputs:state.facts.filter(f=>f.action==='write').map(f=>f.value),
      history:state.history.slice(-10),current:state.current,scenarios:Object.values(state.branches),roundsLeft:28-state.rounds,
      secondsLeft:Math.floor((state.deadline-Date.now())/1000), feedback });
    const selected = state.rounds && state.current && !feedback.includes('error') ? fast : agent;
    const response = await selected.generate(prompt,{maxSteps:1,abortSignal:signal,modelSettings:{maxRetries:0,timeout:{totalMs:45_000}},
      providerOptions:{openai:{store:false}},tracingOptions:{hideInput:true,hideOutput:true}});
    if (missions.load(id)?.revision !== next.revision) return;
    const program = response.text.trim().replace(/^\x60{3}(?:javascript|js|typescript|ts)?\s*|\s*\x60{3}$/g,'');
    if (!program || !code.tool.execute) throw Error('缺少可执行程序');
    running=true;
    calls=0;
    try {
      const result = await code.tool.execute({code:goalProgram(program,state.page,state.tag)},{abortSignal:signal});
      feedback=JSON.stringify(result).slice(0,1200);
      if (feedback.includes('"error"')) {
        const latest = missions.load(id)!;
        if (latest.state.status === 'running' && latest.state.page?.frame === state.page.frame && latest.state.current) {
          missions.update(id, latest.revision, data => blockOrRetry(data,'未找到可执行路径'));
        }
      }
    } finally {running=false;}
  }
}
