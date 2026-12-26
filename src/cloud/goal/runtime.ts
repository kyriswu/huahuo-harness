import type { Missions, Mission } from './state.js';
import { Agent } from '@mastra/core/agent';
import { createTool, createCodeMode } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { z } from 'zod';
import { goalProgram, instructions } from '../goal-program.js';
import { harnessModels } from '../model-selection.js';
import { exitControl, guidance, plannerPage, prematureReturnCheck, recoverableExit, unplannedChoices, route } from './navigation.js';
import { dispatch, type Command } from './transport.js';
import { alreadyTried, progress, nextAction } from './recovery.js';
import { results, selectBranch, requirements, readyToFinish, evidence, pendingReturn, missingObservations } from './explore.js';
import { observe } from './observations.js';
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

const objectiveSchema=z.object({
  name:z.string().trim().min(1).max(64),risk:z.string().trim().min(1).max(140),
  needs:z.array(z.enum(requirements)).max(requirements.length).default([]),
  question:z.string().trim().min(1).max(160).optional(),
  compare:z.array(z.object({action:z.string().min(1).max(64),label:z.string().min(1).max(64),
    property:z.enum(['selected','disabled']),relation:z.enum(['same','changed'])})).max(6).optional(),
  target:z.string().trim().min(1).max(64).optional(),
  observations:z.array(z.string().trim().min(1).max(64)).max(6).optional(),
  steps:z.tuple([z.string().min(1),z.string().min(1)]).optional(),
});

export function setObjective(state:Mission,raw:unknown) {
  const parsed=objectiveSchema.safeParse(raw);
  if (!parsed.success || state.current || state.objective || state.actions) return false;
  const {name,risk,needs,target,observations,steps}=parsed.data;
  if (!needs.length && !parsed.data.compare?.length && !parsed.data.question) return false;
  if (target && !state.goal.includes(target)) return false;
  if (needs.some(n=>['opened','return','content','version','cycle','roundTrip'].includes(n)) && !target) return false;
  if (needs.includes('cycle') && (!steps || steps[0]===steps[1] || !steps.every(s=>state.goal.includes(s)))) return false;
  if (needs.includes('content') && !needs.includes('opened')) return false;
  if (observations?.length && !needs.includes('opened')) return false;
  if (!selectBranch(state,name,risk,needs,target,observations)) return false;
  state.objective=state.current;
  const branch = state.branches[state.current!];
  branch.steps=steps;
  branch.compare=parsed.data.compare;
  branch.question=parsed.data.question;
  if (state.page) {
    state.observations = state.observations?.filter(o=>o.frame!==state.page!.frame || o.branch);
    observe(state,state.page);
  }
  return true;
}

