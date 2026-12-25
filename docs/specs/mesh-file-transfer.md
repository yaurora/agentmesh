# Mesh File Transfer Specification (`0.6.0`)

- **Status:** Implemented · `0.6.0`
- **Scope:** `@agentmesh/core` (`transfer.ts`), `@agentmesh/paseo` (`shared/transfer.ts`, `server/transfer-tunnel.ts`, `server/transfer-worker.ts`, `server/transfer.ts`, `index.server.ts`, `client/transfer-modal.tsx`, `client/transfer-drawer.tsx`, `mesh-screen.tsx`, `machine-inspector.tsx`)
- **Decision Record:** [ADR-0020 — Hybrid E2EE Mesh File Transfer](../adr/0020-hybrid-e2ee-mesh-file-transfer.md)

---

## 1. Endpoints & Security Invariants

| Scope | Shape | Root Directory | Guardrails |
| --- | --- | --- | --- |
| `project` | `{ scope: "project", serverId, project, relativePath }` | Resolved live via `target.projects.list()` | Checks `blocks.json` (`PROJECT_BLOCKED`, `host-level-guardrail`), `realpath` containment, blocks `.git/`, symlinks, `..`, drive prefixes, reserved Windows names. |
| `inbox` | `{ scope: "inbox", serverId, relativePath }` | `<PASEO_HOME>/plugins/agentmesh-v2/inbox` | Same path, symlink, `.git/`, and reserved-name checks; works on hosts with zero Paseo projects (e.g. `truenas`). |

- **Default no-overwrite:** Existing destination regular files fail closed with `DEST_EXISTS` before streaming unless `overwrite: true`.
- **Atomic commit:** Writes strictly to `<destDir>/.agentmesh-xfer-<transferId>.part` (`0600`), calls `fsync()` + `close()`, verifies byte count and streaming SHA-256 against sender `DONE`, then atomically renames to the final path. On mismatch, cancellation, or error, unlinks `.part`.
- **Secret & IP redaction:** Receipts, RPC/MCP outputs (other than operator `mesh.transfer-config`), `mesh.transfer-live` events, and worker result lines emit only `transportKind` (`tailscale` | `direct` | `tunnel` | `relay`), `fallbackReason`, and sanitized error text (no IPs, raw URLs, `trycloudflare.com` hostnames, custom `tunnelHostname`, `pathToken`, or secrets).

## 2. Transport Negotiation & E2EE Protocol

- `transportMode`: `"auto"` (default) | `"tunnel-only"` | `"relay-only"` | `"direct-only"`.
- **Lazy 3-tier negotiation (`push` / `pull` in `auto`):**
  1. **Direct / Tailscale TCP (`tailscale` / `direct`):** Starts only the ephemeral TCP listener (`directCandidates` ranked `tailscale` `100.64/10` ahead of `direct` LAN IPv4). Healthy direct links never spawn `cloudflared` and never connect to `relayUrl`.
  2. **Ephemeral `cloudflared` E2EE WS Tunnel (`tunnel`):** On `AGENTMESH_XFER_NEED_FALLBACK:1:<reason>`, closes TCP and starts an embedded loopback RFC 6455 WS server (`127.0.0.1:0`, constant-time `pathToken` auth on `/ws`, `/healthz` readiness probe returning `ok:<healthToken>`) exposed via `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:0 --url http://127.0.0.1:<port>` (plus `run <tunnelName>` when both `tunnelName` and `tunnelHostname` are configured). The decoder reassembles RFC 6455 continuation frames (`FIN=0`/`0x00`), answers interleaved control frames (`0x09` Ping, `0x08` Close), and enforces `MAX_TCP_FRAME_BYTES` (2 MiB) per frame and cumulative message. The worker retries transient pre-open DNS/edge errors on `tunnel` (never cryptographic `AUTH_FAILED`).
  3. **Paseo Relay `v=2` WebSocket (`relay`):** If `cloudflared` is disabled, unavailable (e.g., missing binary or TryCloudflare `429`), or emits `AGENTMESH_XFER_NEED_FALLBACK:2:TUNNEL_UNAVAILABLE`, falls back cleanly to `${relayUrl}?v=2&serverId=<sessionId>&role=<role>&connectionId=<connectionId>`.
