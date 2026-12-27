set -euo pipefail
test -s "${KUBECONFIG:?}"
[[ "$HARNESS_RELEASE_IMAGE" =~ /huahuo/huahuo-harness@sha256:[a-f0-9]{64}$ ]]
k() { ./kubectl -n ns-applications --request-timeout=20s "$@"; }
enable_feishu_direct="${HARNESS_ENABLE_FEISHU_DIRECT:-0}"
enable_feishu_cards="${HARNESS_ENABLE_FEISHU_CARD_INTERACTIONS:-0}"
enable_feishu_images="${HARNESS_ENABLE_FEISHU_HANDOFF_IMAGES:-0}"
k exec -i deploy/huahuo-harness -c harness -- node --input-type=module - "$enable_feishu_direct" <<'JS'
import assert from 'node:assert/strict';
import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
assert.equal(process.env.HUAHUO_AUTH_ENVIRONMENT, 'test');
assert.equal(new URL(process.env.HARNESS_ADMIN_ORIGIN).origin, 'https://harness.hzkeyouxiang.cn');
if (process.argv[2] !== '1') process.exit(0);
const label = error => [error?.cause?.code, error?.code, error?.name === 'TimeoutError' && 'TIMEOUT']
  .find(value => typeof value === 'string' && /^[A-Z][A-Z_0-9]{1,38}$/.test(value)) || 'UNKNOWN';
const check = async (name, hostname) => {
  let reachable = false;
  for (const [mode, probe] of [
    ['dns', async () => (await lookup(hostname, {all:true})).length],
    ['connect', async () => (await fetch('https://'+hostname+'/', {
      method:'HEAD', redirect:'manual',signal:AbortSignal.timeout(4500),
    })).status],
    ['ipv4', () => new Promise((resolve,reject) => {
      const req = request({hostname, method:'HEAD', family:4, signal:AbortSignal.timeout(4500)}, response => {
        response.resume(); resolve(response.statusCode);
      });
      req.on('error',reject); req.end();
    })],
  ]) {
    try {
      const result = await probe();
      console.log('HARNESS_RELEASE_NETWORK',name,mode,result);
      if (mode === 'connect') reachable = true;
    }
    catch (error) { console.log('HARNESS_RELEASE_NETWORK',name,mode,label(error)); }
  }
  return reachable;
};
console.log('HARNESS_RELEASE_NETWORK feishu proxy', process.env.HTTPS_PROXY || process.env.https_proxy ? 1 : 0);
const [reachable] = await Promise.all([check('feishu','open.feishu.cn'),check('accounts','accounts.feishu.cn')]);
if (!reachable) throw new Error('Harness cannot reach Feishu with its HTTP client');
JS
settings='[]'
enable_promotion=0
if [[ "$enable_feishu_direct" == 1 ]]; then
printf 'HARNESS_RELEASE_CHECK auth_mount\n'
secret_name="$(k get deploy huahuo-auth -o json | jq -er '
  .spec.template.spec as $pod
  | [$pod.containers[] | select(.name=="auth") | .volumeMounts[]
      | select(.mountPath=="/run/secrets" and .readOnly==true)] as $mounts
  | [$pod.volumes[] | select(.name==$mounts[0].name and .secret.secretName!=null) | .secret] as $volumes
  | if ($mounts|length)!=1 or ($volumes|length)!=1
      or ($volumes[0].items!=null and (any($volumes[0].items[]; .key=="feishu-app-secret" and .path=="feishu-app-secret")|not))
    then error("Auth app secret reference unavailable")
    else $volumes[0].secretName end
')"
settings="$(jq -cn --arg name "$secret_name" '[
  {"name":"HARNESS_FEISHU_LOGIN_APP_ID","value":"cli_aa733af7c4f89bf1"},
  {"name":"HARNESS_FEISHU_DIRECT_APP_SECRET","valueFrom":{"secretKeyRef":{"name":$name,"key":"feishu-app-secret"}}}
]')"
fi
if [[ "$enable_feishu_cards" == 1 ]]; then
  callback_secret='huahuo-harness-feishu-callback'
  test -s feishu-callback-encrypt-key
  test -s feishu-callback-token
  printf 'HARNESS_RELEASE_CHECK feishu_callback_secret\n'
  k create secret generic "$callback_secret" --from-file=encrypt-key=feishu-callback-encrypt-key \
    --from-file=verification-token=feishu-callback-token --dry-run=client -o json 2>/dev/null \
    | k apply --server-side --field-manager=harness-test-release -f - >/dev/null 2>&1
  rm -f feishu-callback-encrypt-key feishu-callback-token
  settings="$(jq -cn --argjson settings "$settings" --arg name "$callback_secret" '$settings + [
    {"name":"HARNESS_FEISHU_DIRECT_CALLBACK_ENCRYPT_KEY","valueFrom":{"secretKeyRef":{"name":$name,"key":"encrypt-key"}}},
    {"name":"HARNESS_FEISHU_DIRECT_CALLBACK_TOKEN","valueFrom":{"secretKeyRef":{"name":$name,"key":"verification-token"}}}
  ]')"
