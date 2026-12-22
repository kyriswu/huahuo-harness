import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import OSS from 'ali-oss';
import { buildSourceIndex, codegraphVersion, graphFormat, repositories } from './diagnostics-source-index.mjs';

assert.equal(process.env.GITHUB_REPOSITORY, 'kyriswu/huahuo-harness');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const client = new OSS({
  region: 'oss-cn-beijing', bucket: 'huahuo-test-0fu3', secure: true, timeout: 120_000,
  accessKeyId: process.env.DIAGNOSTICS_SOURCE_OSS_ACCESS_KEY_ID,
  accessKeySecret: process.env.DIAGNOSTICS_SOURCE_OSS_ACCESS_KEY_SECRET,
});
const root = mkdtempSync(join(tmpdir(), 'huahuo-source-sync-'));
const prefix = 'huahuo/diagnostics/catalog/';
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const selected = process.argv[2] || 'backend';
assert.ok(selected === 'all' || selected === 'backend' || repositories.some(repo => repo.name === selected));
const environment = {
  PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', DO_NOT_TRACK: '1',
};
const shellQuote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const knownHosts = join(root, 'known_hosts');
writeFileSync(knownHosts, 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n', { mode: 0o600 });
let binary;

function ownCommand(cmd, args, env = environment) {
  return execFileSync(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240_000, maxBuffer: 8 * 1024 * 1024 });
}

function installCodeGraph() {
  if (binary) return binary;
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  const packageName = '@colbymchenry/codegraph-linux-x64';
  const result = JSON.parse(ownCommand('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root, packageName + '@' + codegraphVersion]));
  assert.equal(result[0].name, packageName);
  const filename = result[0].filename;
  assert.equal(filename, 'colbymchenry-codegraph-linux-x64-1.6.3.tgz');
  const archive = join(root, filename);
  const integrity = createHash('sha512').update(readFileSync(archive)).digest('base64');
  assert.equal(integrity, 'jLCtqRBLEj/9/XsxCokfgLKMbr4iO3jiEKb9koqXjnLUAj6EdONOiOsBG/BRyGApzeDnR499EaRa7Yj8vp3J5g==');
  const bundle = join(root, 'codegraph');
  mkdirSync(bundle);
  ownCommand('tar', ['-xzf', archive, '-C', bundle, '--strip-components=1']);
  binary = join(bundle, 'bin', 'codegraph');
  return binary;
}

async function existingManifest(entry) {
  try {
    const value = JSON.parse((await client.get(prefix + entry.name + '/latest.json')).content.toString());
    if (value.format === graphFormat && value.codegraphVersion === codegraphVersion && value.name === entry.name &&
        value.repository === entry.repository && value.branch === entry.branch && shaPattern.test(value.revision) && digestPattern.test(value.digest))
      return value;
  } catch (error) {
    if (error.status !== 404 && error.code !== 'NoSuchKey' && !(error instanceof SyntaxError)) throw error;
  }
}

async function sync(entry) {
  const privateKey = join(root, entry.name + '.key');
  const remote = entry.sshKey ? 'git@github.com:' + entry.repository + '.git' : 'https://github.com/' + entry.repository + '.git';
  const gitEnv = { ...environment };
  if (entry.sshKey) {
    assert.ok(process.env[entry.sshKey], 'SOURCE_KEY_MISSING');
    writeFileSync(privateKey, process.env[entry.sshKey].trimEnd() + '\n', { mode: 0o600 });
    gitEnv.GIT_SSH_COMMAND = 'ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=' +
      shellQuote(knownHosts) + ' -i ' + shellQuote(privateKey);
  }
  const checkout = join(root, entry.name + '.git');
  let revision,previous;
  try {
    const head = ownCommand('git', ['ls-remote', '--exit-code', remote, 'refs/heads/' + entry.branch], gitEnv).toString().trim().split('\t')[0];
    assert.match(head, shaPattern);
    previous = await existingManifest(entry);
    if (previous?.revision === head) {
      try {
        await client.head(prefix + entry.name + '/' + previous.digest + '.gz');
        console.log(entry.name, head.slice(0, 12), 'current');
        return;
      } catch (error) { if (error.status !== 404 && error.code !== 'NoSuchKey') throw error; }
    }
    // A bare clone only downloads committed objects. No project checkout hooks,
    // package manager, build command or project executable is invoked.
    ownCommand('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--bare', '--depth', '1', '--single-branch', '--no-tags',
      '--branch', entry.branch, remote, checkout], gitEnv);
    revision = ownCommand('git', ['-C', checkout, 'rev-parse', 'HEAD']).toString().trim();
    assert.match(revision, shaPattern);
  } finally { rmSync(privateKey, { force: true }); }
  try {
    const { packed, manifest } = buildSourceIndex(entry, checkout, revision, { binary: installCodeGraph(), container: true });
    if(previous&&previous.revision!==revision)
      manifest.previous={revision:previous.revision,digest:previous.digest,indexedAt:previous.indexedAt};
    else if(previous?.previous&&shaPattern.test(previous.previous.revision)&&digestPattern.test(previous.previous.digest))
      manifest.previous=previous.previous;
    const options = type => ({ headers: { 'x-oss-object-acl': 'private', 'Content-Type': type } });
    const packKey = prefix + entry.name + '/' + manifest.digest + '.gz';
    await client.put(packKey, packed, options('application/gzip'));
    const object = await client.head(packKey);
    assert.equal(Number(object.res.headers['content-length']), packed.length);
    // Publish the pointer only after the complete immutable graph is readable.
    await client.put(prefix + entry.name + '/latest.json', Buffer.from(JSON.stringify(manifest)), options('application/json'));
    console.log(entry.name, revision.slice(0, 12), 'indexed', manifest.files, 'files', manifest.symbols, 'symbols', manifest.relationships, 'relationships');
  } finally { rmSync(checkout, { recursive: true, force: true }); }
}

const failed = [];
try {
  for (const entry of repositories.filter(repo => selected === 'all' || (selected === 'backend' && !repo.onDemand) || repo.name === selected)) {
    try { await sync(entry); } catch (error) {
      // A failed repository keeps its prior verified manifest. Never print raw
      // Git, parser, OSS request or credential details to Actions logs.
      const code = typeof error?.code === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(error.code) ? error.code :
        typeof error?.message === 'string' && /^[A-Z_]{3,80}$/.test(error.message) ? error.message : 'SOURCE_SYNC_FAILED';
      console.error(entry.name, code);
      failed.push(entry.name);
    }
  }
  if (failed.length) process.exitCode = 1;
} finally { rmSync(root, { recursive: true, force: true }); }
