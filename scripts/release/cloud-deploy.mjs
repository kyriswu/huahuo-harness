import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const component = process.env.HARNESS_RELEASE_COMPONENT || 'harness';
if (!['harness', 'diagnostics'].includes(component)) throw new Error('INVALID_RELEASE_COMPONENT');
const importScript = readFileSync(new URL('./import-image.sh', import.meta.url), 'utf8').trimEnd() + '\n';
const operation = component === 'diagnostics'
  ? importScript + "diagnostics_manifest=$(cat <<'DIAGNOSTICS_MANIFEST'\n"
    + readFileSync(new URL('../../deploy/kubernetes/diagnostics-test.yaml', import.meta.url), 'utf8').trimEnd()
    + '\nDIAGNOSTICS_MANIFEST\n)\n' + readFileSync(new URL('./deploy-diagnostics-test.sh', import.meta.url), 'utf8').trimEnd() + '\n'
  : importScript + readFileSync(new URL('./deploy-test.sh', import.meta.url), 'utf8').trimEnd() + '\n';
const operationHash = createHash('sha256').update(operation).digest('hex');
const revision = process.env.GITHUB_SHA;
const clientId = process.env.HARNESS_PROMOTION_CLIENT_ID;
const clientSecret = process.env.HARNESS_PROMOTION_CLIENT_SECRET;
const promotion = component === 'harness' && (clientId || clientSecret) ? { clientId, clientSecret } : undefined;
if (promotion && (!/^[A-Za-z0-9_-]{10,100}$/.test(clientId || '') || !/^[A-Za-z0-9_-]{20,255}$/.test(clientSecret || ''))) {
  throw new Error('INCOMPLETE_PROMOTION_CLIENT');
}
const enableFeishuCards = process.env.HARNESS_ENABLE_FEISHU_CARD_INTERACTIONS === '1';
const enableFeishuImages = process.env.HARNESS_ENABLE_FEISHU_HANDOFF_IMAGES === '1';
const enableFeishuDirect = enableFeishuCards || enableFeishuImages || process.env.HARNESS_ENABLE_FEISHU_DIRECT === '1' ? '1' : '0';
if (component === 'diagnostics' && enableFeishuDirect === '1') throw new Error('DIAGNOSTICS_HAS_NO_FEISHU_RELEASE_OPTIONS');
const feishuCallback = enableFeishuCards ? {
  encryptKey: process.env.HARNESS_FEISHU_DIRECT_CALLBACK_ENCRYPT_KEY,
  token: process.env.HARNESS_FEISHU_DIRECT_CALLBACK_TOKEN,
} : undefined;
if (feishuCallback && Object.values(feishuCallback).some(value => !value || !/^\S{1,512}$/u.test(value))) {
  throw new Error('FEISHU_CALLBACK_SECRETS_MISSING_OR_INVALID');
}
if (!/^[a-f0-9]{40}$/.test(revision || '')) throw new Error('INVALID_TEST_RELEASE');
const transfer = JSON.parse(readFileSync(process.env.HARNESS_TRANSFER_FILE, 'utf8'));
if (!/^[a-f0-9]{64}$/.test(transfer.sha || '')) throw new Error('INVALID_TRANSFER');
if (!process.env.ALIYUN_CONFIG_PATH) throw new Error('RAM_PROFILE_MISSING');
const instance = 'i-2zeaydxol26pp3dxg1ak';
const cluster = 'c9a2fc630daa742ee85b5d0e2e7bbbaac';
const server = 'https://nlb-l54zc5eubobvslm0cu.cn-beijing.nlb.aliyuncsslb.com:6443';
const local = mkdtempSync(join(tmpdir(), 'huahuo-harness-cert-'));
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
let remote;
let cancelled = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  cancelled = true;
});

