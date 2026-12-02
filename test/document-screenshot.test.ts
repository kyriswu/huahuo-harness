import assert from 'node:assert/strict';
import test from 'node:test';
import { batchSchema, publicDocumentScreenshotSchema, type JobResult } from '../src/shared/protocol.js';
import { planChatMaterials } from '../src/cloud/chat-planner.js';
import { renderChatCaseDocument, readChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { HarnessStore } from '../src/cloud/store.js';
import { renderBatchReport } from '../src/cloud/report.js';

const markers = { startText: '第一条 范围', endText: '文档结束' };
const directive = '公开文档长截图：从「第一条 范围」到「文档结束」';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const phone = '3'.repeat(64);
const target = {using: 'id', value: 'title'};
const read = { id: 'read', action: 'assertVisible', target };
const openPage = { id: 'open', action: 'tap', purpose: 'navigation', target, after: target };
const base = { batchId: 'public', title: '公开说明', deviceId: phone, appId: 'com.example.app', platform: 'android' as const };

test('only explicit, distinct document anchors are carried into the signed case', async () => {
  assert.equal(publicDocumentScreenshotSchema.safeParse({...markers, endText: markers.startText}).success, false);
  assert.equal(publicDocumentScreenshotSchema.safeParse({...markers, endText: 'a\nb'}).success, false);
  const chat = { text: '检查「隐私政策」是否可见', platform: base.platform, appId: base.appId, files: [] };
  const plain = await planChatMaterials(chat, true, 'focused');
  assert.equal(plain.cases?.[0].publicDocumentScreenshot, undefined);
  const withMarkers = await planChatMaterials({...chat, text: chat.text + '\n' + directive}, true, 'focused');
  assert.deepEqual(withMarkers.cases?.[0].publicDocumentScreenshot, markers);
  const document = renderChatCaseDocument({title: base.title, platform: base.platform, appId: base.appId, cases: withMarkers.cases!}, 'key');
  assert.match(document, /公开文档截图范围 · 从「第一条 范围」到「文档结束」/);
  assert.deepEqual(readChatCaseDocument(document, 'key')?.cases[0].publicDocumentScreenshot, markers);
  assert.equal(readChatCaseDocument(document.replace('第一条 范围', '其他开头'), 'key'), undefined);
});

test('scoped result images stay bound to the final eligible step and survive an archived report without a second copy', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat('mac', [{id:phone, hardwareHash:phone, connectionId:'usb', connection:'connected', platform:'android',model:'fixture', readiness:'ready'}]);
  const samples: Array<{name: string; request: boolean; steps: object[]; result: Partial<JobResult>; expect: string}> = [
    {name:'complete',request:true,steps:[read],result:{screenshotScope:'document'},expect:'公开文档正文 · 从「第一条 范围」到「文档结束」'},
    {name:'success-no-step-id',request:true,steps:[read],result:{stepId:undefined,screenshotScope:'document'},expect:'公开文档正文'},
    {name:'failed-final-read',request:true,steps:[read],result:{verdict:'failed',screenshotScope:'document'},expect:'公开文档正文'},
    {name:'failed-without-step',request:true,steps:[read],result:{verdict:'failed',stepId:undefined,screenshotScope:'document'},expect:''},
    {name:'unverified-navigation',request:true,steps:[openPage],result:{verdict:'inconclusive',stepId:'open',screenshotScope:'document'},expect:'公开文档正文'},
    {name:'successful-navigation',request:true,steps:[openPage],result:{stepId:'open',screenshotScope:'document'},expect:''},
    {name:'partial',request:true,steps:[read],result:{screenshotScope:'viewport'},expect:'当前可见区域，未取得完整正文'},
    {name:'old',request:false,steps:[read],result:{},expect:'当前可见区域'},
    {name:'unsolicited',request:false,steps:[read],result:{screenshotScope:'document'},expect:''},
    {name:'wrong-step',request:true,steps:[read, {...read,id:'end'}],result:{screenshotScope:'document'},expect:''},
    {name:'substantive-tap',request:true,steps:[{...read,action:'tap',after:target}],result:{screenshotScope:'document'},expect:''},
    {name:'no-image',request:true,steps:[read],result:{screenshot:undefined,screenshotScope:'document'},expect:''},
  ];
  for (const sample of samples) {
    const batch = batchSchema.parse({...base, batchId:sample.name, cases:[{caseId:'screen',steps:sample.steps,
      ...(sample.request ? {publicDocumentScreenshot:markers} : {})}]});
    store.enqueueBatch(batch);
    const {job,leaseToken} = store.claim('mac')!;
    assert.deepEqual(job.publicDocumentScreenshot, sample.request ? markers : undefined);
    const result: JobResult = {verdict:'passed', message:'已核对标题', stepId:'read', screenshot:png, ...sample.result};
    assert.ok(store.complete('mac', job.runId,leaseToken,result));
    assert.ok(store.complete('mac', job.runId,leaseToken,result));
    const archive=store.getBatch(sample.name, {includeRecoveryEvents:true})!;
    const report=renderBatchReport(archive);
    if (sample.expect) {
      assert.ok(report.includes(sample.expect), sample.name);
      assert.equal(store.resultScreenshot(job.runId),png);
    } else {
      if (sample.request) assert.match(report,/本次未保存截图/);
      else assert.doesNotMatch(report,/现场截图/);
      assert.equal(store.resultScreenshot(job.runId),undefined);
    }
    assert.equal(archive.runs[0].result?.verdict,result.verdict);
    assert.equal(archive.runs[0].result?.screenshot,undefined);
    const listed = store.listRuns('mac').find(run => run.job.runId === job.runId)!;
    assert.deepEqual(listed.result, archive.runs[0].result);
    assert.equal(store.getRun(job.runId)?.result?.screenshot, sample.expect ? png : undefined);
    assert.ok(!report.includes(png));
  }
});
