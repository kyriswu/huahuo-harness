import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { LookupAddress } from 'node:dns';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readChatLinks, redactChatLinks } from '../src/cloud/chat-links.js';
import { splitChatMaterials } from '../src/cloud/chat-materials.js';

type Reply = { status?: number; headers?: IncomingMessage['headers']; chunks?: Buffer[] };

function fixture(replies: Record<string, Reply>, answers: Record<string, LookupAddress[]> = {}) {
  const attempts: string[] = [];
  const connected: { url: string; addresses: unknown; headers: RequestOptions['headers'] }[] = [];
  const transport = {
    async resolve(hostname: string) {
      return answers[hostname] ?? [{ address: '8.8.4.4', family: 4 }];
    },
    get(url: URL, options: RequestOptions, handle: (response: IncomingMessage) => void) {
      attempts.push(url.href);
      const request = new EventEmitter();
      queueMicrotask(() => options.lookup!(url.hostname, { all: true }, (error, addresses) => {
        if (error) { request.emit('error', error); return; }
        connected.push({ url: url.href, addresses, headers: options.headers });
        const expected = replies[url.href] ?? { status: 404 };
        const response = Object.assign(Readable.from(expected.chunks ?? []), {
          statusCode: expected.status ?? 200, headers: expected.headers ?? {},
        });
        handle(response as unknown as IncomingMessage);
      }));
      return request as ClientRequest;
    },
  };
  return { transport, attempts, connected };
}

