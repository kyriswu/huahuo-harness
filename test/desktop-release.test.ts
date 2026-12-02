import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { apiPrefix } from '../src/shared/protocol.js';
import { endAdminSession, startAdminSession } from '../src/cloud/admin-auth.js';
import { harnessRoutes } from '../src/cloud/routes.js';

const releasePath = '/runner/desktop-release';
const packagePath = releasePath + '/package';
const runner = 'mac-one';
const alternate = 'mac-two';
const firstToken = 'a'.repeat(32);
const secondToken = 'b'.repeat(32);
const operatorToken = 'c'.repeat(32);

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'huahuo-desktop-release-'));
  const env = {
    HARNESS_DESKTOP_RELEASE_DIR: root, HARNESS_RUNNER_NODES: JSON.stringify({ [runner]: firstToken, [alternate]: secondToken }),
    HARNESS_PROJECT_ROOT: root, HARNESS_DB_PATH: 'state/cloud.sqlite',
    HARNESS_OPERATOR_TOKEN: operatorToken,
  };
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function publish(root: string, version: string, arch: 'arm64' | 'amd64' = 'arm64', preview = false) {
  const dir = join(root, arch, version + (preview ? '-preview' : ''));
  const filename = `HuahuoRunner-${version}${preview ? '-preview' : ''}-macos-${arch}.pkg`;
  const bytes = Buffer.from(`xar! fixture ${filename}\n`);
  const manifest = { version, arch, filename, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), bytes);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(root, arch, 'latest.json'), JSON.stringify(preview ? { version, preview } : { version }));
  return { dir, bytes, manifest };
}

async function get(path: string, query: string, token: string | null = firstToken, node: string | null = runner, cookie?: string) {
  const url = 'http://localhost:4111' + apiPrefix + path;
  const route = harnessRoutes.find((entry) => entry.method === 'GET' && entry.path === apiPrefix + path);
  assert.ok(route && 'handler' in route);
  const headers = new Headers();
  if (cookie) headers.set('Cookie', cookie);
  if (token !== null) headers.set('Authorization', 'Bearer ' + token);
  if (node !== null) headers.set('X-Harness-Runner-Node', node);
  const response = await route.handler({ req: { raw: new Request(url + query, { headers }) } } as never, async () => {});
  assert.ok(response instanceof Response);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(response.headers.get('Location'), null);
  return response;
}

test('desktop update reads require a matching node credential and runner header', async (t) => {
  const root = setup(t);
  publish(root, '1.2.3');
  const query = '?arch=arm64';
  assert.equal((await get(releasePath, query, null)).status, 401);
  assert.equal((await get(releasePath, query, 'unknown-token')).status, 401);
  assert.equal((await get(releasePath, query, operatorToken, runner)).status, 401);
  assert.equal((await get(releasePath, query, firstToken, null)).status, 403);
  assert.equal((await get(releasePath, query, firstToken, alternate)).status, 403);
  assert.equal((await get(packagePath, query + '&version=1.2.3', secondToken, 'unknown-node')).status, 403);
  assert.equal((await get(releasePath, query, secondToken, alternate)).status, 200);
});

test('latest metadata resolves per architecture and previously advertised packages remain exact', async (t) => {
  const root = setup(t);
  assert.equal((await get(releasePath, '?arch=arm64')).status, 204);
  const initial = publish(root, '1.2.3');
  const intel = publish(root, '2.0.0', 'amd64');
  assert.deepEqual(await (await get(releasePath, '?arch=arm64')).json(), initial.manifest);
  assert.deepEqual(await (await get(releasePath, '?arch=amd64')).json(), intel.manifest);
  const packageResponse = await get(packagePath, '?arch=arm64&version=1.2.3');
  const current = publish(root, '1.2.4');
  assert.deepEqual(await (await get(releasePath, '?arch=arm64')).json(), current.manifest);
  assert.equal((await get(packagePath, '?arch=arm64&version=1.2.3')).status, 404);
  assert.equal(packageResponse.status, 200);
  assert.equal(packageResponse.headers.get('Content-Length'), String(initial.bytes.length));
  assert.equal(packageResponse.headers.get('Content-Disposition'), `attachment; filename="${initial.manifest.filename}"`);
  assert.deepEqual(Buffer.from(await packageResponse.arrayBuffer()), initial.bytes);
  assert.equal((await get(packagePath, '?arch=arm64&version=2.0.0')).status, 404);
});

