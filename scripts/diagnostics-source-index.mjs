import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';

// Test releases use the test branches of the service and Agent repositories.
export const repositories = [
  { name: 'app', repository: 'kyriswu/huahuo-ai', branch: 'main', sshKey: 'DIAGNOSTICS_APP_SOURCE_SSH_KEY', onDemand: true },
  { name: 'server', repository: 'kyriswu/huahuo-server', branch: 'test' },
  { name: 'agent', repository: 'kyriswu/huahuo-agent', branch: 'test', onDemand: true },
  { name: 'auth', repository: 'kyriswu/huahuo-auth', branch: 'main', sshKey: 'DIAGNOSTICS_AUTH_SOURCE_SSH_KEY' },
  { name: 'doc-parse', repository: 'kyriswu/huahuo-doc-parse', branch: 'main' },
  { name: 'funasr', repository: 'kyriswu/huahuo-funasr', branch: 'main' },
  { name: 'monitor', repository: 'kyriswu/huahuo-monitor', branch: 'main' },
  { name: 'parse', repository: 'kyriswu/huahuo-parse', branch: 'main' },
  { name: 'harness', repository: 'kyriswu/huahuo-harness', branch: 'main', onDemand: true },
];

export const graphFormat = 2;
export const codegraphVersion = '1.6.3';
const maxSource = 32 * 1024 * 1024;
const languages = /\.(?:tsx?|jsx?|mjs|cjs|dart|go|py|swift|kt|kts|java|c|cc|cpp|h|hpp|rs|rb|sh|sql|ya?ml|json|toml|md|vue|svelte|proto|xml|gradle|plist|css|scss)$/i;
const excludedDirs = new Set(['.git', '.codegraph', '.agents', '.codex', '.specify', '.dart_tool', 'node_modules', 'dist', 'build', 'vendor', 'Pods', '.next', 'archive']);
const kinds = new Set(['calls', 'references', 'imports', 'instantiates', 'extends', 'implements', 'contains']);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const git = (root, args, input) => execFileSync('git', ['-C', root, ...args], {
  input, maxBuffer: 100 * 1024 * 1024,
  env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
});

function sourcePath(path) {
  if (/[\x00-\x1f\\]/.test(path) || path.startsWith('/') || path.includes('\uFFFD')) return false;
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || excludedDirs.has(p))) return false;
  const file = parts.at(-1);
  if (/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|google-services\.json|GoogleService-Info\.plist|(?:key|signing|local)\.properties|(?:.*-)?credentials\.json|service-account.*\.json)$/i.test(file)) return false;
  if (/^(?:package-lock\.json|pnpm-lock\.yaml|pubspec\.lock|Cargo\.lock)$/i.test(file)) return false;
  return languages.test(file) || /^(?:Dockerfile(?:\..*)?|Makefile)$/.test(file);
}