test('chat URLs keep Markdown labels, fetch distinct sources in order, and redact URL credentials from planner text', async () => {
  const source = 'https://public.example/spec.md?sig=very-private';
  const network = fixture({
    [source]: { headers: { 'content-type': 'application/octet-stream' }, chunks: [Buffer.from('检查「手机号」\n参考 https://public.example/info?token=secret')] },
    'https://public.example/list.txt': { headers: { 'content-type': 'text/plain' }, chunks: [Buffer.from('检查「验证码」')] },
  });
  const directive = '按[登录用例](' + source + ')测试。' + source + '#read，再看 <https://public.example/list.txt>。';
  const { text, files } = await readChatLinks(directive, network.transport);
  assert.match(text, /登录用例/);
  assert.match(text, /再看/);
  assert.doesNotMatch(JSON.stringify({ text, files }), /https:|secret|very-private|public\.example/);
  assert.equal(redactChatLinks(source), '');
  assert.equal(redactChatLinks('<' + source + '>'), '');
  assert.doesNotMatch(redactChatLinks('https://public.example/path?value=x\'y&signature=secret'), /secret|signature|x'y/);
  assert.equal(redactChatLinks('继续 [登录用例](' + source + ')'), '继续 登录用例');
  assert.equal(redactChatLinks('参见 ' + source + '.'), '参见 .');
  assert.deepEqual(files.map((file) => file.text), ['检查「手机号」\n参考', '检查「验证码」']);
  assert.deepEqual(network.attempts, [source, 'https://public.example/list.txt']);
  assert.deepEqual(network.connected.map(({ addresses }) => addresses), [
    [{ address: '8.8.4.4', family: 4 }], [{ address: '8.8.4.4', family: 4 }],
  ]);
  assert.deepEqual(network.connected.map(({ headers }) => headers), [
    { 'Accept-Encoding': 'identity' }, { 'Accept-Encoding': 'identity' },
  ]);
});

test('only public HTTPS default-port destinations may connect, including through redirects and mixed DNS answers', async () => {
  const start = 'https://public.example/start';
  const dnsStart = 'https://public.example/dns-start';
  const privateAddress = 'https://169.254.169.254/latest/meta-data';
  const redirectHost = 'https://redirect.example/private';
  const network = fixture({
    [start]: { status: 302, headers: { location: privateAddress } },
    [dnsStart]: { status: 302, headers: { location: redirectHost, 'set-cookie': ['secret=do-not-forward'] } },
  }, {
    'redirect.example': [{ address: '8.8.8.8', family: 4 }, { address: 'fd00:ec2::254', family: 6 }],
  });
  const results = await readChatLinks([start, dnsStart, 'https://0177.0.0.1/hidden'].join('\n'), network.transport);
  assert.deepEqual(results.files.map(({ status }) => status), ['warning', 'warning', 'warning']);
  assert.deepEqual(network.attempts, [start, dnsStart, redirectHost]);
  assert.deepEqual(network.connected.map(({ url }) => url), [start, dnsStart]);
  assert.doesNotMatch(JSON.stringify(results), /public\.example|169\.254|secret|hidden/);

  const invalid = fixture({});
  const warnings = await readChatLinks('http://public.example/a https://user:password@example.com/a https://example.com:8443/a', invalid.transport);
  assert.equal(warnings.files.length, 3);
  assert.ok(warnings.files.every((entry) => entry.status === 'warning'));
  assert.deepEqual(invalid.attempts, []);
  assert.doesNotMatch(JSON.stringify(warnings), /password|example.com/);
});

test('public HTML is read without scripts, styles, attributes or following embedded links', async () => {
  const source = 'https://public.example/protected?signature=secret';
  const page = '<!doctype html><html><head><title>Not part of the test</title></head><body>İ<section>'
    + '<script>script content </scripture> still script</script><style>.a{}</style><!-- hide comment -->'
    + '<h1>测试 &amp; 说明</h1><a href="https://unvisited.example/link?s=secret">检查「手机号」</a>'
    + '<p>地址 https://unvisited.example/page?token=hidden</p></section></body></html>';
  const network = fixture({
    [source]: { headers: { 'content-type': 'text/html; charset=utf-8' }, chunks: [Buffer.from(page)] },
  });
  const { text, files } = await readChatLinks(source, network.transport);
  assert.equal(text, '');
  assert.equal(files[0].status, 'read');
  assert.match(files[0].text ?? '', /测试 & 说明/);
  assert.match(files[0].text ?? '', /检查「手机号」/);
  assert.doesNotMatch(JSON.stringify(files), /script|hide comment|Not part|\.a\{|https:|hidden|secret/);
  assert.deepEqual(network.attempts, [source]);
});

test('linked workbooks redact worksheet names and cells while retaining case rows and columns', async () => {
  // Sparse sheet with a URL in its name and another URL in its expected-result cell.
  const workbook = 'UEsDBBQAAAAIAAAAIQDgh50QnwAAAMUAAAAPAAAAeGwvd29ya2Jvb2sueG1sNU67DcIwFFzFck9eoKCI4tCwiGNeYgv/5OdAdqBmADo6KlZCGYMEkep0um99DenchnBmo7OeqiS4zjlWAKQ0OklFiOhnrQvJyTzT1EPoOqPwGNTg0GfYleUeElqZTfCkTSTe1KQRM/2ReelQ8M/7Nr3u0+PJlg2aR+LQWqMKHKWLFmGxHcj04pfaxGQuMiNnqTInwdOWQ1PD2gzr9eYLUEsDBBQAAAAIAAAAIQDOD+KoPQAAAFUAAAAaAAAAeGwvX3JlbHMvd29ya2Jvb2sueG1sLnJlbHOzCUrNSSzJzM8rzsgsKLazQeYqeKbYKhUZKimEJBalp5bYKpXnF2UXZ6SmlhTrgylDvYrcHCV9Oxt9VFMAUEsDBBQAAAAIAAAAIQC3l9f40gAAAJgBAAAYAAAAeGwvd29ya3NoZWV0cy9zaGVldDEueG1ssynPL8ouzkhNLbGzAVMuiSWJdjZF+eUKRbZKJkp2NskghqOJkkKJrVJmXk5mXmpwSRFQPLPYzqbE7vmUFU/2dT+d0Pt8+QYbfaAh+iBx/WSoPmdc+l4uank2Z/7z3ZOfzZuDqk8faDfcAZZwB1jiMOjZgh1P1+981tn9bM6up/3bsbjBCZdWbO7Fac2Mfc+X7IJb87ih6Wl/04uGZoWMkpKCYit9/YLSpJzMZL3UisTcgpxU/eTUnBz74sx0WxBDt6AosyyxJBWbR/WRQl0fERkAUEsBAhQDFAAAAAgAAAAhAOCHnRCfAAAAxQAAAA8AAAAAAAAAAAAAAIABAAAAAHhsL3dvcmtib29rLnhtbFBLAQIUAxQAAAAIAAAAIQDOD+KoPQAAAFUAAAAaAAAAAAAAAAAAAACAAcwAAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc1BLAQIUAxQAAAAIAAAAIQC3l9f40gAAAJgBAAAYAAAAAAAAAAAAAACAAUEBAAB4bC93b3Jrc2hlZXRzL3NoZWV0MS54bWxQSwUGAAAAAAMAAwDLAAAASQIAAAAA';
  const source = 'https://public.example/workbook.xlsx?signature=download-private';
  const network = fixture({ [source]: { chunks: [Buffer.from(workbook, 'base64')] } });
  const { files } = await readChatLinks(source, network.transport);
  assert.equal(files[0].status, 'read');
  const [sheet] = files[0].worksheets ?? [];
  assert.equal(sheet?.name, '测试表');
  assert.deepEqual(sheet.rows[1].cells.map(({ ref, column, value }) => [ref, column, value]), [
    ['A9', 1, '核对手机号'], ['B9', 2, ''], ['C9', 3, '显示手机号。参考'],
  ]);
  const materials = splitChatMaterials('', files)!;
  assert.equal(materials[0].title, '核对手机号');
  assert.match(materials[0].sourceName ?? '', /测试表!9$/);
  assert.doesNotMatch(JSON.stringify({ files, materials }), /https:|public\.example|private/);
});

test('linked CSV and TSV retain inferred table formats and redact URLs without shifting columns', async () => {
  const csv = 'https://public.example/start';
  const csvTarget = 'https://public.example/tables/checks%2Ecsv?signature=download-private';
  const tsv = 'https://public.example/export';
  const disposition = 'https://public.example/named-export';
  const csvText = '用例名称,资料,预期结果\n登录,https://public.example/path?sig=cell-private,手机号可见\n首页,"参考 https://public.example/path?sig=raw,comma-private",首页可见';
  const network = fixture({
    [csv]: { status: 302, headers: { location: '/tables/checks%2Ecsv?signature=download-private' } },
    [csvTarget]: { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=unnamed' }, chunks: [Buffer.from(csvText)] },
    [tsv]: { headers: { 'content-type': 'text/tab-separated-values; charset=utf-8' }, chunks: [Buffer.from('用例名称\t预期结果\n设置\t开关可见\n帮助\t条款可见')] },
    [disposition]: { headers: { 'content-disposition': "attachment; filename=download; filename*=UTF-8''private-name%2Etsv" }, chunks: [Buffer.from('用例名称\t预期结果\n资料\t文件可见')] },
  });
  const { files } = await readChatLinks([csv, tsv, disposition].join('\n'), network.transport);
  assert.deepEqual(files.map(({ name }) => name), ['测试资料链接 1.csv', '测试资料链接 2.tsv', '测试资料链接 3.tsv']);
  const materials = splitChatMaterials('', files)!;
  assert.deepEqual(materials.map(({ title }) => title), ['登录', '首页', '设置', '帮助', '资料']);
  assert.match(materials[0].text, /预期结果：手机号可见/);
  assert.match(materials[1].text, /预期结果：首页可见/);
  assert.doesNotMatch(JSON.stringify({ files, materials }), /https:|public\.example|private/);
});

test('redirects revalidate each destination, resolve relative locations, and stop at the cap', async () => {
  const start = 'https://public.example/docs/start?signature=private';
  const loop = 'https://public.example/loop';
  const downgrade = 'https://public.example/downgrade';
  const target = 'https://public.example/reference.md';
  const network = fixture({
    [start]: { status: 307, headers: { location: '../reference.md', 'set-cookie': ['fixture=private'] } },
    [target]: { chunks: [Buffer.from('核对首页')] },
    [loop]: { status: 302, headers: { location: '/loop' } },
    [downgrade]: { status: 301, headers: { location: 'http://public.example/reference.md' } },
  });
  const output = await readChatLinks([start, loop, downgrade].join(' '), network.transport);
  assert.deepEqual(output.files.map(({ text }) => text), ['核对首页', undefined, undefined]);
  assert.equal(network.connected.filter(({ url }) => url === loop).length, 4);
  assert.equal(network.connected.filter(({ url }) => url === target).length, 1);
  assert.equal(network.attempts.some((url) => url.startsWith('http:')), false);
  assert.ok(network.connected.every(({ headers }) => Object.keys(headers ?? {}).join(',') === 'Accept-Encoding'));
});

test('login, oversized and excessive link sources surface actionable warnings without aborting the chat', async () => {
  const login = 'https://public.example/login';
  const denied = 'https://public.example/session';
  const large = 'https://public.example/large';
  const network = fixture({
    [login]: { headers: { 'content-type': 'text/html' }, chunks: [Buffer.from('<h1>Sign in</h1><form><input type="password"></form>')] },
    [denied]: { status: 403 },
    [large]: { chunks: [Buffer.alloc(3 * 1024 * 1024), Buffer.from([1])] },
  });
  const { files } = await readChatLinks([login, denied, large, 'https://public.example/skipped'].join(' '), network.transport);
  assert.deepEqual(network.attempts, [login, denied, large]);
  assert.deepEqual(files.map(({ status }) => status), ['warning','warning','warning','warning']);
  assert.match(files[0].message ?? '', /需要登录/);
  assert.match(files[1].message ?? '', /公开/);
  assert.match(files[2].message ?? '', /超过 3 MB/);
  assert.match(files[3].message ?? '', /最多读取 3 个/);
});

test('APK and TestFlight URLs are directed to version configuration, including APK content behind a short link', async () => {
  const short = 'https://public.example/short';
  const network = fixture({
    [short]: { status: 302, headers: { location: 'https://cdn.example/app%2EAPK?sig=do-not-show' } },
  });
  const { text, files } = await readChatLinks([
    'https://testflight.apple.com/join/AB12CD34',
    'https://public.example/source.apk?signature=hidden',
    short,
  ].join(' '), network.transport);
  assert.equal(text, '');
  assert.deepEqual(network.attempts, [short]);
  assert.ok(files.every((item) => item.status === 'warning' && item.message?.includes('测试版本')));
  assert.doesNotMatch(JSON.stringify(files), /AB12CD34|https:|do-not-show|hidden/);
});
