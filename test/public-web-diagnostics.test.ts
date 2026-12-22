import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { DeepSeekPublicWeb } from '../src/diagnostics/public-web.ts';
import { diagnosticServer } from '../src/diagnostics/server.ts';
import { configuredInvestigator } from '../src/diagnostics/investigation.ts';

test('the standalone diagnostic image can import web tools with native Node TypeScript', () => {
  const check=spawnSync(process.execPath,['--input-type=module','-e',"import './src/diagnostics/public-web.ts';"],{encoding:'utf8'});
  assert.equal(check.status,0,check.stderr);
});

test('uses existing DeepSeek search and fetch without forwarding unsafe input', async () => {
  const sent: { url: string; body: unknown }[] = [];
  const web = new DeepSeekPublicWeb('fixture-key', async (address, init) => {
    const url = String(address);
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.method, 'POST');
    return Response.json(url.endsWith('/search')
      ? { results: [{ url: 'https://example.com/docs', title: 'Docs', snippet: 'Error handling', summary: 'Status details' }] }
      : { title: 'Docs', content: 'Reference text '.repeat(300) });
  });
  const signal = AbortSignal.timeout(3000);
  assert.match(await web.read({ tool:'onlineSearch',args:{query:'HTTP 400 RFC',count:3}},signal),/https:\/\/example\.com\/docs/);
  assert.match(await web.read({ tool:'urlFetch',args:{url:'https://example.com/docs',offset:0}},signal),/offset=/);
  for (const url of ['http://127.0.0.1/admin','http://kubernetes.default.svc/','https://user:pw@example.com','https://example.com/a?token=private','https://test-api.hzkeyouxiang.cn/admin'])
    assert.match(await web.read({tool:'urlFetch',args:{url,offset:0}},signal),/公开/);
  for (const query of ['token=secretfixture','13812345678 HTTP 400','traceid=private','kyriswu/huahuo-server bug'])
    await web.read({tool:'onlineSearch',args:{query,count:4}},signal);
  assert.deepEqual(sent,[
    {url:'https://api.deepseek.com/v1/tools/search',body:{query:'HTTP 400 RFC',count:3,need_content:false}},
    {url:'https://api.deepseek.com/v1/tools/fetch',body:{url:'https://example.com/docs'}},
  ]);
});

test('web endpoint requires a signed test request and excludes production',async t=>{
  const key='test-only-public-web-fixture-signing-key-1234',production='other-test-signing-key-fixture-production';
  let requests=0;
  const server=diagnosticServer({test:key,production},undefined,Date.now,undefined,undefined,
    {async read(){requests++;return 'public result';}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const path='/v1/diagnostics/web',url='http://127.0.0.1:'+address.port+path;
  const body=JSON.stringify({tool:'urlFetch',args:{url:'https://example.com/',offset:0}});
  function signed(env:string,selected:string) {
    const timestamp=String(Date.now()),nonce=randomBytes(16).toString('hex');
    const signature=createHmac('sha256',selected).update(['POST',path,env,timestamp,nonce,createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex');
    return {'content-type':'application/json','x-diagnostics-environment':env,'x-diagnostics-timestamp':timestamp,'x-diagnostics-nonce':nonce,'x-diagnostics-signature':signature};
  }
  assert.equal((await fetch(url,{method:'POST',body})).status,401);
  assert.equal((await fetch(url,{method:'POST',body,headers:signed('production',production)})).status,503);
  const headers=signed('test',key);
  assert.deepEqual(await (await fetch(url,{method:'POST',body,headers})).json(),{result:'public result'});
  assert.equal((await fetch(url,{method:'POST',body,headers})).status,429);
  assert.equal(requests,1);
});

test('advertises web reads only to the compatible client when credentials exist',async t=>{
  const env={HARNESS_UTILITY_MODEL:'openai/gpt-4o-mini',OPENAI_API_KEY:'fixture',DEEPSEEK_API_KEY:'fixture-web-key'};
  const agent=configuredInvestigator(env)!;
  const withoutKey=configuredInvestigator({...env,DEEPSEEK_API_KEY:''})!;
  t.mock.method(Agent.prototype,'generate',async function(this:Agent) {
    return {text:'直接回答',toolCalls:[{payload:{toolName:'urlFetch',args:{url:'https://example.com/docs'}}}]};
  });
  const input={question:'读一下链接',history:[],materials:[],steps:[],finishOnly:false,codeGraph:true};
  const signal=AbortSignal.timeout(3000);
  assert.deepEqual(await agent.step({...input,webTools:true},signal),
    {calls:[{tool:'urlFetch',args:{url:'https://example.com/docs',offset:0}}]});
  assert.deepEqual(await agent.step(input,signal),{answer:'直接回答'});
  assert.deepEqual(await withoutKey.step({...input,webTools:true},signal),{answer:'直接回答'});
});
