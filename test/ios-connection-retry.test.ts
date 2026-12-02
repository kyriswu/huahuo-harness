import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { summarizeExecutions } from '../src/cloud/execution-summary.js';
import { HarnessStore } from '../src/cloud/store.js';
import { jobSchema, type DeviceReport } from '../src/shared/protocol.js';

const iphone = 'b'.repeat(64), other = 'c'.repeat(64), node = 'mac';
const message74 = 'the installed WebDriverAgent did not become ready: XCTest 与 Xcode 的控制会话未能建立（退出码 74）。';
function fixture(t: TestContext) {
  let now = 18_000;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const report = (id: string): DeviceReport => ({id, hardwareHash: id, platform:'ios', model:'iPhone 11', connectionId:id, connection:'connected', readiness:'ready'});
  const heartbeat = (delta: Partial<DeviceReport> = {}) => store.heartbeat(node, [{...report(iphone), ...delta}, report(other)]);
  heartbeat();
  const guide = (device = iphone) => store.listDevices(device, undefined, true)[0]?.testConnection;
  const run = (id: string, device = iphone, message = message74, passed = false, openDiagnostic = false) => {
    now++;
    store.enqueue(jobSchema.parse({runId:id, platform:'ios', deviceId:device, appId:'com.example.huahuo',caseId:'home',caseVersion:'3',policyVersion:'1',
      steps:[{id:'business', action:'tap', target:{using:'id',value:'sensitive'}, after:{using:'id',value:'changed'}}],recovery:{}}));
    const lease = store.claim(node,[device])!;
    if (openDiagnostic) assert(store.appendEvent(node,id,lease.leaseToken,{ sequence:1, stepId:'business', kind:'warning',
      message:'Runner 未能建立自动化会话。', diagnostic:{component:'runner',code:'session-open-failed',stage:'open',observedAt:now} }));
    assert(store.complete(node,id,lease.leaseToken,{ verdict: passed ? 'passed':'blocked',message}));
  };
  return {store, guide, run, heartbeat, lock: () => heartbeat({ screen:{ display:'on',lock:'locked',passcodeRequired:true,keepAwake:'unsupported',observedAt:now }})};
}

test('latest real iOS 74 gives a device-bound read-only retry, respects latest state and deduplicates across submissions', t => {
  const {store,guide,run,heartbeat,lock} = fixture(t);
  run('older-74');
  run('not-xctest',iphone,'业务页面上出现了退出码 74');
  assert.equal(guide(), undefined);
  assert.throws(() => store.retryIosTestConnection(iphone,'older-74','current'));
  run('source');
  assert.equal(guide()?.state, 'ready');
  assert.equal(guide(other), undefined);
  assert.throws(() => store.retryIosTestConnection(other,'source','current'));
  lock();
  assert.equal(guide()?.state,'unlock');
  assert.throws(() => store.retryIosTestConnection(iphone,'source','current'),/解锁/);
  heartbeat({connection:'offline'});
  assert.equal(guide()?.state,'offline');
  assert.throws(() => store.retryIosTestConnection(iphone,'source','current'),/连接/);
  heartbeat({readiness:'unverified'});
  assert.equal(guide()?.state,'prepare');
  assert.throws(() => store.retryIosTestConnection(iphone,'source','current'),/准备/);
  heartbeat();
  const submitted = store.retryIosTestConnection(iphone,'source','current');
  assert.equal(guide()?.state,'pending');
  assert.deepEqual(store.retryIosTestConnection(iphone,'source','usb'),submitted);
  const claim = store.claim(node,[iphone])!;
  assert.equal(claim.job.appId,'com.example.huahuo');
  assert.equal(claim.job.runId,submitted.runId);
  assert.equal(claim.job.deviceId,iphone);
  assert.equal(claim.job.steps.length,1);
  assert.equal(claim.job.steps[0].action,'assertVisible');
  assert.equal(claim.job.steps[0].target?.value,'XCUIElementTypeWindow');
  assert.equal(claim.job.apkId,undefined); assert.equal(claim.job.versionConfig,undefined);
  assert.equal(claim.job.recovery.maxAttempts,0); assert.equal(claim.job.recovery.reactivate,false);
  assert.equal(store.claim(node,[iphone]),null);
  assert(store.appendEvent(node,claim.job.runId,claim.leaseToken,{sequence:1,stepId:'read-window',kind:'step',message:'Read window',transport:'wifi'}));
  assert(store.complete(node,claim.job.runId,claim.leaseToken,{verdict:'passed',message:'Read window'}));
  assert.equal(guide(),undefined);
  assert.throws(() => store.retryIosTestConnection(iphone,'source','current'));
});