- **`tunnel-only` mode:** Starts the ephemeral `cloudflared` tunnel upfront with `canFallback: false`; fails closed with `TRANSFER_TRANSPORT_FAILED` and `fallbackReason: "TUNNEL_UNAVAILABLE"` if unavailable.
- **Peer-to-peer (`remoteA -> remoteB`):** In `auto` (when `tunnelEnabled`) or `tunnel-only`, starts the coordinator's embedded WS server in in-memory `room` mode (`PEER_TO_PEER_TUNNEL` / `POLICY_TUNNEL_ONLY`, zero bytes on coordinator disk, pending buffer capped at `32` frames / `4 MiB`). Falls back to E2EE Relay (`PEER_TO_PEER_RELAY_ONLY`) in `auto` if the tunnel cannot start. Passing `transportMode: "direct-only"` fails closed with `TRANSFER_CONFIG_INVALID`.
- **Worker bootstrap:** Ephemeral Node 22+ script spawned via `remote.terminals.create`, waits for `AGENTMESH_XFER_READY` (after enabling raw mode on TTY), consumes `<= 240`-byte `CFG:<base64>` lines + `CFG_END` (and lazy `FB:<stage>:<base64>` + `FB_END:<stage>` lines) over `stdin`, and prints `AGENTMESH_XFER_RESULT:<json>`. Temp terminals, `cloudflared` children, loopback servers, and any plugin-created `background: true` workspaces are cleaned up in `finally`.
- **Configuration & validation:** `transfer-config.json` keeps `version: 1` with defaults `tunnelEnabled: true`, `tunnelProtocol: "http2"`, `tunnelStartupTimeoutMs: 20_000`, and optional paired `tunnelName` + `tunnelHostname` (setting only one fails closed with `TRANSFER_CONFIG_INVALID`). Relay URL validation requires `wss://` with no embedded credentials, query string, or fragment (`ws://` allowed only for loopback `127.0.0.1` / `localhost` / `[::1]` testing).

## 3. Contracts (RPC, Subscriptions & MCP Tools)

- **RPCs:** `mesh.transfer-file`, `mesh.transfer-status`, `mesh.transfers`, `mesh.transfer-cancel`, `mesh.transfer-config` (`get` | `set`), `mesh.transfer-tunnel-setup` (`status` | `install-binary` | `remove-binary` | `start-auth` | `cancel-auth` | `provision` | `disconnect`), `mesh.transfer-test-tunnel`.
- **Settings UI:** Reusable pure-RN `TransportTunnelSettingsPanel` mounted inside **Mesh → Transfers → Transport & Tunnel** and registered via `addSettingsScreen` (**Settings → Plugins → Agent Mesh**).
- **Isolated storage:** Managed binary lives strictly under `~/.paseo/plugins/agentmesh-v2/bin/` (opt-in download with size + `--version` validation, removable from UI); isolated Cloudflare browser auth (`cert.pem`) and tunnel credentials (`tunnels/<uuid>.json`) live strictly under `~/.paseo/plugins/agentmesh-v2/cf-home/` (never touching `~/.cloudflared/`).
- **Configuration schema:** `transfer-config.json` persists `tunnelManaged: boolean` (default `false`) and optional UUID `tunnelId` alongside paired `tunnelName`/`tunnelHostname` (requiring all three when `tunnelManaged: true`, never storing credential paths).
- **Subscription:** `mesh.transfer-live` (`snapshot` | `update` events with throttled `250 ms` progress updates and abort cleanup).
- **MCP tools:** `mesh_transfer_file`, `mesh_transfer_status`, `mesh_transfer_cancel`.
- **Persistence:** `~/.paseo/plugins/agentmesh-v2/transfer-config.json` and `transfer-receipts.json` (retains 200 most recent receipts). Corrupt config/receipt stores fail closed with `TRANSFER_CONFIG_INVALID`.

## 4. Error Codes

