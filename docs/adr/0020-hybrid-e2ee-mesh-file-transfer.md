# ADR-0020 — Hybrid E2EE mesh file transfer

**Accepted · 2026-12-25 · Extends [ADR-0018](0018-pure-paseo-full-mesh.md) (`0.6.0`)**

## Context

In live multi-host verification (`mac-a` on `macOS 27.0.1` fetching a `556 MB` DMG from `My MacBook Pro` over `192.168.1.0/24`), ad-hoc plaintext LAN HTTP transfers failed immediately with `<1 ms` `sendto: No route to host` (`EHOSTUNREACH`) due to macOS Local Network TCC blocking outbound RFC1918 sockets from background agent host processes, while HTTPS traffic (`dev.azure.com`, `relay.paseo.sh`) worked normally.

At the same time, the installed Paseo SDK (`0.21.3` / `0.22.4`) exposes `hosts`, `projects`, `workspaces`, `agents`, `terminals`, `providers`, and `config` on `paseo.hosts.client(serverId)`, but does **not** expose `paseo.files` or `invokePluginRpc`.

## Decision

Provide built-in cross-host file transfer (`push`, `pull`, and `peer_to_peer` `A -> B`) using a zero-dependency Node 22+ hybrid E2EE data plane bootstrapped solely through authenticated Paseo SDK primitives (`workspaces.create` / `terminals.create` / `terminal.write` / `terminal.capture`):

1. **Hybrid 3-tier transport negotiation (`auto` default):**
   - For `push` (`self -> remote`) and `pull` (`remote -> self`), the coordinator uses lazy sequential fallback so healthy direct links never spawn `cloudflared` and tunnel links never hit `relay.paseo.sh`:
     1. **Priority 1 — Direct / Tailscale TCP:** Ephemeral TCP listener ranked `tailscale` (`100.64.0.0/10`) before `direct` LAN candidates, tried with short per-candidate connect + handshake timeout (default `1500 ms`).
     2. **Priority 2 — Ephemeral `cloudflared` (`--protocol http2`) E2EE WebSocket Tunnel:** Zero-dependency embedded loopback RFC 6455 WS server (supports Cloudflare HTTP/2 continuation fragmentation, interleaved control frames, constant-time `pathToken` auth, and `/healthz` end-to-end readiness probe) exposed via `cloudflared tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:0 --url http://127.0.0.1:<port>`. Supports both zero-config Quick Tunnels (`trycloudflare.com`) and optional locally-managed Named Tunnels (`tunnelName` + `tunnelHostname`, avoiding TryCloudflare `429` rate limits). Streaming 256 KiB AES-256-GCM WS frames stores **0 bytes** in cloud storage, avoids the Cloudflare Free 100 MB single-HTTP-upload cap, bypasses UDP/QUIC TUN proxy interference via `--protocol http2`, and requires **zero extra binaries** on remote peers.
     3. **Priority 3 — Paseo Relay `v=2` WebSocket:** Falls back automatically to `wss://relay.paseo.sh/ws` (or configured self-hosted `relayUrl`) on `TUNNEL_UNAVAILABLE` or when `tunnelEnabled: false`.
   - `peer_to_peer` (`remoteA -> remoteB`) prefers the coordinator's embedded in-memory WS room over `cloudflared` (`PEER_TO_PEER_TUNNEL`, zero bytes on coordinator disk), falling back automatically to E2EE Relay (`PEER_TO_PEER_RELAY_ONLY`) if unavailable.
   - `transportMode: "tunnel-only"` enforces Priority 2 and fails closed with `TUNNEL_UNAVAILABLE` rather than falling back to `relayUrl`.
2. **End-to-end encryption & replay protection:**
   - Ephemeral X25519 key exchange authenticated with per-transfer HMAC-SHA256 secret proofs passed only via chunked `stdin` after `AGENTMESH_XFER_READY` (never in process `args` or persisted on disk).
   - Session keys derived via HKDF-SHA256 (`agentmesh-xfer-v1`); frames encrypted with AES-256-GCM using directional nonces (`SERVER_TO_CLIENT` / `CLIENT_TO_SERVER`), strictly monotonic `uint64` sequences, AAD binding, and a sliding window (`maxInFlight = 8`).
   - Streaming SHA-256 verification before atomic `.part` rename ensures zero partial/corrupt destination files.
3. **Path, guardrail & privacy boundary:**
   - Two explicit endpoint scopes: `scope: "project"` (relative path inside a live Paseo project root, honoring `~/.paseo/plugins/agentmesh-v2/blocks.json` as `host-level-guardrail`) and `scope: "inbox"` (`~/.paseo/plugins/agentmesh-v2/inbox`).
   - Rejects absolute paths, Windows drive prefixes, `..` traversal, `.git/`, reserved Windows device names, symlinks escaping the root, and overwrites unless `overwrite: true`.
   - Never exposes candidate IPs, `trycloudflare.com` hostnames, custom `tunnelHostname`, query-bearing relay URLs, `pathToken`, or transfer secrets over RPC, MCP, receipts, subscriptions, or UI (operator `mesh.transfer-config` is the sole config endpoint). Emits only coarse `transportKind` (`tailscale` / `direct` / `tunnel` / `relay`) and sanitized error/fallback codes.
4. **Persistence:** Strictly under `~/.paseo/plugins/agentmesh-v2/`: `transfer-config.json`, `transfer-receipts.json`, and `inbox/` (never reading or touching legacy `~/.paseo/plugins/agentmesh/`).

## Consequences

- **Positive:** Moves small files and multi-hundred-MB build artifacts cleanly across macOS Local Network TCC restrictions, NATs, and hosts with zero projects (like `truenas` via `inbox`), with zero third-party npm dependencies.
- **Constraints:** Remote hosts require Node.js 22+ (built-in `WebSocket` and X25519 `node:crypto`; older runtimes fail closed with `REMOTE_RUNTIME_UNAVAILABLE`). Quick Tunnels on shared egress IPs may hit Cloudflare `429` rate limits (fast-fails and falls back to Relay); configuring a Named Tunnel (`tunnelName` + `tunnelHostname`) avoids `429` limits. Public `relay.paseo.sh` bandwidth/limits apply only when both Direct and Tunnel are unavailable or disabled.
- **Binary lifecycle & isolated authorization (no JS SDK):** Because Cloudflare Tunnel has no pure-JS protocol SDK, the coordinator uses the official `cloudflared` Go binary (system-first on `PATH` / standard paths, falling back to an opt-in single binary under `~/.paseo/plugins/agentmesh-v2/bin/` installed only on explicit UI action with size + `--version` validation — never `postinstall` or multi-arch bundling). Remote peers require zero `cloudflared`. Browser authorization (`cloudflared tunnel login`), tunnel creation, and DNS routing run strictly isolated inside `~/.paseo/plugins/agentmesh-v2/cf-home/` (`HOME`/`USERPROFILE` + `--origincert` + `--credentials-file`), never modifying `~/.cloudflared/`. `transfer-config.json` stores only `{ tunnelManaged, tunnelId, tunnelName, tunnelHostname }` — never raw paths or secrets.
- **Trust boundary:** Same `host-level-guardrail` model as ADR-0018; `blocks.json` guards plugin-initiated transfers, not direct Paseo `workspace.write` access.