test('invalid query, metadata, package contents and symlinks cannot serve a release', async (t) => {
  const root = setup(t);
  const initial = publish(root, '1.2.3');
  for (const query of [
    '?arch=arm64&version=..%2F1.2.3', '?arch=arm64&version=01.2.3', '?arch=arm64&version=1.2.3-rc.1',
    '?arch=arm64&arch=amd64&version=1.2.3', '?arch=other&version=1.2.3', '?arch=arm64&version=1.2.3&bad=1',
  ]) {
    assert.equal((await get(packagePath, query)).status, 400, query);
  }
  const manifestPath = join(initial.dir, 'manifest.json');
  const artifact = join(initial.dir, initial.manifest.filename);
  const query = '?arch=arm64&version=1.2.3';
  writeFileSync(manifestPath, 'null');
  assert.equal((await get(releasePath, '?arch=arm64')).status, 503);
  writeFileSync(manifestPath, JSON.stringify({ ...initial.manifest, filename: '../fixture.pkg' }));
  assert.equal((await get(packagePath, query)).status, 503);
  writeFileSync(manifestPath, JSON.stringify(initial.manifest));
  writeFileSync(artifact, Buffer.alloc(initial.bytes.length, 88));
  assert.equal((await get(packagePath, query)).status, 503);
  const fake = Buffer.from('junk'.padEnd(initial.bytes.length));
  writeFileSync(artifact, fake);
  writeFileSync(manifestPath, JSON.stringify({ ...initial.manifest, sha256: createHash('sha256').update(fake).digest('hex') }));
  assert.equal((await get(packagePath, query)).status, 503);
  writeFileSync(manifestPath, JSON.stringify(initial.manifest));
  truncateSync(artifact, 128 * 1024 * 1024 + 1);
  assert.equal((await get(packagePath, query)).status, 503);
  rmSync(artifact);
  const sibling = join(root, 'test-sibling.pkg');
  writeFileSync(sibling, initial.bytes);
  symlinkSync(sibling, artifact);
  assert.equal((await get(packagePath, query)).status, 503);
});

test('first-install downloads use an admin session or operator credential, for both architectures', async (t) => {
  const root = setup(t);
  const base = '/desktop/releases';
  const origin = new URL('http://localhost:4111');
  const cookie = startAdminSession(new Request(origin), origin).split(';')[0]!;
  const loggedIn = new Request(origin, { headers: { Cookie: cookie } });
  t.after(() => { endAdminSession(loggedIn, origin); });
  for (const arch of ['arm64', 'amd64'] as const) {
    const query = '?arch=' + arch;
    assert.equal((await get(base, query, null, null, cookie)).status, 204);
    const release = publish(root, '0.5.1', arch);
    const exact = query + '&version=0.5.1';
    for (const [path, params] of [[base, query], [base + '/package', exact]] as const) {
      assert.equal((await get(path, params, null, null)).status, 401);
      assert.equal((await get(path, params, firstToken, runner)).status, 401);
    }
    assert.deepEqual(await (await get(base, query, operatorToken, null)).json(), release.manifest);
    assert.deepEqual(await (await get(base, query, null, null, cookie)).json(), release.manifest);
    for (const credential of [operatorToken, null]) {
      const packageResponse = await get(base + '/package', exact, credential, null, credential ? undefined : cookie);
      assert.equal(packageResponse.headers.get('Vary'), 'Cookie, Authorization');
      assert.equal(packageResponse.headers.get('Content-Disposition'), 'attachment; filename="' + release.manifest.filename + '"');
      assert.deepEqual(Buffer.from(await packageResponse.arrayBuffer()), release.bytes);
    }
    assert.equal((await get(base + '/package', query + '&version=0.5.2', null, null, cookie)).status, 404);
    assert.equal((await get(releasePath, query, null, null, cookie)).status, 401);
  }
  endAdminSession(loggedIn, origin);
  assert.equal((await get(base + '/package', '?arch=amd64&version=0.5.1', null, null, cookie)).status, 401);
});

