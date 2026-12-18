#!/usr/bin/env bash
# Run after the source gates on a clean commit. Never install from the release directory.
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }

[[ $# == 1 && $1 == /* && -d $1 ]] || fail "Expected one absolute empty candidate directory"
candidate=$(cd "$1" && pwd -P)
case "$candidate/" in
  "$(pwd -P)/"*) fail "Candidate must be outside the source checkout" ;;
esac
head=$(git rev-parse --verify HEAD)
build=$(node scripts/package-paseo.mjs "$candidate")
node -e 'if (JSON.parse(process.argv[1]).revision !== process.argv[2]) process.exit(1)' "$build" "$head" ||
  fail "Release requires a clean source HEAD"

scratch=$(mktemp -d /tmp/agentmesh-release.XXXXXXXX)
home="$scratch/paseo"
isolated=(env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" PASEO_HOME="$home")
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

[[ $("${isolated[@]}" paseo --version) == 0.21.3 ]] || fail "Paseo 0.21.3 required"
cp -R "$candidate" "$scratch/plugin"
(
  cd "$scratch/plugin"
  "${isolated[@]}" npm ci --omit=dev --ignore-scripts --no-audit
  "${isolated[@]}" npm pack --dry-run --ignore-scripts
)

mkdir -m 700 "$home"
listen=$(node -e '
  const server = require("node:net").createServer();
  server.listen(0, "127.0.0.1", () => {
    console.log("127.0.0.1:" + server.address().port);
    server.close();
  });
')
printf '{"pluginsEnabled":true,"daemon":{"listen":"%s","relay":{"enabled":false}}}\n' "$listen" > "$home/config.json"

starting=true
"${isolated[@]}" paseo daemon start --home "$home" --timeout 60 >/dev/null
"${isolated[@]}" paseo daemon status --home "$home" --json | node -e '
  const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (s.daemonVersion !== "0.21.3" || s.listen !== process.argv[1] ||
      s.extraListeners?.length || s.relay?.enabled) process.exit(1);
' "$listen" || fail "Unexpected daemon version, listener or relay configuration"

since=$(node -p 'new Date().toISOString()')
"${isolated[@]}" paseo plugin install "$scratch/plugin" --home "$home" --json >/dev/null
"${isolated[@]}" node scripts/verify-paseo.mjs "$candidate" "$home" "$since"

since=$(node -p 'new Date().toISOString()')
"${isolated[@]}" paseo plugin reload agentmesh --home "$home" --json >/dev/null
"${isolated[@]}" node scripts/verify-paseo.mjs "$candidate" "$home" "$since"