function call(args) {
  const proc = spawnSync('aliyun', [...args, '--config-path', process.env.ALIYUN_CONFIG_PATH, '--profile', 'harness-release', '--region', 'cn-beijing'], { encoding: 'utf8', timeout: 25_000 });
  if (proc.status !== 0) {
    const raw = proc.stderr ?? '';
    const code = raw.match(/["']?(?:ErrorCode|Code)["']?\s*[:=]\s*["']?([a-zA-Z0-9_.-]{2,100})/u)?.[1];
    throw new Error(code ?? 'CLOUD_API_CALL_FAILED_' + args[1]);
  }
  return JSON.parse(proc.stdout);
}
async function onNode(script, label) {
  const encoded = Buffer.from(script).toString('base64');
  if (encoded.length > 23500) throw new Error('NODE_COMMAND_TOO_LARGE_' + encoded.length);
  const callResult = call(['ecs', 'RunCommand', '--InstanceId.1', instance, '--Type', 'RunShellScript',
    '--Name', label, '--Username', 'root', '--WorkingDir', '/root', '--ContentEncoding', 'Base64',
    '--KeepCommand', 'false', '--Timeout', '590', '--CommandContent', encoded]);
  if (!/^t-[a-z0-9]+$/u.test(callResult.InvokeId ?? '')) throw new Error('HOST_INVOCATION_ID_MISSING');
  for (let attempt = 0; attempt < 150; attempt++) {
    let poll;
    try {
      poll = call(['ecs', 'DescribeInvocationResults', '--InvokeId', callResult.InvokeId, '--InstanceId', instance,
        '--ContentEncoding', 'PlainText', '--MaxResults', '10']);
    } catch (error) {
      if (attempt > 145 || !error.message.startsWith('CLOUD_API_CALL_FAILED_DescribeInvocationResults')) throw error;
      await sleep(4000);
      continue;
    }
    const result = poll.Invocation?.InvocationResults?.InvocationResult?.find(item => item.InstanceId === instance);
    if (result?.InvocationStatus === 'Success' && result.ExitCode === 0) return String(result.Output ?? '').trim();
    if (result && !['Pending', 'Running', 'Stopping', 'Scheduled', 'Waiting', 'Registering'].includes(result.InvocationStatus)) {
      for (const entry of String(result.Output ?? '').split('\n')) {
        if (/^HARNESS_RELEASE_CHECK (?:auth_mount|deployment_read|deployment_patch|rollout|health|overview|feishu_config|feishu_api|feishu_ready|feishu_callback_secret|feishu_callback|feishu_screenshots|rollback|diagnostics_rollout|diagnostics_health|diagnostics_auth)(?: [0-9]{1,10})?$/u.test(entry)
          || /^HARNESS_RELEASE_NETWORK (?:feishu|accounts) (?:dns|connect|ipv4|proxy) (?:[A-Z][A-Z_0-9]{1,38}|[0-9]{1,3})$/u.test(entry)) {
          log('release.check', { detail: entry });
        }
      }
      throw new Error('HOST_' + label + '_' + result.InvocationStatus);
    }
    await sleep(4000);
  }
  throw new Error('HOST_INVOCATION_TIMEOUT');
}
try {
  const prep = await onNode(`#!/bin/bash
set -eu
umask 077
d=$(mktemp -d /run/huahuo-harness-release.XXXXXXXX)
trap 'rm -f -- "$d/operation.sh" "$d/transfer.key" "$d/transfer.crt"; rmdir -- "$d"' ERR
cat > "$d/operation.sh" <<'ADMIN_AUTH_OPERATION'
${operation}ADMIN_AUTH_OPERATION
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$d/transfer.key" -out "$d/transfer.crt" -days 1 -subj /CN=huahuo-harness-test >/dev/null 2>&1
printf '%s\\n' "$d"
base64 -w0 "$d/transfer.crt"
`, 'huahuo-harness-release-session-create');
  const [dir, encodedCert] = prep.split('\n');
  if (!/^\/run\/huahuo-harness-release\.[a-zA-Z0-9]{8}$/u.test(dir)) throw new Error('HOST_SESSION_PATH_INVALID');
  remote = dir;
  const cert = Buffer.from(encodedCert, 'base64');
  if (!cert.toString().startsWith('-----BEGIN CERTIFICATE-----')) throw new Error('HOST_CERT_INVALID');
  const certPath = join(local, 'transfer.crt');
  writeFileSync(certPath, cert, { mode: 0o600, flag: 'wx' });
  const access = call(['cs', 'DescribeClusterUserKubeconfig', '--ClusterId', cluster,
    '--PrivateIpAddress', 'true', '--TemporaryDurationMinutes', '30']);
  if (typeof access.config !== 'string') throw new Error('TEMPORARY_KUBECONFIG_MISSING');
  const sealed = spawnSync('openssl', ['smime', '-encrypt', '-binary', '-aes256', '-outform', 'DER', certPath], {
    input: JSON.stringify({ kubeconfig: access.config, transfer, feishuCallback, promotion }), maxBuffer: 1_000_000,
  });
  if (sealed.status !== 0) throw new Error('KUBECONFIG_SEAL_FAILED');
  if (cancelled) throw new Error('TRIAL_CANCELLED');
  const validated = await onNode(`#!/bin/bash
set -euo pipefail
umask 077
dir='${remote}'
printf '%s' '${sealed.stdout.toString('base64')}' | base64 -d | openssl smime -decrypt -inform DER -recip "$dir/transfer.crt" -inkey "$dir/transfer.key" -out "$dir/bundle.json"
jq -er '.kubeconfig' "$dir/bundle.json" > "$dir/kubeconfig"
jq -e '.transfer' "$dir/bundle.json" > "$dir/transfer.json"
if [ '${promotion ? '1' : '0'}' = '1' ]; then
  jq -erj '.promotion.clientId' "$dir/bundle.json" > "$dir/promotion-client-id"
  jq -erj '.promotion.clientSecret' "$dir/bundle.json" > "$dir/promotion-client-secret"
fi
if [ '${enableFeishuCards ? '1' : '0'}' = '1' ]; then
  jq -erj '.feishuCallback.encryptKey' "$dir/bundle.json" > "$dir/feishu-callback-encrypt-key"
  jq -erj '.feishuCallback.token' "$dir/bundle.json" > "$dir/feishu-callback-token"
fi
rm -f "$dir/transfer.key" "$dir/transfer.crt" "$dir/bundle.json"
[ "$(/usr/bin/kubectl --kubeconfig="$dir/kubeconfig" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" = '${server}' ]
[ "$(/usr/bin/kubectl --kubeconfig="$dir/kubeconfig" get namespace ns-applications -o jsonpath='{.status.phase}')" = Active ]
k() { /usr/bin/kubectl --kubeconfig="$dir/kubeconfig" "$@"; }
printf '%s  %s\\n' '${operationHash}' "$dir/operation.sh" | sha256sum --check --status
export KUBECONFIG="$dir/kubeconfig" GITHUB_SHA='${revision}' GITHUB_STEP_SUMMARY="$dir/summary"
export HARNESS_RELEASE_COMPONENT='${component}'
export HARNESS_ENABLE_FEISHU_DIRECT='${enableFeishuDirect}'
export HARNESS_ENABLE_FEISHU_CARD_INTERACTIONS='${enableFeishuCards ? '1' : '0'}'
export HARNESS_ENABLE_FEISHU_HANDOFF_IMAGES='${enableFeishuImages ? '1' : '0'}'
ln -s /usr/bin/kubectl "$dir/kubectl"
cd "$dir"
source "$dir/operation.sh"
printf 'Harness test release verified\n'
`, 'huahuo-harness-test-fleet');
  for (const line of validated.split('\n')) {
    log('release.observed', { detail: line });
  }
} catch (error) {
  log('session.error', { code: error.message });
  process.exitCode = 1;
} finally {
  if (remote) {
    try {
      await onNode(`#!/bin/bash
set -eu
d='${remote}'
if [ -s "$d/image-stage" ]; then
  image_dir="$(cat "$d/image-stage")"
  [[ "$image_dir" =~ ^/var/tmp/huahuo-harness-image[.][a-zA-Z0-9]{8}$ ]]
  rm -f -- "$image_dir/image.tar.gz" "$image_dir/image.tar"
  if [ -d "$image_dir" ]; then rmdir -- "$image_dir"; fi
fi
rm -f -- "$d/image-stage" "$d/image.tar.gz" "$d/image.tar" "$d/download.cfg" "$d/regctl.json" "$d/import-errors" "$d/transfer.json" "$d/kubectl" "$d/summary" "$d/transfer.key" "$d/transfer.crt" "$d/kubeconfig" "$d/bundle.json" "$d/operation.sh"
rm -f -- "$d/promotion-client-id" "$d/promotion-client-secret"
rm -f -- "$d/feishu-callback-encrypt-key" "$d/feishu-callback-token"
rmdir -- "$d"
[ ! -e "$d" ]
`, 'huahuo-harness-release-session-cleanup');
      log('session.temporary_credentials_removed');
    } catch (error) { log('session.cleanup_unverified', { code: error.message }); process.exitCode = 1; }
  }
  rmSync(local, { recursive: true, force: true });
}
