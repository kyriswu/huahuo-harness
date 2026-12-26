import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { once } from 'node:events';
import { boundedTerms, reply, type LogChat } from '../src/diagnostics/chat.ts';
import { plan } from '../src/diagnostics/planner.ts';
import { answer } from '../src/diagnostics/report.ts';
import { diagnosticServer, loadKeys } from '../src/diagnostics/server.ts';
import { Agent } from '@mastra/core/agent';

test('uses explicit diagnostic vocabulary, asks about ambiguous topics, and handles action requests', async () => {
  assert.deepEqual(await plan({question:'录音上传了为什么没有文字？',previous:'unknown',clues:['upload','transcription']}),
    {scenario:'transcription',focus:'cause'});
  assert.deepEqual(await plan({question:'帮我重试',previous:'transcription',clues:[]}),{scenario:'transcription',focus:'action'});
  assert.equal((await plan({question:'请查询生产环境',previous:'transcription',clues:[]})).focus,'action');
  assert.equal((await plan({question:'请分析',previous:'unknown',clues:['upload','document']})).scenario,'unknown');
  assert.equal((await plan({question:'文档打不开', previous:'upload',clues:[]})).scenario,'document');
});

test('the optional classifier sees only recognized words and no arbitrary content', async () => {
  const response = await plan({ question:'小张手机号13812345678话术最近变慢，sk-secret-value',previous:'unknown',clues:[] },
    async words => {
      assert.equal(words.join('').includes('小张'),false);
      assert.equal(words.join('').includes('138'),false);
      return {scenario:'unknown',focus:'status'};
    });
  assert.equal(response.scenario,'unknown');
});
test('answer makes no queue or compute root cause claim beyond the observed stage',()=>{
  const reply = answer({scenario:'transcription',focus:'cause',finding:'failed-compute-wait',resource:'linked-ready',
    clientIssue:'other-error',loki:'no-match',truncated:false});
  assert.match(reply.title,/等待转写/);
  assert.doesNotMatch(reply.customerReply,/GPU|显存不足|已修复/);
});

test('environment-specific HMAC protects the standalone routes and rejects replay', async t => {
  const key = 'local-test-signing-key-fixture-0123456789';
  const other = 'other-test-key-for-production-fixture-1234';
  assert.throws(()=>loadKeys({DIAGNOSTICS_TEST_SIGNING_KEY:key,DIAGNOSTICS_PRODUCTION_SIGNING_KEY:key}));
  const server = diagnosticServer({test:key,production:other});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  let path = '/v1/diagnostics/plan';
  let body = JSON.stringify({question:'文档解析',previous:'unknown',clues:[]});
  function signed(env:string,nonce=randomBytes(16).toString('hex')) {
    const timestamp=String(Date.now()), digest=createHash('sha256').update(body).digest('hex');
    return {'Content-Type':'application/json','x-diagnostics-environment':env,'x-diagnostics-timestamp':timestamp,
      'x-diagnostics-nonce':nonce,'x-diagnostics-signature':createHmac('sha256',key)
        .update(['POST',path,env,timestamp,nonce,digest].join('\n')).digest('hex')};
  }
  const headers=signed('test');
  assert.equal((await fetch(origin+path,{method:'POST',headers,body})).status,200);
  assert.equal((await fetch(origin+path,{method:'POST',headers,body})).status,429);
  assert.equal((await fetch(origin+path,{method:'POST',headers:signed('production'),body})).status,401);
  assert.equal((await fetch(origin+path,{method:'POST',headers:signed('test'),body:body.replace('文档解析','录音上传')})).status,401);
  assert.equal((await fetch(origin+'/api/harness/v1/batches',{method:'POST',headers:signed('test'),body})).status,404);
  path = '/v1/diagnostics/evidence';
  body = JSON.stringify({rows:[{ref:1,location:'第 2 行'}],code:'return {metrics:{n:rows.length},refs:[1]}'});
  const response = await fetch(origin+path,{method:'POST',headers:signed('test'),body});
  assert.equal(response.status,200);
  assert.deepEqual(JSON.parse((await response.json()).result).metrics,{n:1});
  assert.equal((await fetch(origin+path,{method:'POST',headers:signed('production'),body})).status,401);
});

