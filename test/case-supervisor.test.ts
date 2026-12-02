import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startSupervisorHost, supervisorFork } from './case-supervisor-fixture.js';

for (const mode of ['complete', 'interrupt']) {
  test('durable supervisor restarts after ' + mode, { timeout: 110_000 }, async t => {
    const folder = await mkdtemp(join(tmpdir(), 'huahuo-supervisor-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const path = join(folder, 'case.sqlite');
    const child = fork(fileURLToPath(new URL('./fixtures/case-supervisor-process.ts', import.meta.url)), [path, mode], { execArgv: ['--import','tsx'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const exited = once(child, 'exit');
    const message = await Promise.race([once(child, 'message').then(([m]) => m), exited.then(() => { throw new Error('worker exited before fixture observation'); })]);
    const key = supervisorFork.key;
    if (mode === 'interrupt') {
      assert.equal(message, 'model-started');
      const db = new DatabaseSync(path, {readOnly: true, timeout:5000});
      const workflow = new DatabaseSync(path + '.mastra', {readOnly: true, timeout:5000});
      try {
        assert.equal(db.prepare('SELECT choice FROM harness_supervisor_receipts WHERE key=?').get(key)?.choice, null);
        assert.ok(workflow.prepare('SELECT 1 FROM mastra_workflow_snapshot WHERE run_id=? AND workflow_name=?').get('case-supervisor-' + key, 'durable-agentic-loop'));
      } finally { db.close(); workflow.close(); }
      child.kill('SIGKILL');
    } else {
      assert.deepEqual(message, {choices: ['alternative','alternative'], calls: 1});
    }
    await exited;
    let calls = 0;
    const host = await startSupervisorHost(path, () => { calls++; });
    t.after(() => host.close());
    if (mode === 'interrupt') {
      // The old owner actually died. Let Mastra respect its claim and perform
      // the same automatic recovery used by the server at startup.
      await host.mastra.recoverAllDurableAgents();
      const db = new DatabaseSync(path, {readOnly: true, timeout:5000});
      try {
        const until = Date.now() + 90_000;
        while (db.prepare('SELECT choice FROM harness_supervisor_receipts WHERE key=?').get(key)?.choice !== 'alternative' && Date.now() < until) await delay(100);
        assert.equal(db.prepare('SELECT choice FROM harness_supervisor_receipts WHERE key=?').get(key)?.choice, 'alternative');
      } finally { db.close(); }
    }
    const expectedCalls = mode === 'complete' ? 0 : 1;
    assert.equal(await host.supervisor.decide(supervisorFork), 'alternative');
    assert.equal(calls, expectedCalls);
    assert.equal(await host.supervisor.decide({...supervisorFork, key:'2'.repeat(64)}), 'alternative');
    assert.equal(calls, expectedCalls + 1);
    await assert.rejects(host.supervisor.decide({...supervisorFork, screenshot:'forbidden'} as typeof supervisorFork));
  });
}
