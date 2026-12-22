# Step 2D Live Two-Mac Chaos & Visual Acceptance Runbook (`#82`, `#83`, `#84`, `#55`, `#56`)

> **Scope Note (2026-12-20):** This runbook covers the optional/legacy `google/agentmesh` Delivery Anchor track and is **not** a mandatory startup or onboarding gate for Paseo-native [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md).

> **Target Runbook — Live two-Mac execution pending (not yet live-verified).**
> Passing the local Seam 1 contract suite (`test/step2d.test.mjs`, `13/13`) validates script and protocol wiring against an in-memory harness only; it **never** counts as live V1–V7 or `#55` Paseo Cockpit UI acceptance evidence.

Use two separate physical Macs across separate NATs on an isolated ephemeral stock `google/agentmesh` `v0.4.0` mesh: **Mac B** hosts the control plane/router (`agentmesh-one` over Cloudflare Tunnel), Always-On Delivery Anchor (`agentmesh-anchor`, `19` MCP tools), Cockpit (`operator`), and Worker/Verifier B; **Mac A** connects via a phone hotspot (separate NAT) and hosts Worker A (plus single-node verifier in `V6-prefer`), synchronized via a Paseo paired host or dual-Mac shells.

---

## 1. Status, Baseline & Target Topology

- **Execution status:** **Target Runbook (live two-Mac execution pending — not yet live-verified).**
- **Baseline revision:** `feat/delivery-network-v2` at `20358a2`+ (`#82` `3ee9df9`, `#83` `4eb610c`, `#84` `20358a2`, plus [`scripts/step2d-chaos.mjs`](../../scripts/step2d-chaos.mjs) and [`test/step2d.test.mjs`](../../test/step2d.test.mjs)) after `npm run build`.
- **Acceptance scope:**
  - **V1–V6 (`#82`, `#83`):** `19`-tool Anchor MCP contract (`+anchor_claim_verification`, `+anchor_submit_verdict`, `+anchor_list_workers`), cross-peer independent verification + `<512 KiB` evidence download + automated bounded repair loops, Watchdog `verifying` lease expiry & live `409 EPOCH_FENCED` zombie fencing, `budget_exhausted` escalation retry extension, `requireHumanResultReview` (`request_changes` -> `accept`) gating `refs/agentmesh/accepted/<goalId>/<taskId>`, and single-node `prefer_different_peer` (`same_peer_fresh_worktree`) vs `strict_different_peer` isolation.
  - **V7 (`#56`, `#84`, `#55`):** Isolated packaging + `verify-paseo.mjs` provenance verification (`package-and-verify`) and human Paseo Cockpit UI Desktop + Mobile/compact visual sign-off (`#55`).

```text
┌─────────────────────────────────────────────────────────────┐
│ Mac B (Home / Office NAT)                                   │
│  • agentmesh-one (--tunnel cloudflare --no-join-token)      │
│  • agentmesh-anchor (127.0.0.1:18790, 19 MCP tools)         │
│  • node-anchor   (advertises mcp://anchor only)             │
│  • node-cockpit  (operator peerId + Ed25519 identity)       │
│  • node-worker-b (cross-peer Worker/Verifier B)             │
└──────────────────────────┬──────────────────────────────────┘
                           │ <tunnel-url> (Cloudflare Tunnel + Noise libp2p)
┌──────────────────────────┴──────────────────────────────────┐
│ Mac A (Phone Hotspot — Separate NAT)                        │
│  • node-worker-a (Worker A producer; V6-prefer verifier)    │
└─────────────────────────────────────────────────────────────┘
```

### Verified CLI Reference

Every command and kebab-case flag below matches [`scripts/step2d-chaos.mjs`](../../scripts/step2d-chaos.mjs), [`scripts/step1d-chaos.mjs`](../../scripts/step1d-chaos.mjs), and [`packages/mesh-anchor/src/cli.ts`](../../packages/mesh-anchor/src/cli.ts) verbatim:

- **`node scripts/step2d-chaos.mjs`:**
  - `preflight [--bin-dir <abs-dir>] [--allow-dev]` *(live acceptance requires `ok: true` and `stockV04: true` without `--allow-dev`)*
  - `init-repo --repo-dir <empty-abs-dir-outside-repo-and-dist-paseo>`
  - `v1-verify-19 --node-dir <abs-dir> [--port <1-65535>] --identity-dir <abs-dir> --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] [--worker-a "<peerId>=<pubKey>"] [--worker-b "<peerId>=<pubKey>"]`
  - `run-scenario --node-dir <abs-dir> [--port <1-65535>] --identity-dir <abs-dir> --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --scenario <v2|v3|v4|v5|v6-prefer|v6-strict> --repo-id <slug> --base-commit <sha> --worker-a "<peerId>=<pubKey>" [--worker-b "<peerId>=<pubKey>"] [--anchor-git-dir <abs-bare-mirror>] [--lease-ttl-ms <30000..300000>] [--lease-grace-ms <1000..60000>] [--poll-ms <ms>] [--timeout-ms <ms>] [--strict-hold-ms <ms>]`
  - `worker --node-dir <abs-dir> [--port <1-65535>] --identity-dir <abs-dir> --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --repo-dir <abs-non-bare-checkout> [--work-dir <abs-dir-outside-repo>] [--poll-ms <ms>] [--heartbeat-ms <ms>] [--timeout-ms <ms>] [--fail-rounds <0..10>] [--max-completions <n>]`
  - `verifier --node-dir <abs-dir> [--port <1-65535>] --identity-dir <abs-dir> --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --repo-dir <abs-non-bare-checkout> [--work-dir <abs-dir-outside-repo>] [--poll-ms <ms>] [--heartbeat-ms <ms>] [--timeout-ms <ms>] [--mode <normal|crash-after-claim|zombie-fence>] [--max-verdicts <n>]`
  - `package-and-verify [--stage-dir <empty-abs-dir-outside-dist-paseo>] [--paseo-home <abs-dir> --since <UTC-ISO>]` *(run from repository root; supply `--paseo-home` and `--since` together or omit both; any explicit `--stage-dir` must always point to an empty directory)*
- **`node scripts/step1d-chaos.mjs`:**
  - `identity --data-dir <abs-dir>`
- **`node packages/mesh-anchor/dist/src/cli.js`:**
  - `init-config --data-dir <dir> --peer-id <peerId> --operator "<peerId>=<pubKey>" [--operator ...] [--port <1-65535>]`
  - `start --data-dir <dir>`
  - `status --data-dir <dir>`

---

## 2. Preflight, Topology & Synthetic Repository Preparation

### 2.1 Isolation & Stock `google/agentmesh` `v0.4.0` Preflight (Both Macs)

1. **Never touch user state or shipping artifacts:** Keep personal Paseo state, mesh configuration, pre-existing local `agentmesh-node` binaries, the main repository checkout, and `dist/paseo/` completely untouched.
2. **Allocate isolated run directories (`0o700`)** on **both Mac B and Mac A** (and set `umask 077` plus `export RUN="<this-mac-run-dir>"` at the top of every additional terminal):

```sh
umask 077
RUN="$(mktemp -d)"
mkdir -p "$RUN/dl" "$RUN/bin"
printf 'RUN=%s\n' "$RUN"

npm ci --ignore-scripts
npm run build
```

3. Download official `v0.4.0` binaries (`agentmesh_Darwin_arm64.tar.gz` or `agentmesh_Darwin_x86_64.tar.gz`) and `checksums.txt`, verify SHA-256 checksums literally **before** extraction, and verify `preflight`:

```sh
ARCH="$(uname -m)"
[ "$ARCH" = "arm64" ] && TARBALL="agentmesh_Darwin_arm64.tar.gz" || TARBALL="agentmesh_Darwin_x86_64.tar.gz"
BASE_URL="https://github.com/google/agentmesh/releases/download/v0.4.0"

curl -fsSL "$BASE_URL/checksums.txt" -o "$RUN/dl/checksums.txt" \
  && curl -fsSL "$BASE_URL/$TARBALL" -o "$RUN/dl/$TARBALL" \
  && awk -v f="$TARBALL" '$2 == f' "$RUN/dl/checksums.txt" | (cd "$RUN/dl" && shasum -a 256 -c -) \
  && tar -xzf "$RUN/dl/$TARBALL" -C "$RUN/bin" agentmesh-node agentmesh-one \
  && chmod 700 "$RUN/bin/agentmesh-node" "$RUN/bin/agentmesh-one"

node scripts/step2d-chaos.mjs preflight --bin-dir "$RUN/bin"
```

**Gate:** `ok` MUST be `true`, and both `agentmesh-node` and `agentmesh-one` MUST report `version: "0.4.0"` and `stockV04: true` (`isStockV04` strictly rejects `0.4.1`, `dirty`, and `devel`). Do **not** pass `--allow-dev` for live acceptance (use `--allow-dev` only for local non-release development diagnostics; if `cloudflared` is missing, install via `"$RUN/bin/agentmesh-one" --data-dir "$RUN/one" --tunnel-install` and link it into `"$RUN/bin/cloudflared"`).

### 2.2 Mac B Setup (`agentmesh-one` + `agentmesh-anchor` + Cockpit + Worker B)

1. **Terminal B1 — start `agentmesh-one` with `--no-join-token` over Cloudflare Tunnel:**

```sh
umask 077
export RUN='<mac-b-run-dir>'
"$RUN/bin/agentmesh-one" \
  --data-dir "$RUN/one" \
  --bind-address 127.0.0.1 \
  --port 0 \
  --tunnel cloudflare \
  --no-join-token
```

