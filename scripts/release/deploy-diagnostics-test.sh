set -euo pipefail
test -s "${KUBECONFIG:?}"
[[ "$HARNESS_RELEASE_COMPONENT" == diagnostics ]]
[[ "$HARNESS_RELEASE_IMAGE" =~ /huahuo/huahuo-harness@sha256:[a-f0-9]{64}$ ]]
k() { ./kubectl -n ns-applications --request-timeout=20s "$@"; }

# The same environment-specific key is provisioned into the approved Server
# configuration before enabling the connector. Never generate or rotate it
# during an image release, and never print its value.
k get secret huahuo-diagnostics-test -o json | jq -e '
  .data.SIGNING_KEY | @base64d | test("^\\S{32,256}$")
' >/dev/null
k get secret huahuo-diagnostics-test -o json | jq -e '
  .data.OPENAI_BASE_URL | @base64d | test("^https://[a-zA-Z0-9.-]+(:443)?/v1/?$")
' >/dev/null
k get secret acr-credential-secret-aggregation -o json | jq -e '.type == "kubernetes.io/dockerconfigjson"' >/dev/null
manifest="$(printf '%s\n' "$diagnostics_manifest" |
  sed "s|registry.example.com/huahuo/huahuo-harness:replace-with-diagnostics-release|$HARNESS_RELEASE_IMAGE|g")"
printf '%s\n' "$manifest" | k apply --server-side --field-manager=harness-diagnostics-test-release --dry-run=server -f - >/dev/null
printf '%s\n' "$manifest" | k apply --server-side --field-manager=harness-diagnostics-test-release -f -
./kubectl -n ns-applications rollout status deploy/huahuo-diagnostics --timeout=180s
printf 'HARNESS_RELEASE_CHECK diagnostics_rollout\n'

k exec -i deploy/huahuo-diagnostics -c diagnostics -- node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes} from 'node:crypto';
const root='http://127.0.0.1:4120';
const health=await fetch(root+'/healthz',{signal:AbortSignal.timeout(4000)});
assert.equal(health.status,200);
console.log('HARNESS_RELEASE_CHECK diagnostics_health 200');
const path='/v1/diagnostics/plan';
const body=JSON.stringify({question:'文档解析',previous:'unknown',clues:['document']});
const key=process.env.DIAGNOSTICS_TEST_SIGNING_KEY;
function headers(env, route=path, payload=body) {
  const timestamp=String(Date.now()),nonce=randomBytes(16).toString('hex');
  const signature=createHmac('sha256',key)
    .update(['POST',route,env,timestamp,nonce,createHash('sha256').update(payload).digest('hex')].join('\n')).digest('hex');
  return {'Content-Type':'application/json','x-diagnostics-environment':env,'x-diagnostics-timestamp':timestamp,
    'x-diagnostics-nonce':nonce,'x-diagnostics-signature':signature};
}
const valid=await fetch(root+path,{method:'POST',headers:headers('test'),body,signal:AbortSignal.timeout(4000)});
assert.equal(valid.status,200);
assert.equal((await valid.json()).scenario,'document');
const crossed=await fetch(root+path,{method:'POST',headers:headers('production'),body,signal:AbortSignal.timeout(4000)});
assert.equal(crossed.status,401);
console.log('HARNESS_RELEASE_CHECK diagnostics_auth 200');
assert.ok(process.env.OPENAI_API_KEY?.trim() && process.env.DIAGNOSTICS_MODEL?.startsWith('openai/'));
const chat='/v1/diagnostics/chat', empty=JSON.stringify({question:'蓝牙断开几次',history:[],facts:[]});
const response=await fetch(root+chat,{method:'POST',headers:headers('test',chat,empty),body:empty,signal:AbortSignal.timeout(4000)});
assert.equal(response.status,200);
assert.deepEqual(await response.json(),{answer:'现有记录里查不到。'});
console.log('HARNESS_RELEASE_CHECK diagnostics_chat 200');
JS

# Verify that the intended Admin workload can reach the private diagnostic
# service. This reads only the service health endpoint.
k exec deploy/huahuo-admin -c admin -- node -e 'fetch("http://huahuo-diagnostics.ns-applications.svc.cluster.local:4120/healthz",{signal:AbortSignal.timeout(4000)}).then(r=>{process.exitCode=r.ok?0:1},()=>{process.exitCode=1})'