test('private preview metadata and packages stay separate from first-install releases and runner updates', async (t) => {
  const root = setup(t);
  const previewDir = root;
  const origin = new URL('http://localhost:4111');
  const cookie = startAdminSession(new Request(origin), origin).split(';')[0]!;
  const session = new Request(origin, { headers: { Cookie: cookie } });
  t.after(() => { endAdminSession(session, origin); });
  const previewPath = '/desktop/previews';
  for (const arch of ['arm64', 'amd64'] as const) {
    const query = '?arch=' + arch;
    const exact = query + '&version=0.5.1';
    const preview = publish(previewDir, '0.5.1', arch, true);
    for (const [path, params] of [[previewPath, query], [previewPath + '/package', exact]] as const) {
      for (const denied of [null, firstToken]) {
        const response = await get(path, params, denied, runner);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('Vary'), 'Cookie, Authorization');
      }
    }
    assert.equal((await get(releasePath, query)).status, 204);
    assert.equal((await get('/desktop/releases/package', exact, null, null, cookie)).status, 404);
    for (const [token, sessionCookie] of [[operatorToken, undefined], [null, cookie]] as const) {
      assert.deepEqual(await (await get(previewPath, query, token, null, sessionCookie)).json(), preview.manifest);
      const pkg = await get(previewPath + '/package', exact, token, null, sessionCookie);
      assert.equal(pkg.status, 200);
      assert.equal(pkg.headers.get('Content-Disposition'), 'attachment; filename="' + preview.manifest.filename + '"');
      assert.equal(pkg.headers.get('Vary'), 'Cookie, Authorization');
      const bytes = Buffer.from(await pkg.arrayBuffer());
      assert.equal(createHash('sha256').update(bytes).digest('hex'), preview.manifest.sha256);
    }
    const forged = Buffer.from(preview.bytes);
    forged[forged.length - 1] = 0;
    writeFileSync(join(preview.dir, preview.manifest.filename), forged);
    assert.equal((await get(previewPath, query, null, null, cookie)).status, 503);
    assert.equal((await get(previewPath + '/package', exact, null, null, cookie)).status, 503);
    assert.equal((await get(previewPath + '/package', query + '&version=..%2Fother', null, null, cookie)).status, 400);
    const release = publish(root, '0.5.1', arch);
    assert.equal((await get(previewPath, query, null, null, cookie)).status, 204);
    assert.deepEqual(await (await get(releasePath, query)).json(), release.manifest);
    assert.deepEqual(await (await get('/desktop/releases', query, null, null, cookie)).json(), release.manifest);
    assert.deepEqual(Buffer.from(await (await get(packagePath, exact)).arrayBuffer()), release.bytes);
  }
  endAdminSession(session, origin);
  assert.equal((await get(previewPath + '/package', '?arch=arm64&version=0.5.1', null, null, cookie)).status, 401);
});

test('a bound menu can fetch this exact private preview; interactive and signed runner channels remain separate', async (t) => {
  const root = setup(t);
  const preview = publish(root, '0.5.1', 'arm64', true);
  const path = '/runner/menu-preview';
  assert.equal((await get(path, '?arch=arm64', null, runner)).status, 401);
  assert.equal((await get(path, '?arch=arm64', firstToken, null)).status, 403);
  assert.deepEqual(await (await get(path, '?arch=arm64')).json(), preview.manifest);
  assert.deepEqual(Buffer.from(await (await get(path + '/package', '?arch=arm64&version=0.5.1')).arrayBuffer()), preview.bytes);
  assert.equal((await get(path + '/package', '?arch=arm64&version=0.5.0')).status, 404);
  assert.equal((await get(releasePath, '?arch=arm64')).status, 204);
});