const action = z.discriminatedUnion('op', [
  objectiveSchema.extend({op:z.literal('aim')}),
  z.object({op:z.enum(['bind','look']),id:z.string().regex(/^\d+\.\d+$/)}),
  z.object({op:z.literal('seek')}),
  z.object({ op: z.literal('scenario'), name: z.string().trim().min(1).max(64), risk: z.string().trim().min(1).max(140),needs:z.array(z.enum(requirements)).max(10).optional(),target:z.string().trim().min(2).max(64).optional(),observations:z.array(z.string().trim().min(1).max(64)).max(5).optional() }),
  z.object({op:z.literal('scroll'),id:z.string().regex(/^\d+\.\d+$/),direction:z.enum(['up','down'])}),
  z.object({ op: z.literal('tap'), id: z.string().regex(/^\d+\.\d+$/) }),
  z.object({ op: z.enum(['type','replace']), id:z.string().regex(/^\d+\.\d+$/), value:z.string().regex(/^QA[a-f0-9]{8}-[a-zA-Z0-9-]{1,64}$/) }),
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
    state.firstActionMs !== undefined && '首操作约 '+(state.firstActionMs/1000).toFixed(1)+' 秒 · 人工等待 '+((state.waitingMs ?? 0)/1000).toFixed(1)+' 秒',
    '模型等待 ' + ((state.modelMs ?? 0)/1000).toFixed(1) + ' 秒 · 设备命令 ' + ((state.deviceMs ?? 0)/1000).toFixed(1) + ' 秒',
    state.page?.protected === 'unchanged' && '本机复核 · 当前可读字段与受保护的初始值一致 · 现场 ' + state.page.frame,
    state.page?.protected === 'different' && '待核对 · 字段或布局与初始状态不同',
    state.page?.rows==='unchanged' && '本机复核 · 可见列表条目及顺序与初始现场一致 · 现场 ' + state.page.frame,
    state.page?.rows==='different' && '待核对 · 可见列表与初始现场不同',
    state.pending && '待核对 · 存在未决操作，停止重复提交',
    state.facts.some(f => f.action === 'save') && '测试数据 · 保留本轮记录供复核',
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
  const agent = new Agent({ id:'goal-tester',name:'自主测试',model:planner as `openai/${string}`,instructions });
  const fast = utility?.startsWith('openai/') && process.env.HARNESS_UTILITY_MODEL && utility !== planner
    ? new Agent({ id:'goal-navigation', name:'界面操作', model:utility as `openai/${string}`, instructions }) : agent;
  let modelFailures = 0;
  let running = false;
  let feedback = '';
  let calls = 0;
  let startFrame = 0;
  let discovered: string[] = [];
  let inFlight = false;
  let stagnant = missions.load(id)?.state.stagnant ?? 0;
  const tool = createTool({
    id:'surface', description:'在当前目标环境执行一个动作并观察结果', inputSchema:action,
    execute:async input => {
      signal.throwIfAborted();
      if (!running || inFlight || ++calls > 12) throw Error('操作已过期');
      inFlight = true;
      try {
        const current = missions.load(id)!;
        const state = current.state;
        const page = state.page!;
        if (state.status !== 'running' || state.pending) throw Error('任务已暂停');
        if (readyToFinish(state) && (state.objective || !exitControl(page)?.role) && input.op!=='check') {
          missions.update(id,current.revision,data=>{data.status='stopping';data.reason='已取得指定证据';});
          return {page,error:'已取得指定证据，停止后续操作'};
        }
        const leaving = input.op === 'finish' || input.op === 'back' ||
          (input.op === 'tap' && input.id === exitControl(page)?.id);
        if (!leaving && input.op!=='check' && pendingReturn(state) && exitControl(page))
          return {page,error:'目标现场已核实，先返回原页面'};
        const options = unplannedChoices(state,startFrame,leaving);
        if (options.length) {
          discovered = options;
          return {page,error:'新页面有未探索的安全入口，请按现场重新决策'};
        }
        if (input.op === 'finish') {
          if (!state.current && !Object.keys(state.branches).length) return {page,error:'先声明验证目标并观察现场'};
          if (exitControl(page)?.role === 'dismiss' && !page.error && state.deadline - Date.now() > 10000) {
            return {page,error:'仍有局部面板，先 back() 并核实主页面后再结束'};
          }
          missions.update(id, current.revision, data => {
            data.status = 'stopping';
            data.report = render(data);
          });
          return {page};
        }
        if (input.op === 'aim') {
          let accepted = false;
          missions.update(id,current.revision,data=>{ accepted=setObjective(data,input); });
          return accepted ? {page} : {page,error:'请保留原目标，首轮用 aim 声明可核对的条件，无法表达的部分用 question 保留'};
        }
        if (input.op === 'bind') {
          const branch=state.current && state.branches[state.current];
          const item=page.items.find(c=>c.id===input.id && c.tap && !c.disabled);
          if (!branch || !branch.target || !item || branch.alias || page.items.some(c=>c.label===branch.target) ||
              page.items.filter(c=>c.label===item.label).length!==1 || exitControl(page)?.id===item.id)
            return {page,error:'请使用唯一的目标入口，不能重新绑定或绑定返回控件'};
          missions.update(id,current.revision,data=>{data.branches[data.current!].alias=item.label;});
          return {page};
        }
        if (input.op === 'scenario') {
          if (state.objective) return {page,error:'已有固定目标，请直接根据现场操作'};
          if (input.needs?.length && input.needs.every(n=>['opened','return','rows'].includes(n)) && !input.target &&
              !(state.current && state.branches[state.current].target)) return {page,error:'需指定要打开的目标界面，不能只验证进入任意页面'};
          let accepted = false;
          missions.update(id, current.revision, data => {
            accepted = selectBranch(data, input.name, input.risk,input.needs,input.target,input.observations);
          });
          if (!accepted) {
            return {page,error:'该风险已核对或受阻，请选择其他路径'};
          }
          return {page};
        }
        if (input.op === 'check') {
          if (!state.current) return {page,error:'请先声明要核对的目标'};
          if (!input.expected || input.expected.includes('已隐藏') || input.match === 'exact' && !input.id)
            return {page,error:'无法用隐藏值或无目标的精确检查验证内容'};
          const outOfContext = prematureReturnCheck(state,input.reason);
          const previous = state.checks.find(c=>c.frame===page.frame && c.match===input.match &&
            c.expected===input.expected && c.branch===state.current && c.id===input.id);
          if (previous) return {page,check:previous};
          const labels = page.items.filter(c => (!input.id || c.id === input.id) && c.label!=='未命名控件').map(c => c.label);
          if (!labels.length || input.match==='absent' && labels.includes('已隐藏')) return {page,error:'缺少可核对的控件'};
          const found = labels.find(s => input.match === 'exact' ? s === input.expected : s.includes(input.expected));
          const check = {branch:state.current,id:input.id,scenario:state.current ? state.branches[state.current].name : '',frame:page.frame,reason:input.reason,match:input.match,expected:input.expected,
            actual:found || '当前画面未见', outOfContext, ok:!outOfContext && (input.match === 'absent' ? !found : !!found)};
          missions.update(id, current.revision, data => {
            data.checks.push(check);
            if (check.ok && data.current && !data.branches[data.current].evidence.includes(page.frame)) data.branches[data.current].evidence.push(page.frame);
          });
          return {page,check};
        }
        if (!state.current) return {page,error:'先声明当前要验证的问题，或切换到另一个探索分支'};
        let command: Omit<Command,'frame'|'seq'> = input;
        if (input.op==='seek') {
          const move=nextAction(state,1);
          if (!move) return {page,error:'没有可自动定位的目标，请根据现场自行选路'};
          command=move;
        }
        if (input.op === 'back') {
          const target = exitControl(page);
          if (!target) return {page,error:'当前页面没有唯一安全的返回操作'};
          command = {op:'tap',id:target.id};
        }
        if (command.op==='tap' && state.current && state.branches[state.current].needs?.includes('reset') && state.visits?.at(-1)?.selected && command.id!==exitControl(page)?.id) {
          return {page,error:'已观察到选择变化，请先退出并重新打开核对'};
        }
        if (command.op === 'tap' && page.items.some(c=>c.id===command.id && c.kind==='input' && !c.label)) {
          return {page,error:'空输入框直接用 type(field(0),tag+"-text")，无需先点'};
        }
        if (command.op === 'tap' && !page.items.some(c=>c.id===command.id && c.tap) || alreadyTried(state,command)) {
          const error = '此状态下控件不可操作或已尝试。请换路或换场景。';
          return {page,error};
        }
        if (input.op==='look' && !page.items.some(c=>c.id===input.id && c.iconHint && !c.disabled && !c.shape))
          return {page,error:'仅可观察当前未识别的图形控件'};
        if (command.op==='scroll' && !page.items.some(c=>c.id===command.id && c.scroll)) return {page,error:'未核实滚动区域'};
        if ((input.op === 'type' || input.op==='replace') && !input.value.startsWith(state.tag + '-')) return {page,error:'仅限本轮数据'};
        const active = state.current && state.branches[state.current];
        if (command.op==='tap' && active && active.needs?.includes('edited') && state.draft &&
            page.items.some(c=>c.id===command.id && /^(保存|Save)$/.test(c.label)) &&
            new Set(state.facts.filter(f=>f.object===state.draft && f.action==='write' && f.verified).map(f=>f.field)).size<2) {
          return {page,error:'修改验证缺少用于识别同一对象的第二个独立字段，请先填入并核对'};
        }
        if (input.op==='type' && state.facts.some(f=>f.action==='write' && !f.verified && f.branch===state.current))
          return {page,error:'写入尚未核实，先重新观察或取消，不能继续修改当前对象'};
        let result = await dispatch(missions,id,command,signal);
        // Re-read a potentially animating surface once. Never replay the tap.
        if (command.op==='tap' && result.applied && !result.error && !result.event &&
            route(page)===route(result) && !result.protected && !state.draft &&
            !page.items.some(c=>c.kind==='input'||c.kind==='custom') &&
            state.branches[state.current].needs?.includes('opened') &&
            !missions.load(id)?.state.visits?.at(-1)?.selected && !signal.aborted) {
          result=await dispatch(missions,id,{op:'wait'},signal);
        }
        if (input.op==='type' && result.applied && result.error && !signal.aborted) {
          const observed = await dispatch(missions,id,{op:'wait'},signal);
          const restored = missions.load(id)?.state.facts.some(f=>f.action==='write' && f.value===input.value && f.verified);
          return {page:plannerPage(observed),error:restored ? undefined : observed.error || '已重新观察，未核实的输入禁止重发，请安全退出或更换分支'};
        }
        return {page:plannerPage(result), error:result.error};
      } finally { inFlight=false; }
    },
  });
  const code = createCodeMode({tools:{surface:tool},timeout:65_000,maxCalls:12,maxConcurrentCalls:1,maxResultBytes:24_000,maxLogBytes:0},
    new QuickJsCodeModeTransport({memoryLimitMb:48}));
  while (!signal.aborted) {
    const current = missions.load(id)!;
    const state = current.state;
    if (state.status !== 'running' || !state.page || state.pending) return;
    if (!state.current && state.facts.some(f=>f.action==='write' && !f.verified && f.object===state.draft) &&
          !state.page.items.some(c=>c.kind==='input'||c.kind==='custom') && !exitControl(state.page)?.role) {
      missions.update(id,current.revision,data=>{data.status='stopping';data.reason='输入未核实，已退出编辑界面';});
      return;
    }
    if (readyToFinish(state) && (state.objective || exitControl(state.page)?.role!=='dismiss')) {
      missions.update(id,current.revision,data=>{data.status='stopping';data.reason='已取得指定证据';});
      return;
    }
    const branch = state.current && state.branches[state.current];
    if (branch && branch.needs?.includes('reset')) {
      const proof = evidence(state,state.current!);
      const visit = state.visits?.find(v=>v.restored===state.page!.frame && v.branch===state.current);
      const opener = visit && state.page.items.filter(c=>c.tap && c.label===visit.via);
      if (opener?.length===1 && proof.has('selection') && !proof.has('reset') && !alreadyTried(state,{op:'tap',id:opener[0].id})) {
        const page = await dispatch(missions,id,{op:'tap',id:opener[0].id},signal);
        feedback = page.error || '已重新打开，核对选择状态';
        continue;
      }
      if (proof.has('reset') && exitControl(state.page)?.role==='dismiss' && !alreadyTried(state,{op:'tap',id:exitControl(state.page)!.id})) {
        await dispatch(missions,id,{op:'tap',id:exitControl(state.page)!.id},signal);
        continue;
      }
    }
    const awaitingEvidence = state.current && missingObservations(state,state.current).length>0;
    const localExit = pendingReturn(state) ? exitControl(state.page) :
      awaitingEvidence && state.page.items.some(c=>c.kind==='input'||c.kind==='custom') ? undefined : recoverableExit(state,stagnant);
    if (localExit && !alreadyTried(state,{op:'tap',id:localExit.id})) {
      const page = await dispatch(missions,id,{op:'tap',id:localExit.id},signal);
      feedback = page.error || '唯一可逆退出已执行，已刷新现场，请核实主线并继续';
      stagnant = page.applied && !page.error ? 0 : stagnant+1;
      continue;
    }
    const nextMove = nextAction(state,stagnant);
    if (nextMove) {
      const page = await dispatch(missions,id,nextMove,signal);
      feedback = page.error || '已更新现场，继续核对原目标';
      const updated = missions.load(id)?.state;
      stagnant = updated && progress(updated)>progress(state) ? 0 : stagnant+1;
      continue;
    }
    if (stagnant>=4 || state.rounds >= 28 || Date.now() >= state.deadline - 20_000) {
      missions.update(id, current.revision, data => {data.status='stopping';data.reason=stagnant>=4?'未核实 · 多次尝试未取得新证据':'到达探索预算';data.report=render(data);});
      return;
    }
    const next = missions.update(id,current.revision,data=>{data.rounds++;});
    if (!next || next.state.status !== 'running') return;
    const prompt = JSON.stringify({ goal:state.goal,objective:state.objective && state.branches[state.objective],platform:state.platform,tag:state.tag,page:plannerPage(state.page),navigation:guidance(state),checks:state.checks.slice(-4),inputs:state.facts.filter(f=>f.action==='write').map(f=>f.value),
      saved:state.facts.filter(f=>f.action==='save' && f.verified).map(f=>f.object),
      reopened:state.reopened, readBack:state.facts.filter(f=>f.action==='read' && f.verified).map(f=>f.value),
      history:state.history.slice(-10),current:state.current,
      missing:state.current && missingObservations(state,state.current),
      verified:state.current && [...evidence(state,state.current).keys()],
      observations:state.observations?.filter(o=>o.branch===state.current).slice(-5).map(({route,fields,...o})=>o),scenarios:Object.entries(state.branches).map(([k,b])=>[b.name,b.status,b.needs,[...evidence(state,k).keys()],b.target,b.observations]),roundsLeft:28-state.rounds,
      secondsLeft:Math.floor((state.deadline-Date.now())/1000), feedback });
    const selected = state.current && !stagnant && !modelFailures ? fast : agent;
    const started = Date.now();
    const response = await selected.generate(prompt,{maxSteps:1,abortSignal:signal,modelSettings:{maxRetries:0,timeout:{totalMs:45_000}},
      providerOptions:{openai:{store:false}},tracingOptions:{hideInput:true,hideOutput:true}}).catch(error=>{
        signal.throwIfAborted();
        if (!/\b(?:408|429|50[0234])\b|timeout|no output|ECONNRESET/i.test(String(error))) throw error;
        return undefined;
      });
    const latest = missions.load(id);
    if (!latest || latest.state.status!=='running' || latest.state.pending) return;
    if (!missions.update(id,latest.revision,data=>{data.modelMs=(data.modelMs ?? 0)+Date.now()-started;})) return;
    if (!response?.text.trim()) {
      if (++modelFailures>2) {
        const failed=missions.load(id)!;
        missions.update(id,failed.revision,data=>{data.status='stopping';data.reason='未核实 · 模型连续未返回可用程序';});
        return;
      }
      const retry=missions.load(id)!;
      missions.update(id,retry.revision,data=>{data.history.push('模型未返回程序，保留现场重试');});
      await new Promise(resolve=>setTimeout(resolve,modelFailures*500));
      continue;
    }
    modelFailures=0;
    if (latest.state.page?.frame!==state.page.frame) {
      feedback='现场已变化，旧程序作废。请从新画面继续原目标。';
      continue;
    }
    const program = response.text.trim().replace(/^\x60{3}(?:javascript|js|typescript|ts)?\s*|\s*\x60{3}$/g,'');
    if (!code.tool.execute) throw Error('缺少可执行程序');
    startFrame=state.page.frame;
    discovered=[];
    running=true;
    calls=0;
    try {
      const result = await code.tool.execute({code:goalProgram(program,plannerPage(state.page),state.tag)},{abortSignal:signal});
      feedback=discovered.length ? '新发现可用能力，请评估并优先探索：'+discovered.join('、') : JSON.stringify(result).slice(0,1200);
      const now=missions.load(id)?.state;
      const refreshed = now?.page?.recovered && now.page.frame!==state.page.frame && !now.page.applied;
      const learned = now?.page?.items.some(c=>c.shape) && !state.page.items.some(c=>c.shape);
      stagnant = refreshed || learned ? 0 : now && progress(now)<=progress(state) ? stagnant+1 : 0;
      if (refreshed) feedback = '设备已恢复。上一条旧指令已作废，可依据当前帧重新定位并继续原目标。';
      const latestState = missions.load(id);
      if (latestState?.state.status==='running') missions.update(id,latestState.revision,data=>{data.stagnant=stagnant;});
    } catch {
      signal.throwIfAborted();
      const latest = missions.load(id);
      if (!latest || latest.state.pending || latest.state.status!=='running') return;
      feedback='本段程序未完成，请根据最新现场和已执行动作改写，保留原目标。';
      stagnant=progress(latest.state)>progress(state) ? 0 : stagnant+1;
      missions.update(id,latest.revision,data=>{data.stagnant=stagnant;});
    } finally {running=false;}
  }
}
