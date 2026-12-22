#!/usr/bin/env bash
# Preflight a clean build, or verify the published Git commits against the same artifact.
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }

[[ ( $# == 1 || $# == 3 ) && $1 == /* && -d $1 ]] ||
  fail "Usage: check-paseo-release.sh ABSOLUTE_CANDIDATE [PREVIOUS_COMMIT PUBLISHED_COMMIT]"
candidate=$(cd "$1" && pwd -P)
case "$candidate/" in
  "$(pwd -P)/"*) fail "Candidate must be outside the source checkout" ;;
esac
remote=https://github.com/yaurora/agentmesh.git
scratch=$(mktemp -d /tmp/agentmesh-release.XXXXXXXX)
starting=false
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $starting == true ]]; then
    "${isolated[@]}" paseo daemon stop --home "$home" --timeout 15 --force >/dev/null || rc=1
  fi
  rm -rf "$scratch"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

clean=(env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch")
[[ $("${clean[@]}" paseo --version) == 0.21.3 ]] || fail "Paseo 0.21.3 required"
if [[ $# == 1 ]]; then
  head=$(git rev-parse --verify HEAD)
  build=$(node scripts/package-paseo.mjs "$candidate")
  node -e 'if (JSON.parse(process.argv[1]).revision !== process.argv[2]) process.exit(1)' "$build" "$head" ||
    fail "Release requires a clean source HEAD"
  cp -R "$candidate" "$scratch/plugin"
  (
    cd "$scratch/plugin"
    "${clean[@]}" npm ci --omit=dev --ignore-scripts --no-audit
    "${clean[@]}" npm pack --dry-run --ignore-scripts
  )

  # Rehearse the transition from the actual distribution without advancing it.
  # A shallow mirror can fetch missing history from itself once the URL is redirected.
  "${clean[@]}" git clone --quiet --single-branch --no-tags "$remote" "$scratch/dist"
  dist=("${clean[@]}" git -C "$scratch/dist")
  [[ $("${dist[@]}" branch --show-current) == paseo-plugin ]] || fail "Unexpected default Git branch"
  previous=$("${dist[@]}" rev-parse HEAD)
  "${dist[@]}" --work-tree="$candidate" add -fA -- .
  tree=$("${dist[@]}" write-tree)
  "${dist[@]}" -c user.name=preflight -c user.email=preflight@example.invalid commit -qm "Rehearse $head"
  target=$("${dist[@]}" rev-parse HEAD)
  "${dist[@]}" remote remove origin
  "${clean[@]}" git config --global "url.$scratch/dist.insteadOf" "$remote"
  clean+=(GIT_ALLOW_PROTOCOL=file)
else
  previous=$2
  target=$3
fi

for scenario in clean upgrade; do
  home="$scratch/$scenario/paseo"
  mkdir -p -m 700 "$home"
  isolated=("${clean[@]}" PASEO_HOME="$home")
  listen=$(node -e '
    const server = require("node:net").createServer();
    server.listen(0, "127.0.0.1", () => {
      console.log("127.0.0.1:" + server.address().port);
      server.close();
    });
  ')
  printf '{"pluginsEnabled":true,"daemon":{"listen":"%s","relay":{"enabled":false}}}\n' "$listen" > "$home/config.json"
  if [[ $scenario == upgrade ]]; then
    # Keep the previous build on an isolated explicit Google profile.
    isolated+=(AGENTMESH_DATA_DIR="$home/isolated-node")
    # Seed a non-default Paseo 0.21.3 settings envelope and approval-only project grant.
    mkdir -p "$home/plugin-settings/agentmesh" "$home/plugins/agentmesh"
    (umask 077
      echo '{"version":3,"values":{"allowedProjectIds":["sample"],"defaultProvider":"example","nodeTransport":"unix"}}' > "$home/plugin-settings/agentmesh/mesh.json"
      echo '[{"local":"local","localService":"paseo","peerId":"peer","service":"paseo","phase":"mutual","requestId":"db2dda98-761f-47ce-b95c-203a6cbfc850","level":"approval","projects":["sample"],"name":"peer","history":[]}]' > "$home/plugins/agentmesh/peer-links.json"
    )
  fi

  starting=true
  "${isolated[@]}" paseo daemon start --home "$home" --timeout 60 >/dev/null
  "${isolated[@]}" paseo daemon status --home "$home" --json | node -e '
    const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (s.daemonVersion !== "0.21.3" || s.listen !== process.argv[1] ||
        s.extraListeners?.length || s.relay?.enabled) process.exit(1);
  ' "$listen" || fail "Unexpected daemon version, listener or relay configuration"

  "${isolated[@]}" node scripts/check-paseo-git.mjs "$scenario" "$candidate" "$remote" "$previous" "$target"
  if [[ $scenario == clean ]]; then
    for file in "$home/plugins/agentmesh"/{bridge.token,private,runtime,runtime-*}; do
      [[ ! -e "$file" ]] || fail "Clean Paseo Native installation created Google AgentMesh state"
    done
  fi
  "${isolated[@]}" paseo daemon stop --home "$home" --timeout 15 --force >/dev/null
  starting=false
done

if [[ $# == 1 && -n ${GITHUB_OUTPUT:-} ]]; then
  printf 'previous=%s\ntree=%s\n' "$previous" "$tree" >> "$GITHUB_OUTPUT"
fi
