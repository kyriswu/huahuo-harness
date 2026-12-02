import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { captureAndroidHierarchy } from '../src/runner/android-hierarchy-adb.js';

const serial = 'adb-android-ABCD42 (2)._adb-tls-connect._tcp';
const appId = 'com.example.test';
const foreground = (packageName: string) => `topResumedActivity=ActivityRecord{abc u0 ${packageName}/.MainActivity t1}`;
const xml = '<hierarchy rotation="0"><node package="com.example.test"/></hierarchy>';
const dump = `<?xml version='1.0' encoding='UTF-8'?>${xml}UI hierchary dumped to: /dev/stdout\n`;
const inspectArgs = ['-s', serial, 'shell', 'dumpsys', 'activity', 'activities'];
const dumpArgs = ['-s', serial, 'exec-out', 'uiautomator', 'dump', '--compressed', '/dev/stdout'];

type Response = { stdout?: string; stderr?: string; code?: number };

async function mockAdb(context: TestContext, responses: Response[]) {
  const folder = await mkdtemp(join(tmpdir(), 'harness-adb-'));
  const oldPath = process.env.PATH;
  context.after(async () => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(folder, { force: true, recursive: true });
  });
  await writeFile(join(folder, 'adb'), String.raw`#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const callsFile = join(__dirname, 'calls.jsonl');
const calls = fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length;
fs.appendFileSync(callsFile, JSON.stringify(process.argv.slice(2)) + '\n');
const result = JSON.parse(fs.readFileSync(join(__dirname, 'responses.json'), 'utf8'))[calls];
if (result?.stdout) process.stdout.write(result.stdout);
if (result?.stderr) process.stderr.write(result.stderr);
process.exitCode = result ? result.code ?? 0 : 1;
`, { mode: 0o700 });
  await writeFile(join(folder, 'responses.json'), JSON.stringify(responses));
  await writeFile(join(folder, 'calls.jsonl'), '');
  process.env.PATH = [folder, oldPath].filter(Boolean).join(delimiter);
  return async () => (await readFile(join(folder, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

test('captures a framed OS hierarchy from the selected ADB transport with verified foreground', async (context) => {
  const calls = await mockAdb(context, [
    { stdout: foreground(appId) }, { stdout: dump },
    { stdout: `mResumedActivity: ActivityRecord{abc u0 ${appId}/.MainActivity t1}` },
  ]);
  assert.equal(await captureAndroidHierarchy(serial, appId, new AbortController().signal), xml);
  assert.deepEqual(await calls(), [inspectArgs, dumpArgs, inspectArgs]);
});

test('refuses to dump when a similarly named app is in the foreground', async (context) => {
  const calls = await mockAdb(context, [{ stdout: foreground(`${appId}.other`) }]);
  await assert.rejects(captureAndroidHierarchy(serial, appId, new AbortController().signal), /foreground/i);
  assert.deepEqual(await calls(), [inspectArgs]);
});

test('refuses to dump when the capture signal is already cancelled', async (context) => {
  const calls = await mockAdb(context, []);
  const signal = AbortSignal.abort(new Error('private abort reason'));
  await assert.rejects(captureAndroidHierarchy(serial, appId, signal), {
    message: 'Android control hierarchy capture was cancelled or timed out.',
  });
  assert.deepEqual(await calls(), []);
});

test('discards a hierarchy when the foreground changes during capture', async (context) => {
  const calls = await mockAdb(context, [
    { stdout: foreground(appId) }, { stdout: dump }, { stdout: foreground('com.example.other') },
  ]);
  await assert.rejects(captureAndroidHierarchy(serial, appId, new AbortController().signal), /foreground/i);
  assert.deepEqual(await calls(), [inspectArgs, dumpArgs, inspectArgs]);
});

test('rejects incomplete hierarchy output and suppresses private ADB failures', async (context) => {
  await mockAdb(context, [
    { stdout: foreground(appId) }, { stdout: '<hierarchy rotation="0">private tree' },
    { stdout: foreground(appId) }, { stderr: 'private stderr', stdout: 'private stdout', code: 1 },
  ]);
  const signal = new AbortController().signal;
  await assert.rejects(captureAndroidHierarchy(serial, appId, signal), { message: 'Android returned an invalid control hierarchy.' });
  await assert.rejects(captureAndroidHierarchy(serial, appId, signal), { message: 'ADB could not read the Android control hierarchy.' });
});
