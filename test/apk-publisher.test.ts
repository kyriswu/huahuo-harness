import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHonoServer } from '@mastra/deployer/server';
import { startAdminSession } from '../src/cloud/admin-auth.js';
import { HarnessStore } from '../src/cloud/store.js';
import { mastra } from '../src/mastra/index.js';
import { apiPrefix } from '../src/shared/protocol.js';

test('team APK permission is per Mac, requires a browser approval, and follows the approving account', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-apk-consent-')), origin = 'https://harness.example';
  const env = {
    HARNESS_DB_PATH: join(dir, 'test.sqlite'), HARNESS_CHAT_DB_PATH: join(dir, 'chat.sqlite'),
    HARNESS_APK_DIR: join(dir, 'apks'), HARNESS_REPORT_DIR: dir, HARNESS_AAPT2_PATH: join(dir, 'aapt'),
    HARNESS_OPERATOR_TOKEN: 'o'.repeat(32), HARNESS_APK_PUBLISH_TOKEN: 'p'.repeat(32),
    HARNESS_RUNNER_NODES: '', HARNESS_NODE_ID: 'node', HARNESS_RUNNER_TOKEN: 'r'.repeat(32),
    HARNESS_ADMIN_ORIGIN: origin, HUAHUO_AUTH_URL: 'https://test-auth.example', HUAHUO_AUTH_PUBLIC_ORIGIN: 'https://test-auth.example',
    HUAHUO_AUTH_CLIENT_SECRET: 's'.repeat(32), HUAHUO_AUTH_ENVIRONMENT: 'test',
  };
  const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k,v] of Object.entries(old)) { if(v===undefined)delete process.env[k];else process.env[k]=v; } rmSync(dir,{recursive:true,force:true}); });
  writeFileSync(env.HARNESS_AAPT2_PATH, "#!/bin/sh\necho \"package: name='cn.huahuo.publishertest' versionCode='17' versionName='1.7'\"\n", {mode:0o700});
  const apk = Buffer.from('UEsDBBQAAAAAAAAAIQBntqrgEgAAABIAAAATAAAAQW5kcm9pZE1hbmlmZXN0LnhtbEFQSyB1cGxvYWQgZml4dHVyZVBLAQIUAxQAAAAAAAAAIQBntqrgEgAAABIAAAATAAAAAAAAAAAAAACAAQAAAABBbmRyb2lkTWFuaWZlc3QueG1sUEsFBgAAAAABAAEAQQAAAEMAAAAAAA==','base64');
  const subject = {tenantKey:'team',openId:'developer'};
  let access = true;
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(url,env.HUAHUO_AUTH_URL+'/v1/access');
    const request = JSON.parse(String(init?.body)); assert.equal(request.openId, subject.openId);
    return Response.json({roleKey:access?'access':'',environment:'test'});
  });
  const app = await createHonoServer(mastra,{tools:{},browserStream:false});
  const call = (path:string, method='GET', headers:Record<string,string>={}, body?:BodyInit) =>
    app.request(origin+apiPrefix+path,{method,headers,body});
  const token=()=>'hhp_'+randomBytes(32).toString('hex');
  const key=token(), other=token();
  const bearer=(token:string)=>({Authorization:'Bearer '+token});
  const browser={Origin:origin,Cookie:startAdminSession(new Request(origin),new URL(origin),'同事',subject).split(';')[0]!};
  const start=(key:string, headers={})=>call('/apk/publishers/start','POST',{...bearer(key),'Content-Type':'application/json',...headers},JSON.stringify({name:'研发 Mac'}));
  const publish=(key:string)=>call('/apk?publish=1','POST',{...bearer(key),'Content-Type':'application/octet-stream'},apk);
  const info=await(await start(key)).json(), second=await(await start(other)).json();
  assert.equal(info.status,'pending');assert.notEqual(info.requestId,second.requestId);
  assert.deepEqual(await(await start(key)).json(),info);
  assert.equal((await start(key,{Origin:origin})).status,403);
  assert.equal((await publish(key)).status,401);
  const path='/apk/publishers/'+info.requestId;
  assert.equal((await call('/runner/enroll/'+info.requestId+'/approve','POST',browser,'{}')).status,410);
  assert.equal((await call(path+'/approve','POST',bearer(key),'{}')).status,401);
  assert.equal((await call(path+'/approve','POST',{...browser,Origin:'https://other.example'},'{}')).status,403);
  const details=await(await call(path,'GET',browser)).json();assert.equal(details.name,'研发 Mac');assert.ok(!JSON.stringify(details).includes(key));
  assert.equal((await call(path+'/approve','POST',browser,'{}')).status,200);
  assert.deepEqual(await(await start(key)).json(),{status:'approved'});
  assert.equal((await publish(other)).status,401);
  for(let i=0;i<2;i++){
    const res=await publish(key);assert.equal(res.status,201);const {build}=await res.json();
    assert.deepEqual([build.appId,build.versionName,build.versionCode,build.apkId],['cn.huahuo.publishertest','1.7',17,createHash('sha256').update(apk).digest('hex')]);
  }
  assert.equal((await(await call('/android-builds','GET',bearer(key))).json()).builds.length,1);
  for(const route of ['/devices','/overview','/runner/identity'])assert.equal((await call(route,'GET',bearer(key))).status,401);
  assert.equal((await call('/apk','POST',bearer(key),apk)).status,401);
  assert.equal((await call('/batches','POST',bearer(key),'{}')).status,401);
  access=false;
  assert.equal((await publish(key)).status,403);
  assert.equal((await call('/android-builds','GET',bearer(key))).status,403);
  assert.equal((await publish(env.HARNESS_APK_PUBLISH_TOKEN)).status,201);
});

test('expired publisher requests cannot be approved and get a fresh deadline', t=>{
  let now=100;const store=new HarnessStore(':memory:',{now:()=>now});t.after(()=>store.close());
  const key='hhp_'+'d'.repeat(64), req=store.startApkPublisher(key,'Mac');
  assert.ok(req?.status==='pending');now=req.expiresAt;
  assert.equal(store.approveRunnerEnrollment(req.requestId,'{}','apk'),undefined);
  const next=store.startApkPublisher(key,'Mac');assert.ok(next?.status==='pending');assert.notEqual(next.requestId,req.requestId);
});