fi
if [[ "$enable_feishu_images" == 1 ]]; then
  settings="$(jq -cn --argjson settings "$settings" '$settings + [{"name":"HARNESS_FEISHU_HANDOFF_IMAGES","value":"1"}]')"
fi
if [[ -s promotion-client-id && -s promotion-client-secret ]]; then
  # The App signing key stays in the Server promotion environment.
  enable_promotion=1
  client=huahuo-harness-promotion-oauth
  k create secret generic "$client" --from-file=client-id=promotion-client-id \
    --from-file=client-secret=promotion-client-secret --dry-run=client -o json 2>/dev/null \
    | k apply --server-side --field-manager=harness-test-release -f - >/dev/null 2>&1
  rm -f promotion-client-id promotion-client-secret
  settings="$(jq -cn --argjson settings "$settings" --arg name "$client" '$settings + [
    {"name":"HARNESS_PROMOTION_CLIENT_ID","valueFrom":{"secretKeyRef":{"name":$name,"key":"client-id"}}},
    {"name":"HARNESS_PROMOTION_CLIENT_SECRET","valueFrom":{"secretKeyRef":{"name":$name,"key":"client-secret"}}}
  ]')"
fi
deployment="$(k get deploy huahuo-harness -o json | jq -ce --argjson settings "$settings" '
  .spec.template.spec.containers[0] as $container
  | if $container.name != "harness" or ($container.env | type) != "array" then error("Unexpected Harness deployment")
    else {version:.metadata.resourceVersion,image:$container.image,envCount:($container.env|length),
      add:[$settings[] as $setting
        | [$container.env[] | select(.name==$setting.name)] as $matches
        | if ($matches|length)==0 then $setting
          elif $matches==[$setting] then empty
          else error("Conflicting Harness private notification settings") end]}
    end
')"
printf 'HARNESS_RELEASE_CHECK deployment_read\n'
container='/spec/template/spec/containers/0'
patch="$(jq -cn --argjson deployment "$deployment" --arg to "$HARNESS_RELEASE_IMAGE" --arg container "$container" '
  [{op:"test",path:"/metadata/resourceVersion",value:$deployment.version},
   {op:"test",path:($container+"/name"),value:"harness"},
   {op:"replace",path:($container+"/image"),value:$to}]
  + [$deployment.add[] | {op:"add",path:($container+"/env/-"),value:.}]
')"
k patch deploy huahuo-harness --type=json -p "$patch"
printf 'HARNESS_RELEASE_CHECK deployment_patch\n'
if ./kubectl -n ns-applications rollout status deploy/huahuo-harness --timeout=180s &&
  k exec -i deploy/huahuo-harness -c harness -- node --input-type=module - "$enable_feishu_direct" "$enable_feishu_cards" "$enable_feishu_images" "$enable_promotion" <<'JS'
