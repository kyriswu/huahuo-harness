set -euo pipefail
umask 077
trap 'rm -f "$dir/image.tar.gz" "$dir/image.tar" "$dir/download.cfg" "$dir/regctl.json" "$dir/import-errors" "$dir/transfer.json"' EXIT
python3 - "$dir" <<'PY'
import json,sys
from pathlib import Path
from urllib.parse import urlparse
p=Path(sys.argv[1]);v=json.loads((p/'transfer.json').read_text())
assert len(v['sha'])==64 and all(c in '0123456789abcdef' for c in v['sha'])
url=urlparse(v['url'])
assert url.scheme=='https' and url.hostname=='huahuo-test-0fu3.oss-cn-beijing.aliyuncs.com'
(p/'download.cfg').write_text('url = '+json.dumps(v['url'])+'\n')
PY
curl -fsS --retry 2 --max-time 180 --config "$dir/download.cfg" -o "$dir/image.tar.gz" 2>"$dir/import-errors"
checksum="$(jq -er '.sha' "$dir/transfer.json")"
printf '%s  %s\n' "$checksum" "$dir/image.tar.gz" | sha256sum --check --status
gzip -dc "$dir/image.tar.gz" > "$dir/image.tar"
registry=huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com
export REGCTL_CONFIG="$dir/regctl.json"
regctl=/etc/huahuo-auth-release/bin/regctl
user="$(jq -er '.user' "$dir/transfer.json")"
jq -jer '.password' "$dir/transfer.json" | "$regctl" registry login "$registry" --user "$user" --pass-stdin >/dev/null 2>"$dir/import-errors"
case "${HARNESS_RELEASE_COMPONENT:-harness}" in
  harness) tag="$registry/huahuo/huahuo-harness:git-$GITHUB_SHA" ;;
  diagnostics) tag="$registry/huahuo/huahuo-harness:diagnostics-git-$GITHUB_SHA" ;;
  *) exit 1 ;;
esac
"$regctl" image import "$tag" "$dir/image.tar" >/dev/null 2>"$dir/import-errors"
digest="$("$regctl" image digest "$tag")"
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
export HARNESS_RELEASE_IMAGE="$registry/huahuo/huahuo-harness@$digest"
printf 'Verified image imported to the private registry.\n'
