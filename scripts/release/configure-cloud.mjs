import assert from 'node:assert/strict';
import {writeFileSync, appendFileSync} from 'node:fs';
import {join} from 'node:path';

assert.equal(process.env.GITHUB_REPOSITORY, 'kyriswu/huahuo-harness');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
assert.ok(process.env.ALIYUN_ACCESS_KEY_ID && process.env.ALIYUN_ACCESS_KEY_SECRET, 'Configure the test environment RAM Secrets.');
const path = join(process.env.RUNNER_TEMP, 'harness-aliyun.json');
writeFileSync(path, JSON.stringify({
  current: 'harness-release',
  profiles: [{
    name: 'harness-release', mode: 'AK', region_id: 'cn-beijing', output_format: 'json',
    language: 'en', access_key_id: process.env.ALIYUN_ACCESS_KEY_ID,
    access_key_secret: process.env.ALIYUN_ACCESS_KEY_SECRET,
  }],
}), {mode: 0o600, flag: 'wx'});
appendFileSync(process.env.GITHUB_ENV, 'ALIYUN_CONFIG_PATH=' + path + '\n');
console.log('Temporary test RAM profile configured.');