test('answers arbitrary log questions and follow-ups without requesting a selection or more input', async () => {
  const signal = AbortSignal.timeout(2000);
  const input = { question: '然后又连上了吗', history: [{ question: '蓝牙几点断开的', answer: '10 点。' }],
    facts: ['10:00 ble.disconnect', '10:01 ble.connected'] };
  const model: LogChat = { search: async () => ({ groups: [] }), answer: async seen => {
    assert.deepEqual(seen, input);
    return { answer: '10:01 重新连上了。', evidence: [1] };
  } };
  assert.deepEqual(await reply(input, model, signal), { answer: '10:01 重新连上了。' });
  for (const bad of [{ answer: '你用哪种手机？', evidence: [0] }, { answer: '请补充设备型号。', evidence: [0] },
    { answer: '电池没电了。', evidence: [] }, { answer: '硬件损坏。', evidence: [83] }]) {
    assert.deepEqual(await reply(input, { ...model, answer: async () => bad }, signal), { answer: '现有记录里查不到。' });
  }
  assert.match((await reply(input, undefined, signal)).answer, /当前不可用/);
  assert.deepEqual(await reply({ ...input, facts: [] }, model, signal), { answer: '现有记录里查不到。' });
});

test('additional model synonyms are bounded without losing the search concepts', () => {
  const groups = boundedTerms({groups:[[' ', '蓝牙','bluetooth','蓝牙'],Array.from({length:14},(_,i)=>'keyword'+i)]}).groups;
  assert.deepEqual(groups[0],['蓝牙','bluetooth']); assert.equal(groups[1]?.length,8);
});

test('validates investigator tools and screenshot requests independently of the legacy chat protocol',async()=>{
  const {investigationInput,imageInput}=await import('../src/diagnostics/investigation.ts');
  const valid={question:'帮我查',materials:['1 截图'],history:[],steps:[],finishOnly:false};
  assert.ok(investigationInput.safeParse(valid).success);
  assert.ok(!investigationInput.safeParse({...valid,databaseUrl:'external'}).success);
  assert.ok(!imageInput.safeParse({mime:'image/svg+xml',data:'0'.repeat(40)}).success);
});

test('investigator supplies optional search defaults and continues verified read-only leads',async t=>{
  const {configuredInvestigator}=await import('../src/diagnostics/investigation.ts');
  const investigator=configuredInvestigator({HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini',
    HARNESS_PLANNER_MODEL:'openai/gpt-4o',OPENAI_API_KEY:'local-fixture'})!;
  const search={repo:'app',term:'disconnect',pathPrefix:'',offset:0};
  const read={repo:'app',path:'lib/controller.dart',line:240};
  let candidate=false;
  const generated:string[]=[];
  t.mock.method(Agent.prototype,'generate',async function(this:Agent){
    generated.push(this.id);
    if(this.id==='diagnostics-next-reads') return {text:JSON.stringify({calls:[
      {tool:'searchCode',args:search},
      {tool:'readCode',args:read},
      {tool:'writeCode',args:{path:'lib/controller.dart',content:'changed'}},
    ]}),toolCalls:[]};
    if(candidate) return {text:'暂时不能确认断开后的行为。',toolCalls:[]};
    return {text:'',toolCalls:[{payload:{toolName:'searchCode',args:{repo:'app',term:'disconnect'}}}]};
  });
  const input={question:'断开后会重连吗？',history:[],materials:[],steps:[],finishOnly:false};
  assert.deepEqual(await investigator.step(input,AbortSignal.timeout(3000)),{calls:[{tool:'searchCode',args:search}]});
  candidate=true;
  const next={...input,steps:[{tool:'searchCode',input:JSON.stringify(search),result:'lib/controller.dart:240'}]};
  assert.deepEqual(await investigator.step(next,AbortSignal.timeout(3000)),{calls:[{tool:'readCode',args:read}]});
  assert.deepEqual(generated,['diagnostics-investigator','diagnostics-investigator','diagnostics-next-reads']);
});

