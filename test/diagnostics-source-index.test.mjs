import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { committedFiles } from '../scripts/diagnostics-source-index.mjs';

test('source index uses committed regular source with credentials removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'diagnostics-source-test-'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-q');
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'src', 'main.ts'), 'function start() {}\nconst token = "fixture-secret-value";\nstart();\n');
    writeFileSync(join(dir, 'config.json'), '{"api_key":"fixture-private-value","name":"fixture"}');
    writeFileSync(join(dir, '.env'), 'SECRET=fixture-never-index');
    writeFileSync(join(dir, 'node_modules', 'dependency.ts'), 'const external = true;');
    symlinkSync('/etc/passwd', join(dir, 'src', 'link.ts'));
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    const revision = git('rev-parse', 'HEAD').toString().trim();
    writeFileSync(join(dir, 'src', 'uncommitted.ts'), 'throw new Error("uncommitted");');
    const files = new Map(committedFiles(dir, revision));
    assert.deepEqual([...files.keys()], ['config.json', 'src/main.ts']);
    assert.match(files.get('src/main.ts'), /function start\(\) \{\}\nconst token = "\[redacted\]";\nstart\(\)/);
    assert.doesNotMatch(files.get('config.json'), /fixture-private-value/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