test('only a verified wired window permits a separate wireless comparison, which needs its own evidence', t => {
  const {store,guide,run} = fixture(t);
  run('source');
  let source = 'source';
  const probe = (mode:'current'|'usb'|'wifi', transport?:'wired'|'wifi'|'legacy') => {
    const id = store.retryIosTestConnection(iphone,source,mode).runId;
    const lease = store.claim(node,[iphone])!;
    if (transport) assert(store.appendEvent(node,id,lease.leaseToken,{kind:'step',sequence:1,stepId:'read-window',message:'Window read',...(transport === 'legacy' ? {} : {transport})}));
    assert(store.complete(node,id,lease.leaseToken,{verdict:'passed',message:'WDA window available'}));
    source = id;
    return store.getRun(id)!.result!.verdict;
  };
  assert.throws(() => store.retryIosTestConnection(iphone,source,'wifi'));
  assert.equal(probe('usb','wifi'),'blocked');
  assert.equal(guide()?.reason,'usb-failed');
  assert.equal(probe('usb','wired'),'passed');
  assert.equal(guide()?.reason,'usb-passed');
  assert.equal(probe('wifi','wired'),'blocked');
  assert.equal(guide()?.reason,'wifi-failed');
  assert.equal(probe('current'),'blocked');
  assert.equal(guide()?.reason,'probe-failed');
  assert.equal(probe('current','legacy'),'blocked');
  assert.equal(guide()?.reason,'probe-failed');
  assert.equal(probe('current','wired'),'passed');
  assert.equal(guide()?.reason,'usb-passed');
  assert.equal(probe('wifi','wifi'),'passed');
  assert.equal(guide(),undefined);
  assert.equal(summarizeExecutions(store.listRuns()).totals.passed, 0);
  run('latest-business', iphone, '正常完成', true);
  assert.equal(guide(),undefined);
});

test('a WDA launch deadline enables a read-only device retry without labelling it exit 74', t => {
  const {store,guide,run} = fixture(t);
  run('other-timeout', iphone, 'context deadline exceeded', false, true);
  assert.equal(guide(), undefined);
  const timeout = '等待 WDA 在当前连接上就绪已超时（45s）：context deadline exceeded';
  run('business-text', iphone, timeout);
  assert.equal(guide(), undefined);
  run('launch-timeout', iphone, timeout, false, true);
  assert.equal(guide()?.reason, 'startup-timeout');
  assert.equal(guide()?.state, 'ready');
  assert.equal(guide(other), undefined);
  const {runId} = store.retryIosTestConnection(iphone,'launch-timeout','current');
  const lease = store.claim(node,[iphone])!;
  assert.equal(lease.job.runId,runId);
  assert.deepEqual(lease.job.steps.map(s => [s.action,s.target?.value]), [['assertVisible','XCUIElementTypeWindow']]);
  assert(store.appendEvent(node,runId,lease.leaseToken,{sequence:1,stepId:'read-window',kind:'step',message:'Window read',transport:'wifi'}));
  assert(store.complete(node,runId,lease.leaseToken,{verdict:'passed',message:'Window read'}));
  assert.equal(guide(), undefined);
});
