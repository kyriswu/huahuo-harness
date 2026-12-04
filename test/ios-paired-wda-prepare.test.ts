import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
