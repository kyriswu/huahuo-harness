import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platform } from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('prepare a separate WDA XCTest source tree and preserve existing output and input', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-wda-src-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'original');
  const output = join(root, 'prepared');
  const file = 'WebDriverAgentRunner/UITestingUITests.m';
  await mkdir(join(source, 'WebDriverAgentRunner'), { recursive: true });
  const original = '  [webServer startServing];\n';
  await writeFile(join(source, file), original);
  await mkdir(join(source, 'WebDriverAgentLib/Vendor/CocoaAsyncSocket'), { recursive: true });
  await writeFile(join(source, 'WebDriverAgentLib/Vendor/CocoaAsyncSocket/GCDAsyncSocket.m'), socketFixture);
  const script = fileURLToPath(new URL('../scripts/prepare-paired-wda.mjs', import.meta.url));
  const prepare = (dest: string) => execFileSync(process.execPath, [script, source, dest], { stdio: 'pipe' });
  prepare(output);
  assert.equal(await readFile(join(source, file), 'utf8'), original);
  const patched = await readFile(join(output, file), 'utf8');
  assert.match(patched, /\[paired start\];[\s\S]+\[webServer startServing\];[\s\S]+\[paired stop\];/);
  assert.ok((await readFile(join(output, 'WebDriverAgentRunner/HHPairedWDA.m'))).length);
  assert.throws(() => prepare(output));
  assert.throws(() => prepare(join(source, 'prepared')));
  assert.equal(await readFile(join(output, file), 'utf8'), patched);
  const socket = join(source, 'WebDriverAgentLib/Vendor/CocoaAsyncSocket/GCDAsyncSocket.m');
  await writeFile(socket, '#import <arpa/inet.h>\n// unknown socket parser\n');
  const unsupportedOutput = join(root, 'unsupported');
  assert.throws(() => prepare(unsupportedOutput), /Unrecognized WDA socket interface parser/);
  await assert.rejects(readFile(join(unsupportedOutput, file)), { code: 'ENOENT' });
  assert.match(await readFile(socket, 'utf8'), /unknown socket parser/);
});

// The upstream parser treats the first colon as an interface/port separator.
// Compile the prepared parser so the regression checks its actual ObjC result.
const socketFixture = `#import <Foundation/Foundation.h>
#import <arpa/inet.h>
int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSString *interfaceDescription = [NSString stringWithUTF8String:argv[1]];
    NSArray *components = [interfaceDescription componentsSeparatedByString:@":"];
    NSData *data = [NSJSONSerialization dataWithJSONObject:components options:0 error:NULL];
    puts([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String);
  }
  return 0;
}
`;

test('prepared WDA preserves and normalizes IPv6 without changing IPv4 or named interfaces', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-wda-ipv6-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const relative = 'WebDriverAgentLib/Vendor/CocoaAsyncSocket/GCDAsyncSocket.m';
  await mkdir(join(source, 'WebDriverAgentRunner'), { recursive: true });
  await mkdir(join(source, 'WebDriverAgentLib/Vendor/CocoaAsyncSocket'), { recursive: true });
  await writeFile(join(source, 'WebDriverAgentRunner/UITestingUITests.m'), '  [webServer startServing];\n');
  await writeFile(join(source, relative), socketFixture);
  const output = join(root, 'output');
  const script = fileURLToPath(new URL('../scripts/prepare-paired-wda.mjs', import.meta.url));
  execFileSync(process.execPath, [script, source, output]);
  assert.equal(await readFile(join(source, relative), 'utf8'), socketFixture);
  const patched = await readFile(join(output, relative), 'utf8');
  if (platform !== 'darwin') {
    assert.match(patched, /inet_pton\(AF_INET6/);
    return; // Foundation is exercised by the macOS native check.
  }
  const binary = join(root, 'parse-interface');
  execFileSync('xcrun', ['clang', '-x', 'objective-c', '-fobjc-arc', '-framework', 'Foundation', join(output, relative), '-o', binary]);
  for (const [input, expected] of [
    ['fdc8:85de:5b01::1', ['fdc8:85de:5b01::1']],
    ['fdc8:85de:5b01:0000:0000:0000:0000:0001', ['fdc8:85de:5b01::1']],
    ['::1', ['::1']],
    ['::not-an-ip', ['::not-an-ip']],
    ['127.0.0.1', ['127.0.0.1']],
    ['127.0.0.1:8100', ['127.0.0.1', '8100']],
    ['lo0:8100', ['lo0', '8100']],
  ] as const) {
    assert.deepEqual(JSON.parse(execFileSync(binary, [input], { encoding: 'utf8' })), expected, input);
  }
});
