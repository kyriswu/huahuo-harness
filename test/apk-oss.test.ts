import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import OSS from 'ali-oss';
import { apkObjects, ApkObjects } from '../src/cloud/apk-oss.js';

const digest = 'a'.repeat(64);
const prefix = 'huahuo/harness/apks';
const headers = { 'content-length': '4', 'x-oss-meta-sha256': digest };
const missing = Object.assign(new Error('not found'), { status: 404 });

test('stores one private object for repeated releases and streams it to the caller', async () => {
  let writes = 0;
  const objects = new ApkObjects({
    async head(key) {
      assert.equal(key, prefix + '/' + digest + '.apk');
      if (!writes) throw missing;
      return { res: { headers } };
    },
    async put(key, file, options) {
      assert.equal(file, 'validated.apk');
      assert.equal(key, prefix + '/' + digest + '.apk');
      assert.deepEqual(options.headers, { 'x-oss-meta-sha256': digest, 'x-oss-object-acl': 'private', 'x-oss-forbid-overwrite': 'true' });
      writes++;
    },
    async getStream() { return { res: { headers }, stream: Readable.from([Buffer.from('test')]) }; },
  }, prefix);
  await objects.save(digest, 'validated.apk', 4);
  await objects.save(digest, 'validated.apk', 4);
  assert.equal(writes, 1);
  const response = await objects.download(digest);
  assert.equal(response?.headers.get('content-length'), '4');
  assert.equal(await response?.text(), 'test');
  await assert.rejects(objects.save(digest, 'validated.apk', 5), /mismatch/);
});

test('permission failures stay errors, and concurrent writes require matching remote metadata', async () => {
  let heads = 0;
  const forbidden = Object.assign(new Error('UserDisable'), { status: 403 });
  const objects = new ApkObjects({
    async head() { if (++heads === 1) throw missing; if (heads === 2) return { res: { headers } }; throw forbidden; },
    async put() { throw Object.assign(new Error('exists'), { code: 'FileAlreadyExists' }); },
    async getStream() { throw forbidden; },
  }, prefix);
  await objects.save(digest, 'validated.apk', 4);
  await assert.rejects(objects.size(digest), forbidden);
  await assert.rejects(objects.download(digest), forbidden);
});


test('APK storage uses the regional internal HTTPS endpoint when requested', async t => {
  const env = {
    HARNESS_APK_OSS_BUCKET: 'test-apk-bucket',
    HARNESS_APK_OSS_REGION: 'oss-cn-beijing',
    HARNESS_APK_OSS_INTERNAL: 'true',
    ALIYUN_RAM_ACCESS_KEY_ID: 'test-access-key',
    ALIYUN_RAM_ACCESS_KEY_SECRET: 'test-secret',
  };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const head = t.mock.method(OSS.prototype, 'head', function (this: { options: { endpoint: URL } }) {
    assert.equal(this.options.endpoint.href, 'https://oss-cn-beijing-internal.aliyuncs.com/');
    return Promise.resolve({ res: { headers } });
  });
  assert.equal(await apkObjects()!.size(digest), 4);
  assert.equal(head.mock.callCount(), 1);
});
