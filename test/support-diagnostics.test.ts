import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { once } from 'node:events';
import { plan } from '../src/diagnostics/planner.ts';
import { answer } from '../src/diagnostics/report.ts';
import { diagnosticServer, loadKeys } from '../src/diagnostics/server.ts';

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
  const origin = 'http://127.0.0.1:' + address.port, path = '/v1/diagnostics/plan';
  const body = JSON.stringify({question:'文档解析',previous:'unknown',clues:[]});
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
});
