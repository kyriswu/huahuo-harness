import OSS from 'ali-oss';
import assert from 'node:assert/strict';
import {createReadStream, readFileSync, writeFileSync, appendFileSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';

function reportTransferFailure(error) {
  const code = /^[A-Za-z0-9_.-]{1,80}$/.test(error?.code || '') ? error.code : 'TRANSFER_FAILED';
  console.error('Private image transfer failed (' + code + ').');
  process.exitCode = 1;
}
process.on('uncaughtException', reportTransferFailure);
process.on('unhandledRejection', reportTransferFailure);

const root = process.env.RUNNER_TEMP;
const metadata = join(root, 'harness-transfer.json');
const profile = JSON.parse(readFileSync(process.env.ALIYUN_CONFIG_PATH, 'utf8')).profiles[0];
const client = new OSS({
  region: 'oss-cn-beijing', bucket: 'huahuo-test-0fu3', secure: true, timeout: 300000,
  accessKeyId: profile.access_key_id, accessKeySecret: profile.access_key_secret,
});
const prefix = 'huahuo/harness/deployment-transfer/';
if (process.argv[2] === 'cleanup') {
  try {
    const {key} = JSON.parse(readFileSync(metadata, 'utf8'));
    assert.match(key, /^huahuo\/harness\/deployment-transfer\/[a-f0-9]{64}\.tar\.gz$/);
    await client.delete(key);
    rmSync(metadata);
    console.log('Temporary private image transfer removed.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
} else {
  const archive = join(root, 'harness-image.tar.gz');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const sha = hash.digest('hex');
  const key = prefix + sha + '.tar.gz';
  const auth = spawnSync('aliyun', ['cr', 'GetAuthorizationToken', '--InstanceId', 'cri-mh4e8xf8s1418j8u',
    '--config-path', process.env.ALIYUN_CONFIG_PATH, '--profile', 'harness-release', '--region', 'cn-beijing'],
    {encoding:'utf8',timeout:25000});
  assert.equal(auth.status, 0, 'Temporary ACR authorization failed.');
  const token = JSON.parse(auth.stdout);
  assert.ok(token.TempUsername && token.AuthorizationToken);
  // Persist the exact object key before upload so the final cleanup also covers a failed upload.
  writeFileSync(metadata, JSON.stringify({key,sha}), {mode:0o600,flag:'wx'});
  await client.multipartUpload(key, archive, {parallel:4,partSize:8*1024*1024,headers:{'x-oss-object-acl':'private'}});
  writeFileSync(metadata, JSON.stringify({key,sha,url:client.signatureUrl(key,{expires:1800}),
    user:token.TempUsername,password:token.AuthorizationToken}), {mode:0o600});
  appendFileSync(process.env.GITHUB_ENV, 'HARNESS_TRANSFER_FILE=' + metadata + '\n');
  console.log('Private image transfer prepared and SHA-256 recorded.');
}