`TRANSFER_NOT_FOUND`, `TRANSFER_CONFLICT`, `TRANSFER_CONFIG_INVALID`, `TRANSFER_SAME_HOST`, `TRANSFER_PATH_INVALID`, `SOURCE_NOT_FOUND`, `SOURCE_TOO_LARGE`, `DEST_EXISTS`, `PROJECT_BLOCKED`, `PROJECT_NOT_FOUND`, `PROJECT_AMBIGUOUS`, `NODE_OFFLINE`, `NODE_APP_ONLY_UNAVAILABLE`, `NODE_IDENTITY_MISMATCH`, `REMOTE_RUNTIME_UNAVAILABLE`, `TRANSFER_TRANSPORT_FAILED`, `TRANSFER_AUTH_FAILED`, `TRANSFER_INTEGRITY_MISMATCH`, `TRANSFER_TIMEOUT`, `TRANSFER_CANCELLED`.

## 5. Acceptance Criteria

- **FT-1:** Direct loopback/LAN/Tailscale push transfers multi-chunk files with verified SHA-256 and zero leftover `.part` or temp workspaces.
- **FT-2:** Unreachable direct candidate automatically falls back to E2EE Relay and records `transportKind: "relay"` with `fallbackReason` (`DIRECT_UNREACHABLE` / `DIRECT_TIMEOUT` / `DIRECT_HANDSHAKE_FAILED`).
- **FT-3:** Pull (`remote -> self`) and `inbox` scope succeed without requiring Paseo projects; `overwrite: false` rejects existing files with `DEST_EXISTS` and `overwrite: true` atomically replaces them.
- **FT-4:** Peer-to-peer (`remoteA -> remoteB`) transfers directly over E2EE Relay without persisting file data on coordinator disk.
- **FT-5:** Guardrails fail closed on `PROJECT_BLOCKED`, `NODE_IDENTITY_MISMATCH`, traversal/`.git/`/symlink escape, mismatched HMAC/secret, and integrity mismatch (deleting `.part`).
- **FT-6:** Idempotency key reuse returns the existing receipt; parameter mismatch returns `TRANSFER_CONFLICT`.
- **FT-7:** UI (`TransferFileModal`, `TransfersDrawer`, Canvas pill/action, Machine Inspector action) uses React Native primitives + theme tokens only with zero DOM leakage and live `mesh.transfer-live` updates.
- **FT-8:** Ephemeral `cloudflared` tunnel path verifies: (a) Direct unreachable falls back lazily to embedded RFC 6455 WS tunnel (`transportKind: "tunnel"`, `fallbackReason: "DIRECT_UNREACHABLE"`, zero IP/`trycloudflare.com`/`pathToken`/secret leakage, tunnel closed in `finally`); (b) embedded WS server reassembles fragmented continuation frames with interleaved Ping, rejects bad `pathToken` with `403`, and drops oversized frames (`> 2 MiB`); (c) `tunnel-only` enforces tunnel and fails closed with `TUNNEL_UNAVAILABLE`, while `auto` falls back to Relay when tunnel is unavailable; (d) `peer_to_peer` runs over coordinator in-memory tunnel room (`PEER_TO_PEER_TUNNEL`, zero coordinator disk copy); (e) `mesh.transfer-config` rejects half-configured Named Tunnel pairs (`tunnelName` XOR `tunnelHostname`).
- **FT-9:** Transport & Tunnel UI and isolated setup RPCs verify: (a) `mesh.transfer-tunnel-setup` handles binary install/remove, isolated browser auth start/cancel (`https://dash.cloudflare.com/...`), one-click managed tunnel provisioning (`tunnelManaged: true`, UUID `tunnelId`, no raw paths in `transfer-config.json`), and disconnect; (b) `mesh.transfer-test-tunnel` probes `/healthz` end-to-end with zero URL/token/IP leakage and sanitized `429` error output; (c) `AgentMeshSettingsScreen` (registered via `addSettingsScreen`) and `TransfersDrawer` render and operate the setup, provisioning, and self-test flows cleanly with zero DOM usage.
