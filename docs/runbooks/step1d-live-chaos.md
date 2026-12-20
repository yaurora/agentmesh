# Step 1D Live Two-Mac Chaos & Acceptance Runbook (`#77`, `#78`, `#79`, `#3`, `#56`)

> **Scope Note (2026-12-20):** This runbook documents historical live verification for the optional/legacy `google/agentmesh` Delivery Anchor track (`44a2300` S1–S7). It is **not** a mandatory startup or onboarding gate for Paseo-native [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md).

Use two separate physical Macs across separate NATs on an isolated ephemeral `google/agentmesh` `v0.4.0` mesh: **Mac B** hosts the control plane/router (`agentmesh-one` over Cloudflare Tunnel), Delivery Anchor (`agentmesh-anchor`), Cockpit (`operator`), and failover Worker B; **Mac A** sits on a phone hotspot (separate NAT) and hosts Worker A.

Passing the local simulated contract suite (`test/step1d.test.mjs`, 10/10) validates script wiring only and **never** counts as live S1–S7 acceptance evidence.

---

## 1. Purpose, Scope & Topology

- **Baseline revision:** `feat/delivery-network-v2` (`44a2300`+ after `npm run build`, incorporating `e483b44` Bearer-only local MCP readiness probes, `f23acff` `@agentmesh/anchor` lockfile sync, and `44a2300` operator-only `anchor_readmit_worker`).
- **Acceptance targets verified together:**
  - `#77`: Stock `google/agentmesh` `v0.4.0` compatibility (`X-Peer-Id` stripping + Anchor-signed Ed25519 request/reply envelopes + durable `(sender, requestId)` deduplication, zero Go binary patches).
  - `#78`: Always-On Delivery Anchor (`@agentmesh/anchor`), monotonic fencing epochs, heartbeat leases, `<512 KiB` SHA-256 chunked artifact transfer (bypassing `#1091`'s 1 MiB ceiling), bare Git staging mirror, and `SIGTERM` restart continuity.
  - `#79`: Continuous worker milestone pushes, `409 EPOCH_FENCED` + `lease_expired_offline` self-stop, Class B pre-approval fail-closed denial, durable `pending_reconciliation` anti-replay intents, and sanitized Paseo Cockpit notifications (`<= 1,024` bytes).
  - `#3`: Separate-NAT two-machine mesh routing via Cloudflare Tunnel + phone hotspot.
  - `#56`: Isolated standalone Paseo package staging, install, and provenance verification without mutating `dist/paseo/`.
- **Architecture alignment:** Follows [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and [§4.6](../architecture/design.md#46-three-plane-architecture--always-on-delivery-anchor-adr-0012-target).

```text
┌──────────────────────────────────────────────────────────┐
│ Mac B (Home / Office NAT)                                │
│  • agentmesh-one (--tunnel cloudflare --no-join-token)   │
│  • agentmesh-anchor (127.0.0.1:18790, $RUN/anchor)       │
│  • node-anchor  (advertises mcp://anchor only)           │
│  • node-cockpit (operator peerId + Ed25519 identity)     │
│  • node-worker-b (failover Epoch 2 resumer)              │
└──────────────────────────┬───────────────────────────────┘
                           │ https://<slug>.trycloudflare.com
                           │ (Cloudflare Tunnel + Noise libp2p)
┌──────────────────────────┴───────────────────────────────┐
│ Mac A (Phone Hotspot — Separate NAT)                     │
│  • node-worker-a (Epoch 1 producer -> kill -9 / Wi-Fi    │
│    cut / offline lease expiry / zombie 409 EPOCH_FENCED) │
│  • [optional] node-probe-a (separate operator probe for  │
│    direct cross-NAT verify-node / s2-chunk-probe)        │
└──────────────────────────────────────────────────────────┘
```

---

## 2. Strict Isolation & Security Rules

1. **Private run directories:** Set `umask 077` and allocate `RUN="$(mktemp -d)"` (`0o700`) on **both** Macs before creating keys, nodes, tokens, or workspaces.
2. **Never touch user state or dirty local binaries:**
   - **NEVER** read, modify, or delete `~/.paseo`, `~/.agentmesh`, `/Users/yang/.local/bin/agentmesh-node` (`+dirty`), or the repository's `dist/paseo/`.
   - Always pass explicit `--bin-dir "$RUN/bin"`, `--data-dir "$RUN/..."`, and absolute `--node-dir` / `--identity-dir` / `--repo-dir` / `--work-dir` flags.
3. **Hardened ephemeral Cloudflare enrollment:**
   - Start `agentmesh-one` with `--no-join-token` so no reusable join token sits active on a public `trycloudflare.com` URL.
   - Mint **single-use** (`--max-usages 1`, `--ttl-hours 2`) bootstrap tokens written to `0600` files (`--bootstrap-token-path`).
4. **Strict role & identity separation:**
   - `DeliveryAnchor` forbids sharing a `peerId` between `operators`, `anchor`, and `workers`. Keep `node-anchor`, `node-cockpit`, `node-worker-a`, and `node-worker-b` (plus their `id-*` Ed25519 directories) strictly disjoint.
5. **Least-privilege mesh policy:**
   - Restrict `mcp://anchor` consumption on `agentmesh-one` (and local `node-anchor` attenuation if configured) solely to the enrolled Step 1D test peer IDs. Never leave wildcard access enabled.
6. **Zero-secret evidence hygiene:**
   - **NEVER** copy bearer tokens, bootstrap tokens, private keys, `tunnel` URLs, prompt/objective text, local filesystem paths, or raw internal/public IP addresses into committed files, logs, or GitHub issue notes.

### Verified CLI Reference

Commands below match [`scripts/step1d-chaos.mjs`](../../scripts/step1d-chaos.mjs) and [`packages/mesh-anchor/src/cli.ts`](../../packages/mesh-anchor/src/cli.ts) verbatim:

- **`node packages/mesh-anchor/dist/src/cli.js`:**
  - `init-config --data-dir <dir> --peer-id <peerId> --operator "<peerId>=<pubKey>" [--operator ...] [--port <1-65535>]`
  - `start --data-dir <dir>` *(must start before `$RUN/node-anchor` reads `bridge.token`)*
  - `status --data-dir <dir>`
- **`node scripts/step1d-chaos.mjs`:**
  - `preflight [--bin-dir <dir>]` *(never pass `--allow-dev` for live acceptance)*
  - `identity --data-dir <abs-dir>`
  - `verify-node --node-dir <abs-dir> [--port <1-65535>] --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --identity-dir <abs-dir>`
  - `s2-chunk-probe --node-dir <abs-dir> [--port <1-65535>] --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --identity-dir <abs-dir> --goal-id <uuid> [--task-id <uuid>] [--bytes <1500000..8388608>]`
  - `s3-cockpit --node-dir <abs-dir> [--port <1-65535>] --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --identity-dir <abs-dir> --repo-id <slug> --base-commit <sha> --worker-a "<peerId>=<pubKey>" --worker-b "<peerId>=<pubKey>" [--lease-ttl-ms <30000..300000>] [--lease-grace-ms <1000..60000>] [--poll-ms <n>] [--timeout-ms <n>]`
  - `s3-worker --node-dir <abs-dir> [--port <1-65535>] --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --identity-dir <abs-dir> --repo-dir <abs-non-bare-checkout> [--work-dir <abs-dir-outside-repo>] --mode <producer|resumer|zombie> [--exit-after-milestones <1|2>] [--offline-after-ms <ms>] [--poll-ms <n>] [--abandon]`
  - `s5-classb --node-dir <abs-op-node-dir> [--port <1-65535>] --anchor-peer <peerId> --anchor-key <pubKey> [--service <name>] --op-identity-dir <abs-dir> --worker-node-dir <abs-worker-node-dir> [--worker-port <1-65535>] --worker-identity-dir <abs-dir> --intent-dir <abs-dir> --repo-id <slug> --base-commit <sha>`
  - `package-check [--stage-dir <empty-abs-dir-outside-dist-paseo>]`

---

## 3. Install Official Stock `google/agentmesh` `v0.4.0` into `$RUN/bin` (Both Macs)

Run these steps on **both Mac B and Mac A** in the same repository checkout (Node.js `>=22.18`):

```sh
umask 077
RUN="$(mktemp -d)"
mkdir -p "$RUN/dl" "$RUN/bin"
printf 'RUN=%s\n' "$RUN"

npm ci --ignore-scripts
npm run build
```

Download the official `v0.4.0` release archive (`agentmesh_Darwin_arm64.tar.gz` on Apple Silicon or `agentmesh_Darwin_x86_64.tar.gz` on Intel) and `checksums.txt` from `https://github.com/google/agentmesh/releases/tag/v0.4.0`, verify SHA-256 **before** extracting, and unpack only `agentmesh-node` and `agentmesh-one` into `$RUN/bin`:

```sh
ARCH="$(uname -m)"
[ "$ARCH" = "arm64" ] && TARBALL="agentmesh_Darwin_arm64.tar.gz" || TARBALL="agentmesh_Darwin_x86_64.tar.gz"
BASE_URL="https://github.com/google/agentmesh/releases/download/v0.4.0"

curl -fsSL "$BASE_URL/checksums.txt" -o "$RUN/dl/checksums.txt" \
  && curl -fsSL "$BASE_URL/$TARBALL" -o "$RUN/dl/$TARBALL" \
  && awk -v f="$TARBALL" '$2 == f' "$RUN/dl/checksums.txt" | (cd "$RUN/dl" && shasum -a 256 -c -) \
  && tar -xzf "$RUN/dl/$TARBALL" -C "$RUN/bin" agentmesh-node agentmesh-one \
  && chmod 700 "$RUN/bin/agentmesh-node" "$RUN/bin/agentmesh-one"
```

Verify `cloudflared` is installed (if missing, either install it or run `agentmesh-one --data-dir "$RUN/one" --tunnel-install` and link `"$RUN/one/bin/cloudflared"` into `"$RUN/bin/cloudflared"`), then verify stock binaries on **each** Mac:

```sh
node scripts/step1d-chaos.mjs preflight --bin-dir "$RUN/bin"
```

**Gate:** `ok` MUST be `true`, and both `agentmesh-node` and `agentmesh-one` MUST report `stockV04: true` and `version: "0.4.0"` (never proceed if `+dirty` or `devel` appears).

---

## 4. Mac B Setup (`agentmesh-one` + `agentmesh-anchor` + Cockpit + Worker B)

### 4.1 Start `agentmesh-one` over Cloudflare Tunnel (Terminal B1 — foreground)

```sh
"$RUN/bin/agentmesh-one" \
  --data-dir "$RUN/one" \
  --bind-address 127.0.0.1 \
  --port 0 \
  --tunnel cloudflare \
  --no-join-token
```

Wait for `agentmesh-one` to print both its local listener port (`127.0.0.1:<ONE_PORT>`) and its tunnel `API URL` (`https://<slug>.trycloudflare.com`). In a second Mac B terminal (Terminal B2), set `umask 077` and export `RUN` (from Section 3) along with both endpoints:

```sh
umask 077
export RUN='<mac-b-run-dir>'
export ONE_PORT='<local-port>'
export TUNNEL_URL='https://<slug>.trycloudflare.com'
```

### 4.2 Mint 4 single-use bootstrap tokens & prepare isolated identities

Target the local `agentmesh-one` listener explicitly with `--server "http://127.0.0.1:$ONE_PORT"` and `--data-dir "$RUN/one"` (which supplies the persisted admin token without touching port `8080`). Check `agentmesh-one token create --help` on `v0.4.0` to confirm output formatting (strip any label text so each `0600` file contains only the raw token), then mint 4 single-use tokens (`5` if also enrolling an optional Mac A cross-NAT operator probe `node-probe-a`):

```sh
for name in anchor cockpit worker-b worker-a; do
  "$RUN/bin/agentmesh-one" token create \
    --server "http://127.0.0.1:$ONE_PORT" \
    --data-dir "$RUN/one" \
    --role mesh:role:node \
    --ttl-hours 2 \
    --max-usages 1 > "$RUN/tok-$name.txt"
  chmod 600 "$RUN/tok-$name.txt"
done
```

Generate isolated Ed25519 installation identities (outputs 59-character `publicKey` only):

```sh
COCKPIT_PUBKEY="$(node scripts/step1d-chaos.mjs identity --data-dir "$RUN/id-cockpit" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"
WORKER_B_PUBKEY="$(node scripts/step1d-chaos.mjs identity --data-dir "$RUN/id-worker-b" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"
```

### 4.3 Join and start 3 isolated Mac B nodes

Because Mac B runs three `agentmesh-node` processes concurrently, pass `--bind-addr ""` (Unix socket `<data-dir>/agentmesh.sock` only) and ephemeral libp2p ports (`--listen ... /udp/0/quic-v1 --listen ... /tcp/0`) so nothing collides with `:8080`, `5001`, `5002`, or any pre-existing daemon:

```sh
for name in anchor cockpit worker-b; do
  mkdir -m 700 "$RUN/node-$name"
  "$RUN/bin/agentmesh-node" join "$TUNNEL_URL" \
    --data-dir "$RUN/node-$name" \
    --bootstrap-token-path "$RUN/tok-$name.txt" \
    && rm -f "$RUN/tok-$name.txt"
done
```

Start `node-cockpit` and `node-worker-b` in background/separate terminals (or `--daemonize` under process supervision), and read each node's `peer_id` from its owner-only socket (wait until `/readyz` returns `200` before starting `node-anchor` once Anchor is ready). The `--reachability private`, `--announce-private=false`, and `--monitor-interval 15s` flags prevent roaming/VPN/hotspot nodes from publishing stale LAN/`utun*`/CGNAT/proxy virtual IPs alongside `/p2p-circuit` and shorten router connectivity checks (keep `--announce-private=true` only on static direct-LAN meshes):

```sh
for name in cockpit worker-b; do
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

# Extract ANCHOR_PEER_ID (start node-anchor temporarily only if /mesh/identity requires running daemon,
# or inspect its enrolled peer_id after starting without services first, then restart with --config)
"$RUN/bin/agentmesh-node" run \
  --data-dir "$RUN/node-anchor" \
  --reachability private \
  --announce-private=false \
  --monitor-interval 15s \
  --bind-addr "" \
  --listen /ip4/0.0.0.0/udp/0/quic-v1 \
  --listen /ip4/0.0.0.0/tcp/0 \
  --daemonize

peer_of() {
  curl -sf --unix-socket "$1/agentmesh.sock" http://localhost/mesh/identity \
    | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).peer_id'
}

ANCHOR_PEER_ID="$(peer_of "$RUN/node-anchor")"
COCKPIT_PEER_ID="$(peer_of "$RUN/node-cockpit")"
WORKER_B_PEER_ID="$(peer_of "$RUN/node-worker-b")"
```

### 4.4 Initialize & start `agentmesh-anchor`, then merge `mcp://anchor` ONLY into `node-anchor`

Initialize the Anchor configuration pinned to `ANCHOR_PEER_ID` and `COCKPIT_PEER_ID`:

```sh
ANCHOR_PUBKEY="$(node packages/mesh-anchor/dist/src/cli.js init-config \
  --data-dir "$RUN/anchor" \
  --peer-id "$ANCHOR_PEER_ID" \
  --operator "$COCKPIT_PEER_ID=$COCKPIT_PUBKEY" \
  --port 18790 | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"
```

Start `agentmesh-anchor` in a foreground Mac B terminal (Terminal B3) **before** configuring `node-anchor`, so `$RUN/anchor/bridge.token` (`0600`) already exists when `node-anchor` parses `agentmesh-node.yaml`:

```sh
umask 077
export RUN='<mac-b-run-dir>'
node packages/mesh-anchor/dist/src/cli.js start --data-dir "$RUN/anchor"
# Expected stdout: {"listening":18790,"anchorPeerId":"<ANCHOR_PEER_ID>"}
```

In Terminal B2, verify Anchor lock & owner-only file permissions:

```sh
node packages/mesh-anchor/dist/src/cli.js status --data-dir "$RUN/anchor"
# Expected: {"anchorPeerId":"...","port":18790,"locked":true,"goals":0,"tasks":0,"runningAttempts":0}
ls -ld "$RUN/anchor" && ls -l "$RUN/anchor/anchor.json" "$RUN/anchor/installation-key.json" "$RUN/anchor/bridge.token"
# Verify drwx------ (0o700) on $RUN/anchor and -rw------- (0o600) on all three files
```

Copy/merge the generated `$RUN/anchor/agentmesh-node.yaml` (`mcp://anchor` -> `http://127.0.0.1:18790/mcp` with `target_auth_path: <RUN>/anchor/bridge.token`) **ONLY** into `$RUN/node-anchor/agentmesh-node.yaml` and restart `node-anchor` with `--config "$RUN/node-anchor/agentmesh-node.yaml"`. Enforce least-privilege policy on `agentmesh-one` (via `--policy-file` at first boot or `POST /policies` against `http://127.0.0.1:$ONE_PORT` using the `$RUN/one` admin token, as in [`design.md`](../architecture/design.md#persistent-two-mac-discovery)) admitting only `ANCHOR_PEER_ID`, `COCKPIT_PEER_ID`, `WORKER_B_PEER_ID`, and (once enrolled below) `WORKER_A_PEER_ID` — never leave wildcard access enabled:

```sh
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

---

## 5. Mac A Setup (Separate NAT via Phone Hotspot -> Worker A)

1. Switch Mac A Wi-Fi to your **phone hotspot** (confirm distinct public egress IP vs. Mac B; do not record raw IPs in committed evidence).
2. Transfer `$RUN/tok-worker-a.txt` securely to Mac A `$RUN/tok-worker-a.txt` (`chmod 600`), then delete `$RUN/tok-worker-a.txt` from Mac B (`rm -f "$RUN/tok-worker-a.txt"`). In any separate Mac A terminal, set `umask 077` and `export RUN='<mac-a-run-dir>'`, and export `TUNNEL_URL`, `ANCHOR_PEER_ID`, `ANCHOR_PUBKEY`, and `WORKER_B_PEER_ID` from Mac B.
3. On Mac A, confirm preflight (`ok: true`, `stockV04: true` — Section 3), create Worker A's Ed25519 identity, join `$RUN/node-worker-a` (deleting the consumed single-use token file immediately), start it with `--reachability private`, and capture `WORKER_A_PEER_ID`:

```sh
umask 077
WORKER_A_PUBKEY="$(node scripts/step1d-chaos.mjs identity --data-dir "$RUN/id-worker-a" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).publicKey')"

mkdir -m 700 "$RUN/node-worker-a"
"$RUN/bin/agentmesh-node" join "$TUNNEL_URL" \
  --data-dir "$RUN/node-worker-a" \
  --bootstrap-token-path "$RUN/tok-worker-a.txt" \
  && rm -f "$RUN/tok-worker-a.txt"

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
printf 'WORKER_A_PEER_ID=%s\nWORKER_A_PUBKEY=%s\n' "$WORKER_A_PEER_ID" "$WORKER_A_PUBKEY"
```

4. Add `WORKER_A_PEER_ID` to Mac B's Step 1D mesh policy allowlist (still denying any peer outside `{ANCHOR, COCKPIT, WORKER_B, WORKER_A}` — or `{..., PROBE_A}` if using an optional Mac A operator probe).
5. **Prepare matching disposable non-bare synthetic repository on BOTH Macs:** `s3-worker --repo-dir` requires a **non-bare** Git checkout containing the exact `BASE_COMMIT` SHA, and `--work-dir` must sit outside `--repo-dir`:

```sh
# Run identically on BOTH Mac B and Mac A (fixed timestamp + isolated git config produce identical BASE_COMMIT SHA)
mkdir -m 700 "$RUN/repo" "$RUN/work"
git -C "$RUN/repo" init -b main
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
GIT_AUTHOR_DATE="2026-12-17T00:00:00Z" GIT_COMMITTER_DATE="2026-12-17T00:00:00Z" \
git -C "$RUN/repo" -c user.name="Step1D" -c user.email="step1d@example.invalid" \
  -c commit.gpgSign=false commit --allow-empty -m "Step 1D base"
BASE_COMMIT="$(git -C "$RUN/repo" rev-parse HEAD)"
REPO_ID="step1d/chaos-acceptance"
printf 'BASE_COMMIT=%s\n' "$BASE_COMMIT"
```

Verify `BASE_COMMIT` matches character-for-character across Mac B and Mac A before running S1–S7.

---

## 6. Live Acceptance Matrix (S1–S7)

### S1 — Stock `v0.4.0` Two-Mac + Cross-NAT Discovery & Header Stripping (`#77`, `#3`)

> **Auth constraint:** `verify-node` invokes `anchor_list_goals`, which Anchor restricts strictly to registered `--operator` peer IDs (never `worker-a`). Run `verify-node` from Mac B Cockpit; to test `verify-node` across the phone-hotspot NAT from Mac A directly, enroll an optional separate 5th operator node (`node-probe-a` + `id-probe-a`, listed in `init-config --operator` and mesh policy) rather than reusing `worker-a`. Alternatively, run the [`m0.md`](m0.md) cross-NAT probe with `scripts/m0.mjs` alongside `verify-node` to close `#3`.

On Mac B Cockpit (and optionally Mac A `node-probe-a`):

```sh
node scripts/step1d-chaos.mjs verify-node \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor | tee "$RUN/s1-verify.json"
```

**Pass criteria:**
- Exit code `0`, `ok: true`.
- Every row in `checks` (`ready_identity`, `discovery`, `evidence`, `anchor_list_goals`, `caller_header_stripped`, `spoof_rejected`) has `ok: true` and measured `ms`.
- Record observed `transportPath` (`"relay"` when `/p2p-circuit` multiaddrs appear, or `"unknown"` when direct/non-circuit).
- **Negative check:** Re-run with an unrelated 59-char key in `--anchor-key`; MUST fail closed (`ok: false`, exit code `1`).
- **Troubleshooting (`[AuthN] Handshake rate limit exceeded`):** Bursting 3 or more short-lived `AnchorRpcClient` CLI invocations from the same node within `< 1s` can trigger stock `v0.4.0`'s `[AuthN] Handshake rate limit exceeded`. Reuse a single session when possible, or space sequential CLI probes (`verify-node`, `s2-chunk-probe`, negative checks) by `2–3s`.
- **Troubleshooting (IP / network-switch resilience):** Startup `Listening on:` logs are a one-time snapshot. After Wi-Fi, hotspot, or VPN switches, inspect live bound/advertised multiaddrs and router/relay status with `"$RUN/bin/agentmesh-node" debug network-info --data-dir "$RUN/node-..."` and `"$RUN/bin/agentmesh-node" debug mesh-info --data-dir "$RUN/node-..."`. Always run roaming nodes under process supervision with wildcard `--listen`, `--bind-addr ""` (or loopback `127.0.0.1`), `--reachability private`, `--announce-private=false`, and `--monitor-interval 15s` (see [`agentmesh-capabilities.md`](../architecture/agentmesh-capabilities.md#node-ip--interface-change-resilience-85)).

---

### S2 — `>1.5 MiB` Chunked Artifact Transfer & Mirror Integrity (`#78`)

`s2-chunk-probe` requires an existing `--goal-id <uuid>` authorized for the Cockpit operator (either reuse the `goalId` emitted by S3's `goal_submitted` event—operators remain authorized on completed goals—or submit a disposable goal via `AnchorRpcClient.submitGoal` from `node-cockpit` first):

```sh
node scripts/step1d-chaos.mjs s2-chunk-probe \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --goal-id "$GOAL_ID" | tee "$RUN/s2-chunk.json"
```

**Pass criteria:**
- Exit code `0`, `ok: true`, `totalBytes: 1600000`, `totalChunks: 7` (`256 KiB` chunks `<512 KiB`, proving upstream `#1091`'s 1 MiB ceiling is bypassed), exact SHA-256 `digest` match, and measured `uploadMs` / `downloadMs`.

---

### S3 — Physical Kill / Disconnect & Zero-Intervention Epoch 2 Failover (`#78`, `#79`)

1. **Terminal B4 (Mac B — Cockpit driver):** Set `umask 077`, export `RUN`, `WORKER_A_PIN="$WORKER_A_PEER_ID=$WORKER_A_PUBKEY"`, and `WORKER_B_PIN="$WORKER_B_PEER_ID=$WORKER_B_PUBKEY"`, and start `s3-cockpit`:

```sh
umask 077
export RUN='<mac-b-run-dir>'
node scripts/step1d-chaos.mjs s3-cockpit \
  --node-dir "$RUN/node-cockpit" \
  --identity-dir "$RUN/id-cockpit" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" \
  --worker-a "$WORKER_A_PIN" \
  --worker-b "$WORKER_B_PIN" \
  --lease-ttl-ms 120000 \
  --lease-grace-ms 15000 \
  --poll-ms 2000 \
  --timeout-ms 240000 | tee "$RUN/s3-cockpit.jsonl"
```

Wait for `{"event":"goal_submitted",...}` on Mac B.

2. **Mac A (Producer Worker A):** Start `s3-worker` in `producer` mode (it claims Epoch 1, pushes Milestone 1 and Milestone 2, then holds its lease):

```sh
node scripts/step1d-chaos.mjs s3-worker \
  --node-dir "$RUN/node-worker-a" \
  --identity-dir "$RUN/id-worker-a" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --mode producer | tee "$RUN/s3-worker-a.jsonl"
```

3. **Induce abrupt real-world failure on Mac A:** As soon as `s3-worker-a.jsonl` (or Mac B's `s3-cockpit.jsonl` `milestone_observed`) prints `"milestone":2` (`"seq":2`), **physically sever Mac A**: run `kill -9 <s3-worker-pid>` (and/or switch Mac A Wi-Fi off / close lid to sleep). Do **not** cleanly shut down or issue any human stop confirmation.

4. **Mac B (Resumer Worker B):** Start `s3-worker` in `resumer` mode:

```sh
node scripts/step1d-chaos.mjs s3-worker \
  --node-dir "$RUN/node-worker-b" \
  --identity-dir "$RUN/id-worker-b" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --repo-dir "$RUN/repo" \
  --work-dir "$RUN/work" \
  --mode resumer | tee "$RUN/s3-worker-b.jsonl"
```

**Pass criteria:**
- Mac B Anchor automatically increments `epoch` to `2` after `leaseTtlMs` (`120s`) + `leaseGraceMs` (`15s`) (`failover_epoch_observed`), with **zero** human `Waiting for stop confirmation` prompt.
- Worker B claims Attempt 2 at Epoch 2, emits `milestone_restored` matching Milestone 2's commit SHA, pushes `milestone: 3`, and emits `attempt_completed`.
- `s3-cockpit.jsonl` finishes with `{"event":"goal_completed",...,"epoch":2,"commit":"<12-char-prefix>"}` matching Milestone 3's 12-character commit prefix; inspect the completed goal via `anchor_get_goal_state` to verify the full `acceptedRef` (`refs/agentmesh/accepted/...`) and full 40-character `acceptedHeadSha`.
- Both `$RUN/repo` primary checkouts remain clean at `BASE_COMMIT`. On Mac B, `$RUN/work` is empty after `resumer` finishes cleanly; on Mac A, any orphan linked worktree left in `$RUN/work` by the abrupt `kill -9` is cleaned during teardown (`git -C "$RUN/repo" worktree prune` and `rm -rf "$RUN"`).

---

### S4 — Zombie Reconnect `409 EPOCH_FENCED` & Offline `lease_expired_offline` Self-Stop (`#79`)

Run **both** isolation checks:

1. **S4a — Offline `lease_expired_offline` self-stop (Mac A disconnected):**
   - Start a fresh `s3-cockpit` on Mac B (`--lease-ttl-ms 120000 --lease-grace-ms 15000 --timeout-ms 240000`, or `--lease-ttl-ms 30000 --lease-grace-ms 5000 --timeout-ms 120000` for a shorter wait).
   - On Mac A, start `s3-worker` with `--mode producer --offline-after-ms 0` (making zero outbound heartbeats after claiming Attempt 1 and pushing Milestone 2) and immediately cut Mac A's hotspot Wi-Fi (or leave Mac A offline past `leaseTtlMs`, e.g. `>120s` / `30s`).
   - **Pass criteria:** Once `leaseTtlMs` elapses, Mac A emits `{"event":"lease_expired_offline"}` locally and calls `stopAttempt(..., "lease_expired_offline")` without network access; reconnect Mac A afterward and confirm `s3-worker` exits cleanly while Mac B (`--mode resumer`) finishes Epoch 2 cleanly.

2. **S4b — Live `409 EPOCH_FENCED` rejection over mesh (Mac A live zombie):**
   - **Why re-admission is required:** `anchor_remove_worker` synchronously fences Attempt 1 (`epoch -> 2`) **and** tombstones `WORKER_A_PEER_ID` in `AnchorWorkerRegistry`. A zombie worker heartbeating while still tombstoned is rejected at `requireAdmitted()` with `403 FORBIDDEN` (which aborts the single-attempt heartbeat before reaching `kernel.ts:active()`).
   - Start a fresh `s3-cockpit` on Mac B (`--lease-ttl-ms 120000 --lease-grace-ms 15000`), and on Mac A run `s3-worker` continuously heartbeating in `zombie` mode (**omitting** `--offline-after-ms` so it keeps heartbeating every `5s` until `409 EPOCH_FENCED`):
     ```sh
     node scripts/step1d-chaos.mjs s3-worker \
       --node-dir "$RUN/node-worker-a" \
       --identity-dir "$RUN/id-worker-a" \
       --anchor-peer "$ANCHOR_PEER_ID" \
       --anchor-key "$ANCHOR_PUBKEY" \
       --service anchor \
       --repo-dir "$RUN/repo" \
       --work-dir "$RUN/work" \
       --mode zombie \
       --poll-ms 5000 | tee "$RUN/s4b-zombie.jsonl"
     ```
   - Once Milestone 2 is pushed (before `120s` elapses), from Mac B Cockpit run `anchor_remove_worker` (`AnchorRpcClient.removeWorker({ peerId: workerAPeerId })`) **immediately followed by** operator-only `anchor_readmit_worker` (`AnchorRpcClient.readmitWorker(...)`, added in `44a2300`; normal `anchor_register_worker` stays blocked by the removal tombstone), re-admitting `WORKER_A_PEER_ID` cleanly at a later timestamp while Attempt 1 stays fenced and Epoch 2 is pending/active.
   - **Pass criteria:** Because `WORKER_A_PEER_ID` is re-admitted while Attempt 1 (`epoch: 1`) is fenced, Mac A's next active heartbeat (`<= 5s`) passes admission, reaches `kernel.ts:active()`, and receives signed HTTP `409 EPOCH_FENCED` over the live Cloudflare tunnel. Mac A emits `{"event":"fenced"}`, calls `stopAttempt(..., "epoch_fenced")`, and exits cleanly while Worker B (`--mode resumer`) completes Epoch 2 with zero corruption.

---

### S5 — Class B Fail-Closed, Anti-Replay & Sanitized Cockpit Notifications (`#78`, `#79`)

Run `s5-classb` on Mac B (`--node-dir` / `--op-identity-dir` for Cockpit, `--worker-node-dir` / `--worker-identity-dir` for Worker B):

```sh
mkdir -m 700 "$RUN/intents"
node scripts/step1d-chaos.mjs s5-classb \
  --node-dir "$RUN/node-cockpit" \
  --op-identity-dir "$RUN/id-cockpit" \
  --worker-node-dir "$RUN/node-worker-b" \
  --worker-identity-dir "$RUN/id-worker-b" \
  --anchor-peer "$ANCHOR_PEER_ID" \
  --anchor-key "$ANCHOR_PUBKEY" \
  --service anchor \
  --intent-dir "$RUN/intents" \
  --repo-id "$REPO_ID" \
  --base-commit "$BASE_COMMIT" | tee "$RUN/s5-classb.json"

ls -l "$RUN/intents/anchor-class-b-intents.json"
```

**Pass criteria:**
- `s5-classb.json` reports `{ ok: true, preApprovalDenied: true, pendingAfterRestart: true, replayBlocked: true, sideEffectCount: 2, receiptVerified: true }` (verifying `403` pre-approval denial, `pending_reconciliation` persistence across guard reopen, `409 CONFLICT` replay block, and single receipt execution).
- `$RUN/intents/anchor-class-b-intents.json` has mode `0o600` (`-rw-------`).
- **Cockpit / `mesh.anchor.events` notification check (when driving via disposable Paseo Cockpit):** Verify notifications fire only on `open` escalations (`"Mesh attention required"`) and terminal goal completion/failure (`"Mesh goal completed"` / `"Mesh goal failed"`), stay silent on S3 Class A lease failover (`recentFailovers`), keep serialized `data` `<= 1,024` UTF-8 bytes, and contain zero prompt/objective text, filesystem paths, or tokens.

---

### S6 — Anchor `SIGTERM` Restart Continuity (`#78`)

In Mac B Terminal B3, send `SIGTERM` (`Ctrl-C` or `kill -TERM <anchor-pid>`), inspect status while stopped, restart Anchor, and inspect status again:

```sh
# After SIGTERM stops Terminal B3 cleanly:
node packages/mesh-anchor/dist/src/cli.js status --data-dir "$RUN/anchor"
# Expected: "locked": false, with goals/tasks reflecting S2/S3/S4/S5

# Restart in Terminal B3:
node packages/mesh-anchor/dist/src/cli.js start --data-dir "$RUN/anchor"

# Verify in Terminal B2:
node packages/mesh-anchor/dist/src/cli.js status --data-dir "$RUN/anchor"
# Expected: "locked": true with exact persisted goals, tasks, and runningAttempts count preserved
```

**Pass criteria:** Clean lock release on `SIGTERM`, immediate lock re-acquisition on restart, and zero loss of persisted Anchor goals/tasks/attempts (subsequent `verify-node` / `anchor_list_goals` succeeds against restarted Anchor).

---

### S7 — Isolated Candidate Packaging & Provenance Check (`#56`)

Run `package-check` on Mac B into an empty staging directory outside `dist/paseo/`:

```sh
node scripts/step1d-chaos.mjs package-check --stage-dir "$RUN/pkg-stage" | tee "$RUN/s7-pkg.json"
```

**Pass criteria:**
- `s7-pkg.json` prints `ok: true`, `dryRunPackOk: true`, valid `revision`, `version`, and `sha256`.
- `npm ci --omit=dev --ignore-scripts` and `npm pack --dry-run --ignore-scripts` both succeed inside `$RUN/pkg-stage`.
- Repo `dist/paseo/` remains byte-for-byte untouched.
- *(Optional live Paseo check)* Record `TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`, install `$RUN/pkg-stage` into an isolated disposable `$RUN/paseo` home, and verify provenance with `node scripts/verify-paseo.mjs "$RUN/pkg-stage" "$RUN/paseo" "$TS"`.

---

## 7. Sanitized Evidence Recording & Teardown

### 7.1 Sanitized Evidence Template

Retain raw JSON/JSONL files privately during review; publish only sanitized summaries below to [`docs/architecture/design.md`](../architecture/design.md), `AGENTS.md`, and GitHub Issues (`#77`, `#78`, `#79`, `#3`, `#56`) — **omitting** all tokens, keys, prompt/objective text, tunnel URLs, local paths, and IP addresses:

```markdown
### Step 1D Live Two-Mac Chaos Evidence (<YYYY-MM-DD>)

- **Build & versions:** `feat/delivery-network-v2` @ `<git-sha>`, Node `<v22.x>`, stock `google/agentmesh` `v0.4.0` (`stockV04: true`, SHA-256 verified), Paseo `<version or n/a>`.
- **Topology:** Mac B (`agentmesh-one --tunnel cloudflare`, `agentmesh-anchor`, `cockpit`, `worker-b`) ↔ Mac A on separate phone hotspot NAT (`worker-a`).
- **S1 (`#77`, `#3`):** `ok: true`, `transportPath: "<relay|unknown>"`, `caller_header_stripped: true`, `spoof_rejected: true`, wrong-key pin rejected (`ok: false`), timings: ready `<ms>`, discover `<ms>`, evidence `<ms>`, list `<ms>`, strip `<ms>`, spoof `<ms>`.
- **S2 (`#78`):** `ok: true`, `totalBytes: 1600000`, `totalChunks: 7` (`256 KiB` chunks), SHA-256 verified, `uploadMs: <ms>`, `downloadMs: <ms>`.
- **S3 (`#78`, `#79`):** Producer failed physically after Milestone 2 (`kill -9` / Wi-Fi cut); Anchor incremented to `epoch: 2` after `<leaseTtl+grace>` with zero human stop confirmation; Worker B restored M2, pushed M3, `s3-cockpit` emitted `goal_completed`, and `anchor_get_goal_state` confirmed `refs/agentmesh/accepted/...` + full `acceptedHeadSha`.
- **S4 (`#79`):** Offline producer self-stopped (`lease_expired_offline`); live zombie heartbeat rejected over mesh (`409 EPOCH_FENCED` -> `fenced` -> `stopAttempt`); Epoch 2 unaffected.
- **S5 (`#78`, `#79`):** `preApprovalDenied: true`, `pendingAfterRestart: true` (`0o600`), `replayBlocked: true` (`409`), `sideEffectCount: 2`, `receiptVerified: true`; Cockpit notifications `<=1024B` with zero canary leaks.
- **S6 (`#78`):** Anchor `SIGTERM` released `anchor.lock` (`locked: false`) and restarted cleanly (`locked: true`) with persisted goals/tasks intact.
- **S7 (`#56`):** `package-check` `ok: true`, `dryRunPackOk: true`, `sha256: <digest>`, `dist/paseo/` untouched.
```

### 7.2 Teardown Checklist (Both Macs)

Run on **Mac B**:

```sh
# 1. Stop Anchor cleanly (Terminal B3 Ctrl-C or SIGTERM) and confirm unlocked
kill -TERM <anchor-pid>
node packages/mesh-anchor/dist/src/cli.js status --data-dir "$RUN/anchor"

# 2. Stop all disposable Mac B agentmesh-node daemons
for name in anchor cockpit worker-b; do
  [ -f "$RUN/node-$name/agentmesh-node.pid" ] && kill "$(cat "$RUN/node-$name/agentmesh-node.pid")" || true
done

# 3. Stop foreground agentmesh-one (and cloudflared child) in Terminal B1 via Ctrl-C
# 4. Stop any disposable Paseo test daemon if S7 live check was run:
# paseo daemon stop --home "$RUN/paseo"

# 5. Remove ephemeral Step 1D state and verify personal directories stayed untouched
rm -rf "$RUN"
```

Run on **Mac A**:

```sh
[ -f "$RUN/node-worker-a/agentmesh-node.pid" ] && kill "$(cat "$RUN/node-worker-a/agentmesh-node.pid")" || true
# If optional node-probe-a was enrolled, stop it too
[ -d "$RUN/repo" ] && git -C "$RUN/repo" worktree prune || true
rm -rf "$RUN"
```
