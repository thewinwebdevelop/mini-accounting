#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
service=sweet-house
project=mini-accounting-509820
region=asia-southeast1
run=(gcloud run services)
flags=(--project "$project" --region "$region")
repo="$region-docker.pkg.dev/$project/sweet-house/sweet-house"
branch=refs/heads/v.2.0.0
tip() { git ls-remote --exit-code origin "$branch" | cut -f1; }
git fetch --no-tags origin "$branch"
commit=$(git rev-parse FETCH_HEAD)
[[ "$commit" == "$(tip)" && "$commit" == "$(git rev-parse HEAD)" ]] || { echo "Checkout current origin/v.2.0.0 first" >&2; exit 1; }
describe() { "${run[@]}" describe "$service" "${flags[@]}" --format=json; }
active() {
  describe | python3 -c 'import json,sys
a=[x["revisionName"] for x in json.load(sys.stdin)["status"]["traffic"] if x.get("percent")==100]
if len(a)!=1: sys.exit("Expected a single active revision")
print(a[0])'
}
previous=$(active)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$commit" | tar -xf - -C "$tmp"
printf '%s\n' "$commit" > "$tmp/release-commit.txt"
suffix="git-${commit:0:10}-$(date -u +%H%M%S)"
revision="$service-$suffix"
probe="/api/healthz/release/$commit"
echo "Build $commit; previous revision $previous"
build=$(gcloud builds submit "$tmp" --project="$project" --config="$tmp/cloudbuild.yaml" \
  --substitutions="_IMAGE=$repo:$suffix" --async --format='value(id)')
for i in {1..120}; do
  state=$(gcloud builds describe "$build" --project="$project" --format='value(status)')
  case "$state" in SUCCESS) break;; QUEUED|WORKING|PENDING) sleep 5;; *) echo "$state" >&2; exit 1;; esac
done
[[ "$state" == SUCCESS ]]
digest=$(gcloud builds describe "$build" --project="$project" --format='value(results.images[0].digest)')
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
unchanged() {
  [[ "$(tip)" == "$commit" && "$(active)" == "$previous" ]] || { echo "Branch or live revision changed" >&2; exit 1; }
}
unchanged
expense_flags=()
if [[ -n "${EXPENSE_MCP_HASH:-}${EXPENSE_MCP_OWNER:-}" ]]; then
  [[ "$EXPENSE_MCP_HASH" =~ ^[a-f0-9]{64}$ && "$EXPENSE_MCP_OWNER" =~ ^[a-f0-9-]{36}$ ]] || exit 1
  expense_flags=("--update-env-vars=EXPENSE_MCP_HASH=$EXPENSE_MCP_HASH,EXPENSE_MCP_OWNER=$EXPENSE_MCP_OWNER")
fi
"${run[@]}" update "$service" ${expense_flags[@]+"${expense_flags[@]}"} "${flags[@]}" --image="$repo@$digest" --revision-suffix="$suffix" \
  --startup-probe="httpGet.path=$probe,httpGet.port=8080,periodSeconds=10,timeoutSeconds=5,failureThreshold=12" \
  --no-traffic --tag=release-check --quiet
candidate=$(describe | python3 -c 'import json,sys
print(next(r["url"] for r in json.load(sys.stdin)["status"]["traffic"] if r.get("tag")=="release-check" and r["revisionName"]==sys.argv[1]))' "$revision")
verify() {
  local origin="$1" route
  curl --max-time 20 -fsS "$origin$probe" | grep -q '"ok":true' || return 1
  curl --max-time 20 -fsS "$origin/" > "$tmp/menu" || return 1
  for route in consignment-costs consignment-periods lucky-consignment lucky-checklist accounting-files partner-loans google-drive; do
    grep -Fq "href=\"/$route\"" "$tmp/menu" || return 1
    [[ "$(curl --max-time 15 -sS -o /dev/null -w '%{http_code}' "$origin/$route")" =~ ^(200|302)$ ]] || return 1
  done
}
verify "$candidate"
unchanged
"${run[@]}" update-traffic "$service" "${flags[@]}" --to-revisions="$revision=100" --quiet
origin=$(describe | python3 -c 'import json,sys;print(json.load(sys.stdin)["status"]["url"])')
for i in {1..5}; do
  if verify "$origin"; then echo "Verified $revision at $origin"; exit 0; fi
  sleep 4
done
if [[ "$(active)" == "$revision" ]]; then
  "${run[@]}" update-traffic "$service" "${flags[@]}" --to-revisions="$previous=100" --quiet
fi
exit 1