function cleanSource(text) {
  if (text.includes('\0') || /-----BEGIN [^\r\n]*PRIVATE KEY-----/i.test(text)) return undefined;
  // Keep line numbers and syntax while removing committed credential literals.
  return text
    .replace(/\b(?:sk-|ghp_|github_pat_|LTAI|AKIA)[A-Za-z0-9_-]{10,}/g, '[redacted]')
    .replace(/:\/\/[^ /:@'"]+:[^ /@'"]+@/g, '://[redacted]@')
    .replace(/((?:['"]?(?:password|passwd|secret|token|credential|private[_-]?key|api[_-]?key|access[_-]?key)['"]?)\s*[:=]\s*['"])[^'"\r\n]{8,}(['"])/gi, '$1[redacted]$2');
}

export function committedFiles(checkout, revision) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('INVALID_SOURCE_REVISION');
  const entries = git(checkout, ['ls-tree', '-rzl', revision]).toString().split('\0').flatMap(item => {
    const row = /^100(?:644|755) blob ([a-f0-9]{40})\s+(\d+)\t(.+)$/.exec(item);
    return row && Number(row[2]) <= 512_000 && sourcePath(row[3]) ? [[row[1], row[3], Number(row[2])]] : [];
  });
  if (!entries.length || entries.reduce((sum, row) => sum + row[2], 0) > maxSource) throw Error('SOURCE_INDEX_LIMIT');
  const batch = git(checkout, ['cat-file', '--batch'], entries.map(row => row[0]).join('\n') + '\n');
  const files = [];
  let cursor = 0;
  for (const [oid, path, size] of entries) {
    const end = batch.indexOf(10, cursor);
    const [hash, kind, length] = batch.toString('ascii', cursor, end).split(' ');
    if (hash !== oid || kind !== 'blob' || Number(length) !== size) throw Error('SOURCE_BLOB_INVALID');
    const bytes = batch.subarray(end + 1, end + 1 + size);
    cursor = end + 2 + size;
    let text;
    try { text = cleanSource(utf8.decode(bytes)); } catch { continue; }
    if (text !== undefined) files.push([path, text]);
  }
  if (!files.length) throw Error('SOURCE_INDEX_EMPTY');
  return files;
}

function indexSource(tree, binary, container) {
  if (container) {
    // Only the sanitized tree and the pinned parser bundle are mounted. There is
    // no network, Git credential, service credential, or project execution.
    const bundle = dirname(dirname(resolve(binary)));
    execFileSync('docker', [
      'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user', process.getuid() + ':' + process.getgid(),
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=2g',
      '--mount', 'type=bind,src=' + tree + ',dst=/workspace',
      '--mount', 'type=bind,src=' + bundle + ',dst=/opt/codegraph,readonly',
      '-e', 'HOME=/tmp', '-e', 'DO_NOT_TRACK=1', '-e', 'NO_COLOR=1', '--workdir', '/workspace',
      'ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09',
      '/opt/codegraph/bin/codegraph', 'init', '--yes', '--local-only', '/workspace',
    ], { timeout: 300_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    execFileSync(binary, ['init', '--yes', '--local-only', tree], {
      cwd: tree, timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: dirname(tree), DO_NOT_TRACK: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
}

function exportGraph(tree, files) {
  const paths = new Set(files.map(([path]) => path));
  const db = new DatabaseSync(join(tree, '.codegraph', 'codegraph.db'), { readOnly: true });
  const nodes = [], edges = [], ids = new Map();
  try {
    for (const row of db.prepare('SELECT id,kind,name,qualified_name,file_path,start_line,end_line FROM nodes ORDER BY file_path,start_line,id').all()) {
      const path = (row.file_path.startsWith(tree + '/') ? row.file_path.slice(tree.length + 1) : row.file_path)
        .replace(/^\/workspace\//, '').replace(/^\.\//, '');
      if (!paths.has(path) || !Number.isInteger(row.start_line) || row.start_line < 1) continue;
      ids.set(row.id, nodes.length);
      nodes.push([row.kind, row.name.slice(0, 200), row.qualified_name.slice(0, 400), path, row.start_line, row.end_line]);
    }
    for (const row of db.prepare('SELECT source,target,kind,line FROM edges ORDER BY source,target,kind,line').all()) {
      const from = ids.get(row.source), to = ids.get(row.target);
      if (from !== undefined && to !== undefined && kinds.has(row.kind)) edges.push([from, to, row.kind, row.line ?? 0]);
    }
  } finally { db.close(); }
  if (!nodes.length || nodes.length > 150_000 || edges.length > 600_000) throw Error('CODEGRAPH_INDEX_LIMIT');
  return { nodes, edges };
}

export function buildSourceIndex(entry, checkout, revision, { binary, container = false }) {
  const files = committedFiles(checkout, revision);
  const work = mkdtempSync(join(tmpdir(), 'huahuo-codegraph-'));
  try {
    const tree = join(work, 'source');
    mkdirSync(tree);
    for (const [path, contents] of files) {
      const filename = join(tree, path);
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
      writeFileSync(filename, contents, { mode: 0o600 });
    }
    try { indexSource(tree, binary, container); } catch { throw Error('CODEGRAPH_BUILD_FAILED'); }
    const graph = exportGraph(tree, files);
    const raw = JSON.stringify({ format: graphFormat, name: entry.name, repository: entry.repository, branch: entry.branch, revision, files, graph });
    if (Buffer.byteLength(raw) > 64 * 1024 * 1024) throw Error('SOURCE_GRAPH_PACK_LIMIT');
    const packed = gzipSync(raw, { level: 6 });
    if (packed.length > 16 * 1024 * 1024) throw Error('SOURCE_GRAPH_PACK_LIMIT');
    const digest = createHash('sha256').update(packed).digest('hex');
    return { packed, manifest: {
      format: graphFormat, name: entry.name, repository: entry.repository, branch: entry.branch, revision, digest,
      indexedAt: new Date().toISOString(), codegraphVersion, files: files.length, symbols: graph.nodes.length, relationships: graph.edges.length,
    } };
  } finally { rmSync(work, { recursive: true, force: true }); }
}
