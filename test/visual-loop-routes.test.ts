import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { createCaseSupervisor, setCaseSupervisor } from '../src/cloud/case-supervisor.js';
import { getCaseAgentMemory } from '../src/cloud/agent-runtime.js';
import { fakeSupervisorModel } from './case-supervisor-fixture.js';
import { Agent } from '@mastra/core/agent';
import { createHonoServer } from '@mastra/deployer/server';
import { mastra } from '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, recoveryPolicySchema, visualRequestSchema } from '../src/shared/protocol.js';

test('authenticated visual rounds use fresh images, bounded case memory and only approved actions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-visual-loop-'));
  const operator = 'o'.repeat(32), runner = 'r'.repeat(32), nodeId = 'test-mac';
  const device = 'a'.repeat(64);
  const env = {
    HARNESS_PROJECT_ROOT: dir, HARNESS_DB_PATH: join(dir, 'cloud.sqlite'), HARNESS_REPORT_DIR: join(dir, 'reports'),
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_NODE_ID: nodeId, HARNESS_RUNNER_TOKEN: runner, HARNESS_RUNNER_NODES: '',
    HARNESS_VISION_MODEL: 'openai/test-model', HARNESS_VISION_RECOVERY: '1', OPENAI_API_KEY: 'not-a-real-key',
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key,value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  });
  const app = await createHonoServer(mastra, { tools: {}, browserStream: false });
  const post = (path: string, data: object, token = operator) => app.request('http://localhost' + apiPrefix + path, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(data),
  });
  const run = (path: string, data: object) => post('/runner/' + path, { protocolVersion: 1, nodeId, ...data }, runner);
  const steps = ['verified','target','legacy','changed','unsafe','provider','working','fork','overlap','phoneEpisode'].map(id => ({ id, action: 'assertText', expectedText: id === 'target' ? '我的录音' : '13400001234', target: { using: 'id', value: id } }));
  assert.equal((await run('heartbeat', { devices: [{ id: device, hardwareHash: device, connectionId: 'test-phone', platform: 'android',
    model: 'Phone', connection: 'connected', readiness: 'ready' }] })).status, 200);
  assert.equal((await post('/batches', { batchId: 'loop-demo', deviceId: device, platform: 'android', appId: 'com.example.test', title: 'Recovery',
    cases: [{ caseId: 'a', steps, recovery:{ maxAttempts: 2, navigationLabels: ['录音列表'] } }] })).status, 202);
  const assignment = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [device] })).json()).assignment);
  const lease = { runId: assignment.job.runId, leaseToken: assignment.leaseToken };
  const png = (frame: number) => Buffer.from([137,80,78,71,13,10,26,10,frame]).toString('base64');
  const base = { ...lease, stepId: 'target', kind: 'missing-target', screenshot: png(1) };
  let decision = 'wait', reason = '测试判断', label: string | null = null;
  let alternative: { decision:string; label:string|null } | undefined;
  let modelUnavailable = false;
  let whileThinking: (() => Promise<void>) | undefined;
  const calls: { prompt: string; image: string }[] = [];
  const generate = Agent.prototype.generate;
  t.mock.method(Agent.prototype, 'generate', async function(this: Agent, messages: {content: [{text:string},{image:string}]}[], ...options: unknown[]) {
    if (this.id !== 'huahuo-visual-recovery') return Reflect.apply(generate,this,[messages,...options]);
    calls.push({ prompt: messages[0].content[0].text, image: messages[0].content[1].image });
    if (modelUnavailable) throw new Error('fixture rate limit');
    await whileThinking?.();
    return { object: { decision, reason, label, ...(alternative ? {alternative} : {}) } };
  });
  const assess = async (options: object) => (await (await run('vision', { ...base, ...options })).json()).assessment;
  assert.equal((await run('events', { ...lease, event: { kind:'step', stepId:'verified', sequence:1, message:'fixture checked' } })).status,200);
  assert.equal(calls.length,0);
  const firstWait = await assess({ round: 1 });
  assert.equal(firstWait.decision, 'wait');
  assert.equal(firstWait.recheckIfUnchanged, undefined);
  assert.match(JSON.parse(calls[0].prompt).caseNotes.workingMemory, /步骤 1/);
  const replayedWait = await assess({ round: 1, resume: true }); // lost response to this exact observation
  assert.equal(replayedWait.decision, 'wait');
  assert.equal(replayedWait.recheckIfUnchanged, true);
  assert.equal((await run('vision', { ...base, round: 1, resume: true, screenshot: png(3) })).status, 409);
  assert.equal(calls.length, 1);
  decision = 'navigate'; label = '录音列表';
  assert.deepEqual(await assess({ round: 2, previousOutcome: 'target-still-missing', navigationLabels: ['录音列表'], screenshot: png(2) }),
    { decision: 'navigate', targetText: '录音列表', reason: '测试判断' });
  const prompt = JSON.parse(calls[1].prompt);
  assert.equal(prompt.caseContext.runId, assignment.job.runId);
  assert.equal(prompt.step.expectedText, '我的录音');
  assert.equal(prompt.caseContext.visualTurns[0].decision, 'wait');
  assert.equal(prompt.caseContext.visualTurns[0].outcome, 'target-still-missing');
  assert.equal(calls[1].image, 'data:image/png;base64,' + png(2));
  assert.ok(!calls[1].prompt.includes(png(1)));
  assert.equal((await assess({ round: 3, previousOutcome: 'screen-changed' })).decision, 'report');
  assert.equal(calls.length, 2);
  assert.equal((await assess({ stepId: 'legacy' })).decision, 'report'); // old clients never receive navigate.
  label = '作品列表';
  assert.equal((await assess({ stepId: 'unsafe', round:1, navigationLabels:['作品列表'] })).decision, 'report');
  assert.deepEqual(JSON.parse(calls.at(-1)!.prompt).navigationSources, { namedEntrances: [], observedTabCount: 0 });
  assert.ok(!calls.at(-1)!.prompt.includes('13400001234'));
  modelUnavailable = true;
  const crashedBeforeSending = { ...base, stepId: 'provider', round: 1, resume: true };
  assert.equal((await run('vision', crashedBeforeSending)).status, 503);
  modelUnavailable = false;
  decision = 'wait'; label = null;
  assert.equal((await (await run('vision', crashedBeforeSending)).json()).assessment.decision, 'wait');
  const inFlight = { ...base, stepId: 'working', round: 1 };
  whileThinking = async () => {
    assert.equal((await run('vision', { ...inFlight, resume: true })).status, 425);
    assert.equal((await run('vision', { ...inFlight, screenshot: png(4), resume: true })).status, 409);
  };
  assert.equal((await (await run('vision', inFlight)).json()).assessment.decision, 'wait');
  whileThinking = async () => { assert.equal((await run('events', { ...lease, event: {
    kind:'step', stepId:'changed', sequence:2, message:'observed independently',
  } })).status,200); };
  const stale = await run('vision', {...base,stepId:'changed',round:1});
  assert.equal(stale.status, 409);
  const n = calls.length;
  assert.equal((await run('vision', {...base,stepId:'changed',round:2,previousOutcome:'screen-changed'})).status, 409);
  assert.equal(n,calls.length);

  // Drive the production vision route into a genuine two-option fork. Only
  // the model transport is local; Mastra executes the durable tool for real.
  whileThinking = undefined;
  let supervisorCalls = 0;
  const path = join(dir, 'fixture-supervisor.sqlite');
  const supervisor = createCaseSupervisor({dbPath:path, model:fakeSupervisorModel(() => { supervisorCalls++; })});
  const durableStorage = new LibSQLStore({id:'fixture-fork',url:'file:'+path});
  const host = new Mastra({agents:{caseSupervisor:supervisor.agent},storage:durableStorage,
    recovery:{durableAgents:'auto'},logger:false});
  setCaseSupervisor(supervisor);
  const inspect = new DatabaseSync(path);
  try {
    const roundOne = { stepId:'fork', round:1 };
    assert.equal((await assess(roundOne)).decision, 'wait');
    assert.equal(supervisorCalls,0);
    alternative = { decision:'navigate', label:'录音列表' };
    const fork = { stepId:'fork', round:2, previousOutcome:'target-still-missing', screenshot:png(12), navigationLabels:['录音列表'] };
    const choice = await assess(fork);
    assert.equal(choice.decision,'navigate');
    assert.equal(choice.targetText,'录音列表');
    assert.equal(supervisorCalls,1);
    const receipt = inspect.prepare('SELECT key,choice FROM harness_supervisor_receipts').get();
    assert.match(String(receipt?.key),/^[0-9a-f]{64}$/);
    assert.equal(receipt?.choice,'alternative');
    // The durable host uses its own SQLite file. Raw business text, the
    // current screenshot and device identity belong to the transient observer.
    const stored = inspect.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
      .filter(({name}) => /^[a-zA-Z0-9_]+$/.test(String(name)))
      .flatMap(({name}) => inspect.prepare('SELECT * FROM "' + name + '"').all())
      .flatMap(row => Object.values(row).filter(value => typeof value === 'string')).join('\n');
    for (const secret of [lease.runId, lease.leaseToken, fork.screenshot, '录音列表', '13400001234', '测试判断']) {
      assert.equal(stored.includes(secret),false,secret);
    }
    assert.equal((await assess({...fork,resume:true})).decision,'navigate');
    assert.equal(supervisorCalls,1);
    assert.equal((await run('vision',{...base,...fork,screenshot:png(13)})).status,409);
    assert.equal(supervisorCalls,1);
  } finally {
    await getCaseAgentMemory().settled();
    setCaseSupervisor(undefined);
    inspect.close();
    await host.shutdown();
    await durableStorage.close();
    supervisor.close();
  }

  const endpoint = '/runs/' + lease.runId + '/observations';
  const observation = { turnId: '505337c9-72cb-446d-a633-169de87e8201', note: '我刚才自己打开了录音列表。' };
  let received: number | undefined;
  whileThinking = async () => {
    const response = await post(endpoint, observation);
    assert.equal(response.status, 200);
    received = (await response.json()).seq;
  };
  decision = 'navigate'; label = '录音列表'; alternative = undefined;
  const proposed = { stepId: 'overlap', round: 1, screenshot: png(13), navigationLabels: ['录音列表'] };
  const superseded = await assess(proposed);
  assert.equal(superseded.decision, 'wait');
  assert.equal(superseded.recheckIfUnchanged, true);
  assert.ok(received);
  whileThinking = undefined;
  const recoveredWait = await assess({ ...proposed, resume: true });
  assert.equal(recoveredWait.decision, 'wait');
  assert.equal(recoveredWait.recheckIfUnchanged, true);
  assert.equal((await (await post(endpoint, observation)).json()).seq, received);
  assert.equal((await post(endpoint, { ...observation, note: '另一份内容' })).status, 409);
  assert.equal((await post(endpoint, observation, runner)).status, 401);
  const reconsidered = await assess({ ...proposed, round: 2, previousOutcome: 'target-still-missing' });
  assert.equal(reconsidered.decision, 'navigate');
  assert.deepEqual(JSON.parse(calls.at(-1)!.prompt).operatorObservations, [observation.note]);
  const readRun = await app.request('http://localhost' + apiPrefix + '/runs/' + lease.runId, {headers:{authorization:'Bearer '+operator}});
  assert.deepEqual((await readRun.json()).run.observations.map((o: {note: string}) => o.note), [observation.note]);
  const screen = (lock: 'locked' | 'unlocked', observedAt: number) => ({
    display: 'on', lock, keepAwake: 'inactive', observedAt,
  });
  const timestamp = Date.now();
  const seen = screen('unlocked', timestamp);
  const phone = { id:device, hardwareHash:device, connectionId:'test-phone',platform:'android',model:'Phone',connection:'connected',readiness:'ready' };
  assert.equal((await run('heartbeat', { devices:[{...phone,screen:seen}] })).status, 200);
  const retry = { stepId:'phoneEpisode', round:1, screenshot:png(15), navigationLabels:['录音列表'] };
  decision='navigate'; label='录音列表'; alternative=undefined;
  assert.equal((await assess(retry)).decision, 'navigate');
  const previousCalls = calls.length;
  assert.equal((await run('heartbeat', { devices:[{...phone,screen:screen('unlocked',timestamp+1)}] })).status, 200);
  assert.equal((await assess({...retry,resume:true})).decision, 'navigate', 'same state heartbeat must preserve the prior decision');
  for (const [i, lock] of (['locked','unlocked'] as const).entries()) {
    assert.equal((await run('device-screen',{hardwareHash:device,connectionId:'test-phone',screen:screen(lock,timestamp+i+2)})).status, 200);
  }
  assert.equal((await assess({...retry,resume:true})).decision, 'wait', 'the original screen and turn cannot replay navigation after a lock cycle');
  assert.equal(calls.length, previousCalls, 'no extra model calls or visual turns for a duplicate');
  assert.equal((await run('result', {...lease,result:{verdict:'blocked',message:'fixture end'}})).status, 200);
  assert.equal((await post(endpoint, {...observation,turnId:'165337c9-72cb-446d-a633-169de87e8202'})).status, 409);

  // Replay the original provider response through the real visual-turn and handoff routes.
  const pairingSteps = ['status', 'model'].map(id => ({ id, action: 'assertText',
    target: { using: 'id', value: id }, expectedText: id === 'status' ? '03 号硬件已连接' : 'H3' }));
  assert.equal((await post('/batches', { batchId: 'pair-replay', deviceId: device, platform: 'android', appId: 'com.example.test',
    title: '检查配对后的型号', cases: [{ caseId: 'fixture', steps: pairingSteps }] })).status, 202);
  const pair = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [device], supportsHandoff: true })).json()).assignment);
  const pairLease = { runId: pair.job.runId, leaseToken: pair.leaseToken };
  const view = (stepId: string) => ({ ...pairLease, stepId, kind: 'missing-target', round: 1, screenshot: png(17) });
  const request = (stepId: string, mode: 'open' | 'observe') => run('handoff', { ...pairLease, stepId, mode, challenge: 'pairing-button' });

  decision = 'report'; label = null; reason = '请测试员按一下硬件配对键';
  assert.equal((await (await run('vision', view('status'))).json()).assessment.disposition, 'pairing-button');
  const first = (await (await request('status', 'open')).json()).handoff;
  assert.equal(first.state, 'waiting');
  assert.equal((await (await request('status', 'open')).json()).handoff.requestId, first.requestId);
  assert.equal((await (await request('status', 'observe')).json()).handoff.state, 'completed');
  assert.equal((await run('events', { ...pairLease, event: { kind: 'step', stepId: 'status', sequence: 1, message: '已核对连接状态' } })).status, 200);

  decision = 'review'; reason = '证据不足，现场没有可执行的动作';
  assert.equal((await (await run('vision', view('model'))).json()).assessment.disposition, 'needs-review');
  assert.equal((await request('model', 'open')).status, 412);
  assert.equal((await run('result', { ...pairLease, result: { verdict: 'inconclusive', stepId: 'model', message: reason } })).status, 200);
  const summary = await app.request('http://localhost' + apiPrefix + '/runs/' + pair.job.runId, {headers:{authorization:'Bearer '+operator}});
  const { run: finished } = await summary.json();
  assert.equal(finished.humanRequests, 1);
  assert.equal(finished.result.verdict, 'inconclusive');
});

test('only a bounded sequence with explicit read-only navigation is accepted', () => {
  assert.equal(recoveryPolicySchema.parse({}).maxAttempts, 3);
  assert.equal(recoveryPolicySchema.parse({maxAttempts:0}).maxAttempts, 0);
  for (const label of ['提交设置','删除记录','发验证码','Pay Details','123456','个人中心\n']) {
    assert.equal(recoveryPolicySchema.safeParse({navigationLabels:[label]}).success,false,label);
  }
  const base = { protocolVersion:1, nodeId:'mac',runId:'run',leaseToken:'6e20a737-9ac9-410a-805f-248247904134',stepId:'step',
    kind:'missing-target',screenshot:'aGVsbG8=' };
  for (const input of [{round:4}, {round:2}, {round:1,previousOutcome:'screen-changed'}, {navigationLabels:['返回']}]) {
    assert.equal(visualRequestSchema.safeParse({...base,...input}).success,false);
  }
});