Record the printed local port (`ONE_PORT`) and public Cloudflare tunnel URL (`TUNNEL_URL`).

2. **Terminal B2 — mint single-use bootstrap tokens, generate Ed25519 identities, and join/start 3 Mac B nodes:**

```sh
umask 077
export RUN='<mac-b-run-dir>'
export ONE_PORT='<local-port>'
export TUNNEL_URL='<tunnel-url>'

for name in anchor cockpit worker-b worker-a; do
  "$RUN/bin/agentmesh-one" token create \
    --server "http://127.0.0.1:$ONE_PORT" \
    --data-dir "$RUN/one" \
    --role mesh:role:node \
    --ttl-hours 2 \
    --max-usages 1 > "$RUN/t-$name.txt"
  chmod 600 "$RUN/t-$name.txt"
done

COCKPIT_PUBKEY="$(node scripts/step1d-chaos.mjs identity --data-dir "$RUN/id-cockpit" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"
WORKER_B_PUBKEY="$(node scripts/step1d-chaos.mjs identity --data-dir "$RUN/id-worker-b" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"

for name in anchor cockpit worker-b; do
  mkdir -m 700 "$RUN/node-$name"
  "$RUN/bin/agentmesh-node" join "$TUNNEL_URL" \
    --data-dir "$RUN/node-$name" \
    --bootstrap-token-path "$RUN/t-$name.txt" \
    && rm -f "$RUN/t-$name.txt"
  "$RUN/bin/agentmesh-node" run \
    --data-dir "$RUN/node-$name" \
    --reachability private \
    --announce-private=false \
    --monitor-interval 15s \
    --bind-addr "" \
    --listen /ip4/0.0.0.0/udp/0/quic-v1 \
    --listen /ip4/0.0.0.0/tcp/0 \
    --daemonize
done

peer_of() {
  curl -sf --unix-socket "$1/agentmesh.sock" http://localhost/mesh/identity \
    | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).peer_id'
}
ANCHOR_PEER_ID="$(peer_of "$RUN/node-anchor")"
COCKPIT_PEER_ID="$(peer_of "$RUN/node-cockpit")"
WORKER_B_PEER_ID="$(peer_of "$RUN/node-worker-b")"
```

3. **Terminal B3 — initialize and start `agentmesh-anchor` before restarting `node-anchor`:**

```sh
umask 077
export RUN='<mac-b-run-dir>'
ANCHOR_PUBKEY="$(node packages/mesh-anchor/dist/src/cli.js init-config \
  --data-dir "$RUN/anchor" \
  --peer-id "$ANCHOR_PEER_ID" \
  --operator "$COCKPIT_PEER_ID=$COCKPIT_PUBKEY" \
  --port 18790 | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"

node packages/mesh-anchor/dist/src/cli.js start --data-dir "$RUN/anchor"
```

Back in Terminal B2, verify `status` shows `"locked": true`, copy the generated node service config (`chmod 600`) **only** to `$RUN/node-anchor/agentmesh-node.yaml`, restart `node-anchor` with `--config`, and apply a least-privilege policy on `agentmesh-one` admitting only the Step 2D peer IDs:

```sh
node packages/mesh-anchor/dist/src/cli.js status --data-dir "$RUN/anchor"
cp "$RUN/anchor/agentmesh-node.yaml" "$RUN/node-anchor/agentmesh-node.yaml" \
  && chmod 600 "$RUN/node-anchor/agentmesh-node.yaml"
kill "$(cat "$RUN/node-anchor/agentmesh-node.pid")"
"$RUN/bin/agentmesh-node" run \
  --data-dir "$RUN/node-anchor" \
  --config "$RUN/node-anchor/agentmesh-node.yaml" \
  --reachability private \
  --announce-private=false \
  --monitor-interval 15s \
  --bind-addr "" \
  --listen /ip4/0.0.0.0/udp/0/quic-v1 \
  --listen /ip4/0.0.0.0/tcp/0 \
  --daemonize
```

### 2.3 Mac A Setup (Separate NAT via Phone Hotspot -> Worker A) & Rate-Limit Protection

1. Switch Mac A to a **phone hotspot** (confirm distinct SHA-256 public egress hash vs. Mac B and `tailscaleActive: false`), transfer Mac A's single-use bootstrap token to `$RUN/t-worker-a.txt` (`chmod 600`), and delete the copy on Mac B immediately.
2. On Mac A, generate Worker A's Ed25519 identity, join `$TUNNEL_URL` (deleting the consumed token immediately), start `node-worker-a` with `--reachability private`, and admit `WORKER_A_PEER_ID` in Mac B's Step 2D mesh policy:

```sh
umask 077
export TUNNEL_URL='<tunnel-url>'
WORKER_A_PUBKEY="$(node scripts/step1d-chaos.mjs identity --data-dir "$RUN/id-worker-a" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"

mkdir -m 700 "$RUN/node-worker-a"
"$RUN/bin/agentmesh-node" join "$TUNNEL_URL" \
  --data-dir "$RUN/node-worker-a" \
  --bootstrap-token-path "$RUN/t-worker-a.txt" \
  && rm -f "$RUN/t-worker-a.txt"

"$RUN/bin/agentmesh-node" run \
  --data-dir "$RUN/node-worker-a" \
  --reachability private \
  --announce-private=false \
  --monitor-interval 15s \
  --bind-addr "" \
  --listen /ip4/0.0.0.0/udp/0/quic-v1 \
  --listen /ip4/0.0.0.0/tcp/0 \
  --daemonize

WORKER_A_PEER_ID="$(curl -sf --unix-socket "$RUN/node-worker-a/agentmesh.sock" http://localhost/mesh/identity \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).peer_id')"
```

> **Stock `v0.4.0` Handshake Rate-Limit Protection:** Bursting `3` or more short-lived `AnchorRpcClient` CLI invocations from the same node within `< 1s` can trigger stock `google/agentmesh` `v0.4.0`'s `[AuthN] Handshake rate limit exceeded` error. Reuse a single long-lived process (such as `run-scenario`, `worker`, `verifier`) or space sequential short CLI probes (`v1-verify-19`, negative pin checks, manual `AnchorRpcClient` calls) by **`2–3s`**.
>
> **IP-Change & Roaming Resilience (`#85`):** Run roaming, VPN, and phone-hotspot nodes under process supervision with wildcard `--listen /ip4/0.0.0.0/udp/0/quic-v1 --listen /ip4/0.0.0.0/tcp/0`, `--bind-addr ""` (or loopback `127.0.0.1`), `--reachability private`, `--announce-private=false`, and `--monitor-interval 15s` so stale LAN/`utun*`/CGNAT/proxy virtual IPs are not advertised alongside `/p2p-circuit`. Startup `Listening on:` logs are a one-time snapshot—diagnose IP or interface transitions via `"$RUN/bin/agentmesh-node" debug network-info --data-dir "$RUN/node-..."` and `debug mesh-info` (see [`agentmesh-capabilities.md`](../architecture/agentmesh-capabilities.md#node-ip--interface-change-resilience-85)).

### 2.4 Synthetic Target Repository (`init-repo`)

Run `init-repo` on **Mac B** into an empty `$RUN/repo` directory strictly outside the main repository checkout and `dist/paseo/`, then transfer a read-only bundle of `main` to Mac A so both hosts share the identical `BASE_COMMIT` SHA (`REPO_ID="step2d/chaos-target"`):

```sh
# Mac B:
BASE_COMMIT="$(node scripts/step2d-chaos.mjs init-repo --repo-dir "$RUN/repo" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).baseCommit')"
REPO_ID="step2d/chaos-target"
mkdir -m 700 "$RUN/work"
git -C "$RUN/repo" bundle create "$RUN/step2d-base.bundle" main
ANCHOR_GIT_DIR="$RUN/anchor/git/$(printf '%s' "$REPO_ID" | shasum -a 256 | awk '{print $1}').git"

# Transfer "$RUN/step2d-base.bundle" to Mac A "$RUN/step2d-base.bundle", then on Mac A:
git clone --branch main "$RUN/step2d-base.bundle" "$RUN/repo" && rm -f "$RUN/step2d-base.bundle"
mkdir -m 700 "$RUN/work"
test "$(git -C "$RUN/repo" rev-parse HEAD)" = "$BASE_COMMIT"
```

Export shared pins in Terminal B2 / B4 and Mac A:

```sh
export WORKER_A_PIN="$WORKER_A_PEER_ID=$WORKER_A_PUBKEY"
export WORKER_B_PIN="$WORKER_B_PEER_ID=$WORKER_B_PUBKEY"
```

---

## 3. Live Acceptance Matrix (V1–V7) & `#55` Visual Checklist

> **Execution order note:** Run **V1–V5** before **V6**. `run-scenario --scenario v6-prefer` and `--scenario v6-strict` remove `--worker-b` on the Anchor so only Worker A remains registered. If re-running V1–V5 afterward, re-admit Worker B with `anchor_readmit_worker`.

### V1 — 19-Tool Anchor Contract, Worker Registration & Header Stripping (`#82`)

On Mac B Cockpit (wait `2–3s` before running the negative key-pin check):

```sh
node scripts/step2d-chaos.mjs v1-verify-19 \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" | tee "$RUN/v1.json"

sleep 3
# Negative check (must exit 1 with ok: false when anchor-key mismatches):
node scripts/step2d-chaos.mjs v1-verify-19 \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$WORKER_A_PUBKEY" \
  --service anchor
```

**Pass criteria:**
- `v1.json` exits `0` with `ok: true`, `toolCount: 19` (explicitly verifying `anchor_claim_verification`, `anchor_submit_verdict`, `anchor_list_workers`, `anchor_readmit_worker`), `workersCount: 2`, `freshWorkers: 2`, `caller_header_stripped` `ok: true`, `spoof_rejected` `ok: true`, and `transportPath` recorded.
- Mismatched `--anchor-key` probe fails closed (`ok: false`, exit code `1`).

---

### V2 — Cross-Peer Initial Failure, `<512 KiB` Evidence Download & Bounded Repair (`#82`, `#83`)

1. **Terminal B4 (Mac B — Scenario coordinator):**

```sh
node scripts/step2d-chaos.mjs run-scenario \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --scenario v2 \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" \
  --anchor-git-dir "$ANCHOR_GIT_DIR" | tee "$RUN/v2-scenario.jsonl"
```

2. **Mac A (Worker A — fails Round 0, succeeds Round 1):**

```sh
node scripts/step2d-chaos.mjs worker \
  --node-dir "$RUN/node-worker-a" \
  --identity-dir "$RUN/id-worker-a" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --fail-rounds 1 \
  --max-completions 2 | tee "$RUN/v2-worker-a.jsonl"
```

3. **Terminal B2 (Mac B — Independent Verifier B):**

```sh
node scripts/step2d-chaos.mjs verifier \
  --node-dir "$RUN/node-worker-b" \
  --identity-dir "$RUN/id-worker-b" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --mode normal \
  --max-verdicts 2 | tee "$RUN/v2-verifier-b.jsonl"
```

**Pass criteria:**
- Round 0 fails (`STEP2D FAIL`, exit `1`) on Verifier B (`independence: "different_peer"`); `run-scenario` downloads `<512 KiB` sanitized evidence blob (`evidenceRead: true`, SHA-256 verified equal to `"STEP2D FAIL"`, emits `repair_evidence_verified`).
- Anchor automatically enters `repairing` (`repairRound: 1`), Worker A pushes Round 1 (`FIXED`), Verifier B passes Round 1 (`STEP2D PASS`), and Anchor promotes `refs/agentmesh/accepted/<goalId>/<taskId>` (`ok: true`, `verdicts: 2`, `verdicts[0].candidateHeadSha !== acceptedHeadSha`).

---

### V3 — Verifying Lease Expiry (`Epoch 1 -> 2 -> 3`) & Live `409 EPOCH_FENCED` Rejection (`#82`)

Track the exact three-epoch lifecycle: **Epoch 1** (Worker A execution) → **Epoch 2** (Verifier B initial verification claim in `verifying`) → **Epoch 3** (Anchor Watchdog lease expiry or active fencing increments `verifying` attempt to Epoch 3, completed by resumed Verifier B). Exercise **both** paths:

1. **Start Mac B coordinator (`leaseTtlMs=30000`, `leaseGraceMs=5000`) & Mac A Worker A:**

```sh
# Terminal B4 (Mac B):
node scripts/step2d-chaos.mjs run-scenario \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --scenario v3 \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" \
  --anchor-git-dir "$ANCHOR_GIT_DIR" \
  --lease-ttl-ms 30000 \
  --lease-grace-ms 5000 | tee "$RUN/v3-scenario.jsonl"

# Mac A (Worker A):
node scripts/step2d-chaos.mjs worker \
  --node-dir "$RUN/node-worker-a" \
  --identity-dir "$RUN/id-worker-a" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --fail-rounds 0 \
  --max-completions 1
```

2. **V3a — Live `409 EPOCH_FENCED` zombie verifier path:** Run `verifier --mode zombie-fence --heartbeat-ms 3000` on Mac B; wait for `{"event":"verification_claimed","epoch":2,...}` followed by `{"event":"verification_running"}` (confirming bundle download completed and the abort listener is registered), then from Mac B Cockpit call `anchor_remove_worker` followed by `anchor_readmit_worker` (`AnchorRpcClient.removeWorker` + `readmitWorker`) on `WORKER_B_PEER_ID` *before* the `30s` local lease deadline expires.

```sh
node scripts/step2d-chaos.mjs verifier \
  --node-dir "$RUN/node-worker-b" \
  --identity-dir "$RUN/id-worker-b" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --mode zombie-fence \
  --heartbeat-ms 3000 | tee "$RUN/v3-zombie.jsonl"
```

Confirm `v3-zombie.jsonl` receives signed `409 EPOCH_FENCED`, halts via `stopVerification(..., "epoch_fenced")`, and exits `0` with `{"event":"verification_fenced","reason":"epoch_fenced"}` and `{"ok":true,"stopped":"epoch_fenced"}`. Then start the replacement verifier (`--mode normal --max-verdicts 1`) to complete at `epoch: 3`:

```sh
node scripts/step2d-chaos.mjs verifier \
  --node-dir "$RUN/node-worker-b" \
  --identity-dir "$RUN/id-worker-b" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --mode normal \
  --max-verdicts 1 | tee "$RUN/v3-resumer.jsonl"
```

3. **V3b — Natural Watchdog `verifying` lease expiry path (repeat V3 with `--mode crash-after-claim`):** Instead of `zombie-fence` + removal, run Mac B `verifier --mode crash-after-claim` so it claims Epoch 2 and exits (`{ ok: true, crashed: true, epoch: 2 }`). Wait `> 35s` (`leaseTtlMs + leaseGraceMs`) for Anchor Watchdog to expire the `verifying` lease (`attempts.status === "lease_expired"`), then run `--mode normal --max-verdicts 1` to claim Epoch 3 and verify `v3-scenario.jsonl` completes with `ok: true`, `epoch: 3`, and `acceptedRef` promoted.

---

### V4 — `budget_exhausted` Escalation & `retry` (`maxRepairRounds: 1 -> 2`) (`#82`)

1. Start `run-scenario --scenario v4` on Mac B (`submitGoal` sets `maxRepairRounds: 1`), `worker --fail-rounds 2 --max-completions 3` on Mac A, and `verifier --mode normal --max-verdicts 3` on Mac B:

```sh
# Terminal B4 (Mac B):
node scripts/step2d-chaos.mjs run-scenario \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --scenario v4 \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" \
  --anchor-git-dir "$ANCHOR_GIT_DIR" | tee "$RUN/v4-scenario.jsonl"
```

*(Run Mac A `worker ... --fail-rounds 2 --max-completions 3` and Mac B `verifier ... --mode normal --max-verdicts 3` concurrently.)*

**Pass criteria:**
- Rounds 0 and 1 fail verification, halting the task in `escalated` (`open` `budget_exhausted` escalation).
- `run-scenario` resolves via `resolveEscalation({ decision: "retry", note: "Apply FIXED target" }, maxRepairRounds: 2)` (`budget_extended` event), passing `operatorGuidance` to Round 2 (`repairRound: 2`).
- Round 2 passes independent verification, finishing with `ok: true`, `repairRound: 2`, `verdicts: 3`, and `acceptedRef` promoted.

---

### V5 — `requireHumanResultReview` (`request_changes` -> `accept`) Ref Promotion Gate (`#82`)

1. Start `run-scenario --scenario v5 --anchor-git-dir "$ANCHOR_GIT_DIR"` on Mac B, `worker --fail-rounds 0 --max-completions 2` on Mac A, and `verifier --mode normal --max-verdicts 2` on Mac B:

```sh
# Terminal B4 (Mac B):
node scripts/step2d-chaos.mjs run-scenario \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --scenario v5 \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" \
  --anchor-git-dir "$ANCHOR_GIT_DIR" | tee "$RUN/v5-scenario.jsonl"
```

**Pass criteria:**
- After Pass 1 (`repairRound: 0`), task enters `escalated` (`result_review`); bare mirror check (`verifyRef`) confirms `refs/agentmesh/accepted/<goalId>/<taskId>` does **not** exist yet.
- `request_changes` (`note: "Append REV2 line"`, `changes_requested` event) returns task to `repairing` (`repairRound: 1`) with `acceptedRef` still absent; Worker A produces a distinct Round 1 `candidateHeadSha` (`FIXED\nREV2\n`).
- After Pass 2, `accept(approvedHeadSha)` (`result_accepted` event) atomically creates `refs/agentmesh/accepted/<goalId>/<taskId>` matching `task.acceptedHeadSha` in `--anchor-git-dir` (`ok: true`, `verdicts: 2`).

---

### V6 — Single-Node `prefer_different_peer` Fallback vs. `strict_different_peer` (`#82`, `#83`)

1. **V6a (`--scenario v6-prefer` — sole worker `same_peer_fresh_worktree`):** Run `run-scenario --scenario v6-prefer` on Mac B (passing `--worker-a "$WORKER_A_PIN" --worker-b "$WORKER_B_PIN"` removes Worker B on Anchor so only Worker A stays registered). Run **both** `worker --fail-rounds 0 --max-completions 1` and `verifier --mode normal --max-verdicts 1` on **Mac A** (both using fresh detached worktrees in `$RUN/work` outside `$RUN/repo`):

```sh
# Mac B:
node scripts/step2d-chaos.mjs run-scenario \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --scenario v6-prefer \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" \
  --anchor-git-dir "$ANCHOR_GIT_DIR" | tee "$RUN/v6a-scenario.jsonl"
```

**Pass criteria (V6a):** `ok: true`, `independence: "same_peer_fresh_worktree"`, `verdicts: 1`, `acceptedRef` promoted cleanly without touching Mac A's `$RUN/repo` checkout.

2. **V6b (`--scenario v6-strict` — zero self-verification & clean cancellation):** Run `run-scenario --scenario v6-strict --strict-hold-ms 8000` on Mac B and `worker --fail-rounds 0 --max-completions 1` on Mac A (verify a Mac A verifier poll receives `task: null`, never self-verifying):

```sh
# Mac B:
node scripts/step2d-chaos.mjs run-scenario \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --scenario v6-strict \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --strict-hold-ms 8000 | tee "$RUN/v6b-scenario.jsonl"
```

**Pass criteria (V6b):** Task holds in `verifying` with zero claims and zero verdicts for `>= 8000 ms`, then cancels cleanly (`ok: true`, `heldVerifying: true`, `verdicts: 0`, `canceled: true`).

---

### V7 — Isolated Packaging (`#56`) & `#55` Paseo Cockpit UI Visual Acceptance

#### V7a — `package-and-verify` (from repo root, outside `dist/paseo/`)

```sh
STAGE="$(mktemp -d)"
node scripts/step2d-chaos.mjs package-and-verify --stage-dir "$STAGE" | tee "$RUN/v7-stage.json"
```

*(Optional live Paseo install provenance probe)* Start a disposable Paseo daemon in an isolated `$RUN/paseo` home, record `TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`, and install the staged package from `"$STAGE"`. Because `package-and-verify` unconditionally runs `runPackageCheck` (which requires any explicit `--stage-dir` to be **empty**), **omit `--stage-dir`** on this verification pass so it creates and cleans an isolated temporary staging directory for reproducible build comparison, or run `scripts/verify-paseo.mjs` directly against the already-populated `"$STAGE"`:

```sh
# Option A: reproducible re-stage in an automatic clean temp dir + verify running daemon
node scripts/step2d-chaos.mjs package-and-verify \
  --paseo-home "$RUN/paseo" \
  --since "$TS" | tee "$RUN/v7-verify.json"

# Option B: verify the running daemon directly against the existing populated $STAGE directory
# node scripts/verify-paseo.mjs "$STAGE" "$RUN/paseo" "$TS"
```

**Pass criteria (V7a):** `ok: true`, `dryRunPackOk: true`, `sha256` printed, `dist/paseo/` byte-for-byte untouched, and (when Paseo home is supplied) `verify-paseo.mjs` `status: "match"` (`installationVerified: true`).

#### V7b — `#55` Human Paseo Cockpit UI Visual Checklist (Desktop Wide & Mobile/Compact, Dark & Light)

Drive a disposable Paseo Desktop/Web/Mobile UI against `$RUN/node-cockpit` and `$RUN/node-worker-a` / `$RUN/node-worker-b` and verify every surface on both **wide (Desktop)** and **compact (Mobile)** layouts in **Light** and **Dark** themes:

- [ ] **Approved navigation (amended D4).** Compare against the [final canvas](../design/README.md) and record [UI-01, UI-02 and UI-05–09](../specs/acceptance.md#pulse-mesh) separately. On the ready execution network, confirm Machines, Tasks and Settings in order. Native opens Machines with only Settings alongside. Check that neither runtime shows Overview. [ADR-0017](../adr/0017-mesh-only-plugin.md) removes Teams from both paths. Confirm selection survives layout changes. A build showing a fifth Cockpit tab fails this target.
- [ ] **Explorer.** Open the project workspace from Tasks. Confirm one Mesh tasks panel in the correct workspace. Switch projects and verify the task list changes. Check the native diff and authorized chat. Confirm no Delivery panel, milestone scan or plugin goal composer.
- [ ] **Worker Role Awareness:** Relevant Anchor readiness, escalations, failovers and active execution/verification details render cleanly without truncation or horizontal overflow.
- [ ] **Plan review:** Verify a request from native Paseo chat retains the Goal contract (`repoId`, `baseCommit`, criteria, `maxAttempts`, `maxRepairRounds`, `verification` mode/independence/executor/`requireHumanResultReview`) with clear validation errors on bad input.
- [ ] **Autonomous Trajectory & Independence Badges:** Goal Inspector displays task state, epoch, `Repair round X / Y` pill, `different_peer` vs. `same_peer_fresh_worktree` independence badge clearly, candidate head SHA, and verifier check rows.
- [ ] **5-Kind Exception Inbox & Deep Links:** Inbox surfaces `budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, and `result_review` cards cleanly; tapping a Paseo notification opens the authorized decision in Tasks for `{ goalId, escalationId }`.
- [ ] **Evidence Preview Modal:** Clicking inspect on an evidence digest loads sanitized bounded evidence via `anchor.goal-evidence` without leaking raw paths or credentials.
- [ ] **Settings → Advanced → Anchor configuration and identity:** Shows `anchorRole`, `anchorPeerId`, `anchorPublicKey`, `anchorServiceName`, interactive `repoMap` editor, and local Ed25519 installation public-key card (copyable public key only; zero private keys or tokens exposed).

---

## 4. Strict Redaction Checklist, Pending Evidence Template & Teardown

### 4.1 Zero-Secret Redaction Rules

Before adding evidence to [`docs/architecture/design.md`](../architecture/design.md), `AGENTS.md`, or GitHub issues (`#82`–`#84`, `#55`, `#56`):

- **NEVER include:** bearer/bootstrap/admin tokens, Ed25519 private or public keys, real peer IDs, Cloudflare tunnel URLs, OS temporary or user-home filesystem paths, raw public/LAN IP addresses, or private goal/prompt objective text.
- **ONLY include:** branch/commit SHAs, tool/Node/Paseo/OS versions, sanitized JSON outcomes/counts/timings, SHA-256 package digests, and explicit open vs. verified gaps.

### 4.2 Pending Sanitized Evidence Template

```markdown
### Step 2D Live Two-Mac Chaos & Visual Acceptance Evidence (<YYYY-MM-DD>)

- **Build & versions:** `feat/delivery-network-v2` @ `<git-sha>`, Node `<v22+/v24>`, official stock `google/agentmesh` `v0.4.0` (`stockV04: true`, SHA-256 verified), Paseo `<version>`.
- **Topology:** Physical Mac B (`agentmesh-one --tunnel cloudflare --no-join-token`, `agentmesh-anchor`, Cockpit, Worker/Verifier B) ↔ physical Mac A on phone hotspot (distinct public egress SHA-256 hash, `tailscaleActive: false`).
- **V1 (`#82`):** `v1-verify-19` `ok: true`, `toolCount: 19`, `workersCount: 2`, `freshWorkers: 2`, `caller_header_stripped: true`, `spoof_rejected: true`, `transportPath: "<relay|unknown>"`; mismatched `--anchor-key` failed closed (`exit 1`).
- **V2 (`#82`, `#83`):** Cross-peer Round 0 failed (`different_peer`), `<512 KiB` sanitized evidence blob SHA-256 verified (`evidenceRead: true`), Round 1 auto-repaired (`repairRound: 1`), `verdicts: 2`, `acceptedRef` promoted.
- **V3 (`#82`):** Live `zombie-fence` received `409 EPOCH_FENCED` (`stopped: "epoch_fenced"`); `crash-after-claim` Watchdog expired Epoch 2 `verifying` lease -> resumed Verifier B completed at `epoch: 3` (`acceptedRef` promoted).
- **V4 (`#82`):** `maxRepairRounds: 1` hit `budget_exhausted` -> `retry` extended to `maxRepairRounds: 2` with guidance -> Round 2 passed (`verdicts: 3`, `acceptedRef` promoted).
- **V5 (`#82`):** `requireHumanResultReview: true` kept `acceptedRef` absent after Pass 1 -> `request_changes` drove Round 1 (`candidateHeadSha` changed) -> `accept` promoted `refs/agentmesh/accepted/...`.
- **V6 (`#82`, `#83`):** `v6-prefer` completed single-node (`independence: "same_peer_fresh_worktree"`, `verdicts: 1`); `v6-strict` held `verifying` (`verdicts: 0`) and canceled cleanly (`canceled: true`).
- **V7 & `#55` (`#56`, `#84`, `#55`):** `package-and-verify` `ok: true`, `dryRunPackOk: true`, `installationVerified: true`, `sha256: <digest>`, `dist/paseo/` untouched; `#55` Cockpit UI wide/compact + light/dark visual checklist passed.
```

### 4.3 Teardown Checklist (Both Macs)

Run on **Mac B**:

```sh
# 1. Stop Anchor cleanly (Ctrl-C or SIGTERM in Terminal B3) and confirm unlocked
node packages/mesh-anchor/dist/src/cli.js status --data-dir "$RUN/anchor"

# 2. Stop disposable Mac B agentmesh-node daemons
for name in anchor cockpit worker-b; do
  [ -f "$RUN/node-$name/agentmesh-node.pid" ] && kill "$(cat "$RUN/node-$name/agentmesh-node.pid")" || true
done

# 3. Stop foreground agentmesh-one (and cloudflared child) in Terminal B1 via Ctrl-C
# 4. Stop disposable Paseo test daemon if V7 live check ran:
# paseo daemon stop --home "$RUN/paseo"

# 5. Clean isolated worktrees and directories (leaving dist/paseo/ and user homes untouched)
[ -d "$RUN/repo" ] && git -C "$RUN/repo" worktree prune || true
rm -rf "$RUN" "$STAGE"
```

Run on **Mac A**:

```sh
[ -f "$RUN/node-worker-a/agentmesh-node.pid" ] && kill "$(cat "$RUN/node-worker-a/agentmesh-node.pid")" || true
[ -d "$RUN/repo" ] && git -C "$RUN/repo" worktree prune || true
rm -rf "$RUN"
```