test('returns a visible log hint only for a caller requesting it',async t=>{
  const {configuredInvestigator}=await import('../src/diagnostics/investigation.ts');
  const model=configuredInvestigator({HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini',OPENAI_API_KEY:'local-fixture'})!;
  const input={mime:'image/png' as const,data:Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(32)]).toString('base64')};
  let hint={idPrefix:'abcdef12',date:'2026-12-22'};
  t.mock.method(Agent.prototype,'generate',async function(this:Agent){
    return {text:this.id==='diagnostics-image-log-reader'?JSON.stringify({observation:'HTTP 400',logHint:hint}):'HTTP 400'};
  });
  const signal=AbortSignal.timeout(3000);
  assert.deepEqual(await model.image(input,signal),{observation:'HTTP 400'});
  assert.deepEqual(await model.image({...input,includeLogHint:true},signal),{observation:'HTTP 400',logHint:hint});
  hint={...hint,idPrefix:'abc'};
  assert.deepEqual(await model.image({...input,includeLogHint:true},signal),{observation:'HTTP 400'});
});

test('enables graph tools only for a graph-capable client and allows ordinary replies',async t=>{
  const {configuredInvestigator}=await import('../src/diagnostics/investigation.ts');
  const agent=configuredInvestigator({HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini',OPENAI_API_KEY:'local-fixture'})!;
  const input={question:'看看语音服务怎么启动',history:[],materials:[],steps:[],finishOnly:false};
  t.mock.method(Agent.prototype,'generate',async function(this:Agent){
    if(this.id==='diagnostics-graph-investigator')
      return {text:'',toolCalls:[{payload:{toolName:'exploreCode',args:{repo:'funasr',symbol:'start'}}}]};
    return {text:'你好！',toolCalls:[]};
  });
  assert.deepEqual(await agent.step({...input,codeGraph:true},AbortSignal.timeout(3000)),{
    calls:[{tool:'exploreCode',args:{repo:'funasr',symbol:'start',pathPrefix:'',direction:'both',snapshot:'latest'}}],
  });
  assert.deepEqual(await agent.step({...input,question:'你好'},AbortSignal.timeout(3000)),{answer:'你好！'});
});

test('lets a runtime-capable Admin investigate node load without an attachment', async t => {
  const { configuredInvestigator } = await import('../src/diagnostics/investigation.ts');
  const agent = configuredInvestigator({ HARNESS_UTILITY_MODEL: 'openai/gpt-4o-mini', OPENAI_API_KEY: 'local-fixture' })!;
  const input = { question: '为什么服务器刚才负载升高', history: [], materials: [], steps: [], finishOnly: false };
  const args = { topic: 'nodes', minutes: 20, node: 'node-01' };
  t.mock.method(Agent.prototype, 'generate', async function (this: Agent) {
    const calls = [{ payload: { toolName: 'readRuntime', args } }];
    return { text: '现有信息还不能确定原因。', toolCalls: calls };
  });
  assert.deepEqual(await agent.step({ ...input, codeGraph: true, runtimeTools: true }, AbortSignal.timeout(3000)),
    { calls: [{ tool: 'readRuntime', args }] });
  assert.deepEqual(await agent.step(input, AbortSignal.timeout(3000)), { answer: '现有信息还不能确定原因。' });
});

test('final answers can include a short, shareable flow for a visual-capable caller',async t=>{
  const {configuredInvestigator}=await import('../src/diagnostics/investigation.ts');
  const agent=configuredInvestigator({HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini',OPENAI_API_KEY:'local-fixture'})!;
  const flow=['提交链接','检查必填信息','请求被拒'];
  t.mock.method(Agent.prototype,'generate',async function(this:Agent){
    const answer='提交时少了服务器要求的内容来源，链接还没有开始处理。';
    return {toolCalls:[],text:this.id==='diagnostics-conclusion-visual'?JSON.stringify({answer,flow}):answer};
  });
  const input={question:'为什么导入失败',history:[],materials:[],steps:[],finishOnly:true};
  assert.deepEqual(await agent.step({...input,visualAnswer:true},AbortSignal.timeout(3000)),{
    answer:'提交时少了服务器要求的内容来源，链接还没有开始处理。',flow,
  });
  assert.deepEqual(await agent.step(input,AbortSignal.timeout(3000)),{answer:'提交时少了服务器要求的内容来源，链接还没有开始处理。'});
});

test('Code Mode returns only verified references and bounded numeric results', async () => {
  const { analyzeEvidence } = await import('../src/diagnostics/evidence.ts');
  const rows = [
    {ref:1,location:'第 2 行',timestampMs:5000,level:'error'},
    {ref:2,location:'第 3 行',timestampMs:1000,level:'error'},
  ];
  const signal = AbortSignal.timeout(5000);
  const code = 'const sorted = rows.sort((a,b)=>a.timestampMs-b.timestampMs); ' +
    'return {metrics:{elapsed:sorted[1].timestampMs-sorted[0].timestampMs},refs:[sorted[0].ref]}';
  assert.deepEqual(JSON.parse(await analyzeEvidence({rows,code},signal)), {
    metrics:{elapsed:4000}, evidence:[rows[1]],
  });
  const related = rows.map(row => ({ ...row, trace: 1 }));
  const partial = await analyzeEvidence({rows: related, code:'return {metrics:{n:1},refs:[1]}'},signal);
  assert.deepEqual(JSON.parse(partial).evidence, related);
  for (const invalid of [
    'return {metrics:{n:1},refs:[3]}',
    'return {metrics:{n:NaN},refs:[1]}',
    'return {metrics:{n:1},refs:[1],evidence:[]}',
    'return {metrics:{code:"invented"},refs:[1]}',
    'await external_readEvidence({}); return {metrics:{n:1},refs:[1]}',
    'return {metrics:{n:process.pid},refs:[1]}',
    'while (true) {}',
  ]) {
    assert.match(await analyzeEvidence({rows,code:invalid},signal), /计算未完成/);
  }
});

test('starts a recording timeline with Code Mode on a single log and keeps the actual event gaps', async () => {
  const { configuredInvestigator } = await import('../src/diagnostics/investigation.ts');
  const { analyzeEvidence } = await import('../src/diagnostics/evidence.ts');
  const agent = configuredInvestigator({ HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini', OPENAI_API_KEY:'local-fixture' })!;
  const signal = AbortSignal.timeout(5000);
  const decision = await agent.step({
    question:'这条录音卡在哪一步？', materials:['1 日志附件 test.jsonl'], evidenceTools:true,
    steps:[], history:[], finishOnly:false,
  }, signal);
  assert.ok('calls' in decision);
  const call = decision.calls[0]!;
  assert.equal(call.tool, 'analyzeEvidence');
  const rows = [
    {ref:1,location:'第 2 行',trace:1,timestampMs:5000},
    {ref:2,location:'第 3 行',timestampMs:3000},
    {ref:3,location:'第 4 行',trace:1,timestampMs:1000},
  ];
  const result = JSON.parse(await analyzeEvidence({rows, code:String(call.args.code)},signal));
  assert.equal(result.metrics.gapMs_3_1,4000);
  assert.deepEqual(result.evidence,[rows[2],rows[0]]);
});

test('follows a recording timeline with scoped task, service and queue checks', async t => {
  const {configuredInvestigator} = await import('../src/diagnostics/investigation.ts');
  const agent = configuredInvestigator({HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini', OPENAI_API_KEY:'local-fixture'})!;
  const signal = AbortSignal.timeout(5000);
  const input = {
    question:'这条录音为什么卡在转写？', history:[], materials:['1 登记日志 logs.zip'],
    steps:[], evidenceTools:true, runtimeTools:true, finishOnly:false,
  };
  const first = await agent.step(input,signal);
  assert.ok('calls' in first);
  const result = '附件 1 2 条事件。\n' + JSON.stringify({metrics:{total:2},evidence:[
    {result:'queued',timestampMs:Date.parse('2026-12-25T08:00:00Z')},
    {level:'error',timestampMs:Date.parse('2026-12-25T08:05:00Z')},
  ]});
  const steps = [{tool:'analyzeEvidence',input:JSON.stringify(first.calls[0]!.args),result}];
  const next = await agent.step({...input,steps},signal);
  assert.ok('calls' in next);
  assert.deepEqual(next.calls.map(c=>c.tool),['readBusiness','readServiceLogs','readRuntime']);
  assert.deepEqual(next.calls[2]!.args,{topic:'queues',at:'2026-12-25T08:00:00.000Z',minutes:30});
  const local = await agent.step({...input,steps,materials:['1 日志附件 local.jsonl']},signal);
  assert.ok('calls' in local);
  assert.deepEqual(local.calls.map(c=>c.args.topic),['queues','dependencies']);
  t.mock.method(Agent.prototype,'generate', async () => ({text:'只看附件。',toolCalls:[]}));
  const restricted = await agent.step({...input,steps,question:'只看这份附件，录音卡在哪一步？'},signal);
  assert.deepEqual(restricted,{answer:'只看附件。'});
});

test('visual conclusions distinguish file lines, request order and order within a request type', async t => {
  const { configuredInvestigator } = await import('../src/diagnostics/investigation.ts');
  const { requestPositions } = await import('../src/diagnostics/visual-answer.ts');
  const agent = configuredInvestigator({ HARNESS_UTILITY_MODEL: 'openai/gpt-4o-mini', OPENAI_API_KEY: 'local-fixture' })!;
  const rows = [
    { ref: 3, location: '分段 1 第 7 行', type: 'recording-status', durationMs: 454, httpStatus: 200, timestampMs: 300 },
    { ref: 1, location: '分段 1 第 2 行', type: 'audio-list', durationMs: 270, httpStatus: 200, timestampMs: 100 },
    { ref: 2, location: '分段 1 第 4 行', type: 'recording-status', durationMs: 240, httpStatus: 200, timestampMs: 200 },
  ];
  const step = (evidence: object[]) => ({
    tool: 'analyzeEvidence', input: '{}',
    result: '附件 1 3 条事件。location 是原始文件行号，包含表头及空行。覆盖附件全部可读事件。\n' +
      JSON.stringify({ metrics: { total: 99 }, evidence }),
  });
  assert.deepEqual(requestPositions([step(rows.slice(0, 2))]), []);
  assert.deepEqual(requestPositions([step([{ ...rows[0], count: 2 }, ...rows.slice(1)])]), []);
  const signal = AbortSignal.timeout(5000);
  t.mock.method(Agent.prototype, 'generate', async function (this: Agent, prompt: string) {
    const { requestPositions } = JSON.parse(prompt);
    assert.deepEqual(requestPositions[0].counts, { 'audio-list': 1, 'recording-status': 2 });
    assert.deepEqual(requestPositions[0].ordered[2], {
      location: '分段 1 第 7 行', type: 'recording-status', durationMs: 454, requestNumber: 3, typeNumber: 2,
    });
    return { toolCalls: [], text: JSON.stringify({ answer: '第 7 行耗时 454 毫秒，是第 3 次请求、第 2 次状态查询。' }) };
  });
  const input = {
    question: '画出耗时柱状图，最慢的是第几次状态查询？', history: [], materials: ['1 日志附件 log.jsonl'],
    steps: [step(rows), step(rows.slice(1))], finishOnly: true, visualAnswer: true,
  };
  const draft = await agent.step({ ...input, question: '只看附件，哪次请求耗时最长？', finishOnly: false }, signal);
  assert.ok('answer' in draft);
  assert.deepEqual(await agent.step(input, signal), { answer: '第 7 行耗时 454 毫秒，是第 3 次请求、第 2 次状态查询。' });
});