import assert from 'node:assert/strict';
import {createCipheriv,createHash,randomBytes} from 'node:crypto';
console.log('HARNESS_RELEASE_CHECK rollout');
const root = 'http://127.0.0.1:4111';
const health = await fetch(root + '/healthz', {signal:AbortSignal.timeout(8000)});
console.log('HARNESS_RELEASE_CHECK health', health.status);
assert.equal(health.status, 200);
assert.equal((await health.json()).status, 'ok');
const overview = await fetch(root + '/api/harness/v1/overview', {
  headers:{Authorization:'Bearer ' + process.env.HARNESS_OPERATOR_TOKEN}, signal:AbortSignal.timeout(8000),
});
console.log('HARNESS_RELEASE_CHECK overview', overview.status);
assert.equal(overview.status, 200);
if (process.argv[5] === '1') {
  assert.ok(process.env.HARNESS_PROMOTION_CLIENT_ID && process.env.HARNESS_PROMOTION_CLIENT_SECRET);
  const forbidden = await fetch(root + '/api/harness/v1/promotions', {
    headers:{Authorization:'Bearer ' + process.env.HARNESS_OPERATOR_TOKEN}, signal:AbortSignal.timeout(6000),
  });
  assert.equal(forbidden.status, 403);
  const callback = await fetch(root + '/api/harness/v1/promotions/callback', {signal:AbortSignal.timeout(6000)});
  assert.equal(callback.status, 200);
  assert.equal(callback.headers.get('cache-control'), 'no-store');
  console.log('HARNESS_RELEASE_CHECK promotion_auth', forbidden.status);
}
const data = await overview.json();
assert.ok(Array.isArray(data.nodes) && Array.isArray(data.devices));
if (process.argv[2] !== '1') process.exit(0);
assert.equal(process.env.HARNESS_FEISHU_LOGIN_APP_ID, 'cli_aa733af7c4f89bf1');
const secret = process.env.HARNESS_FEISHU_DIRECT_APP_SECRET;
if (!secret) throw new Error('Feishu direct app secret was not mounted');
console.log('HARNESS_RELEASE_CHECK feishu_config');
let token;
try {
  token = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({app_id:process.env.HARNESS_FEISHU_LOGIN_APP_ID, app_secret:secret}),
  });
} catch (error) {
  const code = error?.cause?.code || (error?.name === 'TimeoutError' ? 'TIMEOUT' : 'UNKNOWN');
  if (/^[A-Z][A-Z_0-9]{1,38}$/.test(code)) console.log('HARNESS_RELEASE_NETWORK feishu connect', code);
  throw new Error('Feishu direct notification app API could not be reached');
}
console.log('HARNESS_RELEASE_CHECK feishu_api', token.status);
const code = (await token.json()).code;
if (!token.ok || code !== 0) {
  if (Number.isInteger(code)) console.log('HARNESS_RELEASE_CHECK feishu_api',code);
  throw new Error('Feishu rejected the direct notification app credentials');
}
console.log('HARNESS_RELEASE_CHECK feishu_ready');
if (process.argv[3] === '1') {
  const encryptKey = process.env.HARNESS_FEISHU_DIRECT_CALLBACK_ENCRYPT_KEY;
  const token = process.env.HARNESS_FEISHU_DIRECT_CALLBACK_TOKEN;
  assert.ok(encryptKey && token);
  const challenge = randomBytes(16).toString('hex');
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(encryptKey).digest(), iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify({type:'url_verification',challenge,token})), cipher.final()]).toString('base64');
  const response = await fetch(root + '/api/harness/v1/integrations/feishu/direct-handoff', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({encrypt}), signal:AbortSignal.timeout(5000),
  });
  console.log('HARNESS_RELEASE_CHECK feishu_callback', response.status);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).challenge, challenge);
}
if (process.argv[4] === '1') {
  assert.equal(process.env.HARNESS_FEISHU_HANDOFF_IMAGES, '1');
  console.log('HARNESS_RELEASE_CHECK feishu_screenshots', process.env.HARNESS_ALLOW_SCREENSHOTS === '1' ? 1 : 0);
}
JS
then
  printf 'Deployed test commit %s\n' "$GITHUB_SHA" >> "$GITHUB_STEP_SUMMARY"
else
  rollback="$(jq -cn --argjson deployment "$deployment" --arg from "$HARNESS_RELEASE_IMAGE" --arg container "$container" '
    [{op:"test",path:($container+"/name"),value:"harness"},
     {op:"test",path:($container+"/image"),value:$from},
     {op:"replace",path:($container+"/image"),value:$deployment.image}]
    + [$deployment.add | to_entries | reverse | .[]
      | ($container+"/env/"+(($deployment.envCount+.key)|tostring)) as $path
      | {op:"test",path:$path,value:.value},{op:"remove",path:$path}]
  ')"
  k patch deploy huahuo-harness --type=json -p "$rollback"
  ./kubectl -n ns-applications rollout status deploy/huahuo-harness --timeout=180s
  printf 'HARNESS_RELEASE_CHECK rollback\n'
  exit 1
fi
