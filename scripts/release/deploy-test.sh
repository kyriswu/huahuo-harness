set -euo pipefail
test -n "${KUBE_CONFIG_DATA:-}"
[[ "$HARNESS_RELEASE_IMAGE" =~ /huahuo/huahuo-harness@sha256:[a-f0-9]{64}$ ]]
export KUBECONFIG="$(mktemp)"
trap 'rm -f "$KUBECONFIG"' EXIT
chmod 600 "$KUBECONFIG"
printf '%s' "$KUBE_CONFIG_DATA" | base64 --decode > "$KUBECONFIG"
k() { ./kubectl -n ns-applications --request-timeout=20s "$@"; }
k exec -i deploy/huahuo-harness -c harness -- node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
assert.equal(process.env.HUAHUO_AUTH_ENVIRONMENT, 'test');
assert.equal(new URL(process.env.HARNESS_ADMIN_ORIGIN).origin, 'https://harness.hzkeyouxiang.cn');
const db = new DatabaseSync(process.env.HARNESS_DB_PATH, {readOnly:true});
assert.equal(db.prepare("SELECT count(*) n FROM harness_runs WHERE status IN ('running','queued')").get().n, 0,
  'Wait for current test cases to finish.');
JS
previous="$(k get deploy huahuo-harness -o jsonpath='{.spec.template.spec.containers[?(@.name=="harness")].image}')"
patch="$(jq -cn --arg from "$previous" --arg to "$HARNESS_RELEASE_IMAGE" '[{op:"test",path:"/spec/template/spec/containers/0/name",value:"harness"},{op:"test",path:"/spec/template/spec/containers/0/image",value:$from},{op:"replace",path:"/spec/template/spec/containers/0/image",value:$to}]')"
k patch deploy huahuo-harness --type=json -p "$patch"
if ./kubectl -n ns-applications rollout status deploy/huahuo-harness --timeout=180s &&
  k exec -i deploy/huahuo-harness -c harness -- node --input-type=module <<'JS'
import assert from 'node:assert/strict';
const root = 'http://127.0.0.1:4111';
const health = await fetch(root + '/healthz', {signal:AbortSignal.timeout(8000)});
assert.equal(health.status, 200);
assert.equal((await health.json()).status, 'ok');
const overview = await fetch(root + '/api/harness/v1/overview', {
  headers:{Authorization:'Bearer ' + process.env.HARNESS_OPERATOR_TOKEN}, signal:AbortSignal.timeout(8000),
});
assert.equal(overview.status, 200);
const data = await overview.json();
assert.ok(Array.isArray(data.nodes) && Array.isArray(data.devices));
JS
then
  printf 'Deployed test commit %s\n' "$GITHUB_SHA" >> "$GITHUB_STEP_SUMMARY"
else
  rollback="$(jq -cn --arg from "$HARNESS_RELEASE_IMAGE" --arg to "$previous" '[{op:"test",path:"/spec/template/spec/containers/0/image",value:$from},{op:"replace",path:"/spec/template/spec/containers/0/image",value:$to}]')"
  k patch deploy huahuo-harness --type=json -p "$rollback"
  ./kubectl -n ns-applications rollout status deploy/huahuo-harness --timeout=180s
  exit 1
fi
