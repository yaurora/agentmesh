# Optional Self-Maintained Fork Patch Spec: Node IP & Interface-Change Resilience (`google/agentmesh`)

> **Policy & Scope:** **No upstream GitHub Issue or Pull Request will be filed to Google.** This document specifies an optional, minimal, rebase-friendly Go patch set for a **self-maintained GitHub fork** of [`google/agentmesh`](https://github.com/google/agentmesh) (tracked under [`yaurora/agentmesh#85`](https://github.com/yaurora/agentmesh/issues/85) and summarized in [`agentmesh-capabilities.md`](agentmesh-capabilities.md#node-ip--interface-change-resilience-85) and [`design.md`](design.md#46-three-plane-architecture--always-on-delivery-anchor-adr-0012-target)).
>
> **GitHub Repository-Name Collision Warning:** Because this project repository already occupies `yaurora/agentmesh`, a GitHub fork of `google/agentmesh` in the same account **cannot** reuse `agentmesh` and **must** choose a distinct repository name that avoids both colliding with `yaurora/agentmesh` and mirroring the upstream `google/agentmesh` brand/repository name (for example `yaurora/agentmesh-runtime` or `yaurora/agentmesh-node`). Do not push custom Go patches into `yaurora/agentmesh` source history beyond minimal documented spec references unless explicitly intended.

---

## 1. Compatibility Guarantee ([ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md))

- **100% stock `google/agentmesh` `v0.4.0` compatibility preserved:** `@agentmesh/core`, `@agentmesh/anchor`, and `@agentmesh/paseo` require **zero** custom Go binaries or fork-only wire extensions. Track A local IP-change detection, health inspection, backoff recovery, supervisor scripts, and Cockpit diagnostics operate cleanly against unmodified stock `v0.4.0` nodes.
- **Why an optional fork patch still helps:** Track A works around `go-libp2p`'s `1m` interface cache lag at the TypeScript client and process-supervision layer, whereas kernel-level OS link watchers inside `agentmesh-node` can drop address/directory convergence from `~1m` down to `< 5s` without tearing down the node process or existing QUIC/TCP listeners.
- **Portability:** Because no wire, protobuf, Biscuit, A2A, MCP, or directory schemas change, fork nodes interoperate seamlessly with stock `v0.4.0` peers and `agentmesh-one` routers.

---

## 2. Verified Stock `v0.4.0` Behavior & Reproduction

### Case A — Wildcard `--listen` with default `--announce-private=true` across Wi-Fi / hotspot / VPN switches

1. Start `agentmesh-node` on a roaming laptop (macOS/Linux/Windows) behind NAT with wildcard listeners and stock defaults:

   ```sh
   agentmesh-node run \
     --data-dir "$NODE_DIR" \
     --bind-addr "" \
     --listen /ip4/0.0.0.0/udp/0/quic-v1 \
     --listen /ip4/0.0.0.0/tcp/0 \
     --reachability private
   # Effective defaults in v0.4.0: --announce-private=true, --monitor-interval=1m0s
   ```

2. Inspect live addresses before and immediately after switching Wi-Fi to a phone hotspot or toggling a VPN (`utun*`) so `<old-lan-ip>` disappears and `<new-hotspot-ip>` becomes active (the startup `Listening on:` log is a one-time snapshot and does not update):

   ```sh
   agentmesh-node debug network-info --data-dir "$NODE_DIR"
   agentmesh-node debug mesh-info --data-dir "$NODE_DIR"
   ```

**Observed stock `v0.4.0` behavior:**
- Wildcard `0.0.0.0` (and `::`) libp2p listeners continue accepting sockets across interface changes, and relay paths recover once router connectivity settles.
- However, `/debug/network-info` continues listing stale LAN (`RFC 1918` / `ULA`), VPN (`utun*`), CGNAT (`RFC 6598`), and local proxy virtual interface multiaddrs alongside `/p2p-circuit` for up to `~1m` (`InterfaceMultiaddrs()` cache TTL) plus peer/directory TTLs, causing dialers to waste attempts against stale private IPs until cache expiry or `--monitor-interval` triggers recovery.

### Case B — Concrete host IP `--listen` or non-loopback sidecar `--bind-addr`

1. Start `agentmesh-node` with a concrete interface IP listener (`--listen /ip4/<concrete-host-ip>/tcp/5002`) or non-loopback HTTP sidecar bind (`--bind-addr <concrete-host-ip>:8080`).
2. Switch networks so `<concrete-host-ip>` leaves the host.

**Observed stock `v0.4.0` behavior:**
- `agentmesh-node` passes `--listen` to `libp2p.ListenAddrStrings` at startup only and never rebinds listeners or the sidecar HTTP server on interface transitions. Listeners bound to `<concrete-host-ip>` fail permanently until process restart.

### Stock `v0.4.0` Operator Mitigation (Already Automated in Track A)

Run roaming, VPN, and hotspot nodes under process supervision (e.g., `@agentmesh/anchor`'s `node-resilient.sh` template) with:

```sh
agentmesh-node run \
  --data-dir "$NODE_DIR" \
  --listen /ip4/0.0.0.0/udp/0/quic-v1 \
  --listen /ip4/0.0.0.0/tcp/0 \
  --bind-addr "" \
  --reachability private \
  --announce-private=false \
  --monitor-interval 15s
```

(`127.0.0.1:<port>` loopback is equally safe when a local TCP sidecar listener is required.)

---

## 3. Runtime Root Cause (`v0.4.0` / `go-libp2p v0.51.0`)

1. **Startup-only `--listen` & `--bind-addr` binding:** `agentmesh-node` passes `--listen` to `libp2p.ListenAddrStrings(...)` once at startup. Wildcard binds (`0.0.0.0`, `::`) survive interface churn; concrete host IPs do not recover automatically when removed.
2. **No OS network-interface watcher in `go-libp2p` `BasicHost`:** `go-libp2p v0.51.0` `BasicHost` caches `manet.InterfaceMultiaddrs()` for a `1m` TTL (recomputing on a `5s` cadence) and has no OS link/route subscription. Without `host.SignalAddressChange()`, `BasicHost` continues returning pre-switch addresses until TTL expiration.
3. **Downstream `Directory` reprovide & router probe delay:** [`internal/node/node.go:1185` (`v0.4.0`)](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/node.go#L1185) subscribes to `event.EvtLocalAddressesUpdated` and triggers a `2s`-debounced `Directory` reprovide, but waits on `BasicHost`'s `1m` cache and the default `1m` `--monitor-interval` router probe loop. Startup `Listening on:` log lines never update; live state is only exposed on `/debug/network-info` and `/debug/mesh-info`.
4. **Private & virtual multiaddr pollution under default `--announce-private=true`:** Verified live on stock `v0.4.0`, leaving `--announce-private=true` alongside `--reachability private` publishes every LAN, VPN (`utun*`), CGNAT, and proxy virtual IP with `/p2p-circuit`, slowing remote convergence across roaming switches.

---

## 4. Minimal Rebase-Friendly Go Patch Design

Organize fork changes as three small, isolated patches cleanly rebaseable atop `google/agentmesh` release tags (keeping protocol/auth packages untouched):

### Patch 1 — Pure-Go OS Interface-Change Watcher (`internal/node/netwatch_*.go`, `CGO_ENABLED=0`)

Introduce a small interface:

```go
type NetChangeSource interface {
    Events(ctx context.Context) (<-chan struct{}, error)
}
```

- **Linux (`netwatch_linux.go`):** Subscribe to kernel `AF_NETLINK` (`NETLINK_ROUTE`, `RTMGRP_IPV4_IFADDR | RTMGRP_IPV6_IFADDR | RTMGRP_LINK`) using `golang.org/x/sys/unix` (no cgo). If container policy blocks netlink sockets, log once and fall back cleanly to `--monitor-interval`.
- **macOS (`netwatch_darwin.go`):** Watch a `PF_ROUTE` socket (`RTM_NEWADDR` / `RTM_DELADDR` / `RTM_IFINFO`) via `golang.org/x/sys/unix` so `CGO_ENABLED=0` universal builds work without Xcode/cgo (`SCDynamicStore` / `NWPathMonitor` stays optional if cgo builds are ever enabled).
- **Windows (`netwatch_windows.go`):** Use `NotifyAddrChange` / `NotifyIpInterfaceChange` via `golang.org/x/sys/windows` (pure Go syscall).
- **Other platforms (`netwatch_other.go`):** No-op watcher falling back to `--monitor-interval`.

**Coalescing & hook into `node.go`:**
- Debounce bursty DHCP/SLAAC/VPN link events (`750ms` quiet window, `2s` max coalesce deadline).
- Trigger (1) `h.SignalAddressChange()` so `BasicHost` drops cached `InterfaceMultiaddrs()` immediately and drives `node.go:1185`'s `EvtLocalAddressesUpdated` -> `2s` `Directory` reprovide, and (2) a non-blocking signal waking the router connectivity monitor immediately rather than sleeping until the next `--monitor-interval`.
- Record read-only `last_address_change_at` and `address_change_refreshes` counters in `/debug/network-info`.

### Patch 2 — Concrete-IP `--listen` & Non-Loopback `--bind-addr` Safety

- At startup, warn cleanly if `--listen` contains any concrete non-wildcard IP (other than `0.0.0.0` or `::`) or `--bind-addr` specifies a non-loopback address (other than `""`, `127.0.0.1`, or `::1`), recommending wildcard `--listen` + Unix socket / loopback bind.
- On coalesced OS interface changes, check configured listeners; log an explicit actionable diagnostic if a concrete listener disappeared without widening sidecar `--bind-addr` scope or adding unrequested silent fallbacks.

### Patch 3 — Safer `--announce-private` Handling with `--reachability private`

- Preserve exact backward compatibility for callers explicitly setting `--announce-private=true` or `--announce-private=false`.
- Add `--announce-private=auto` (or treat unset `--announce-private` under `--reachability private` as suppressed unless on-prem LAN mode is requested) so roaming relay-reachable nodes publish `/p2p-circuit` cleanly without stale `RFC 1918`, `utun*`, `RFC 6598` CGNAT, or virtual proxy multiaddrs. (Until toggled by default on the fork, emit an actionable startup notice whenever `--reachability private` detects `utun*`/CGNAT/virtual interfaces alongside `--announce-private=true`.)

---

## 5. Fork Maintenance, Go Tests & Release Hygiene

### Targeted Go Tests (`internal/node/`)

1. `TestNetWatchDebounceAndSignalAddressChange`: burst 5 fake `NetChangeSource` events inside `200ms` -> verify 1 debounced `SignalAddressChange()` call fires within `~1s` and drives `EvtLocalAddressesUpdated` -> `Directory` reprovide in `< 5s`.
2. `TestNetWatchWakesRouterMonitorEarly`: with `--monitor-interval=1m` and a fake clock, inject a `NetChangeSource` event at `t = 2s` and confirm immediate router probe without waiting `60s`.
3. `TestConcreteListenAndNonLoopbackBindWarnings`: assert concrete non-wildcard `--listen` and non-loopback `--bind-addr` log structured warnings, while `0.0.0.0`, `::`, `""`, and `127.0.0.1` produce none.
4. `TestAnnouncePrivateMatrix`: table-test `--reachability={private,auto}` x `--announce-private={true,false,auto}` over mock `RFC 1918`, `ULA`, `RFC 6598` CGNAT, and `utun*` lists + `/p2p-circuit`.
5. `TestDebugNetworkInfoUpdatesAfterAddressChange`: confirm `/debug/network-info` reflects updated state and counters inside `< 5s` in offline unit/sandbox tests.

### Fork Hygiene & Compatibility Checks

- Keep fork branches rebased cleanly on pinned upstream `google/agentmesh` tags (`2cd63a2` / `v0.4.0+`) with `CGO_ENABLED=0` builds.
- Publish SHA-256 `checksums.txt` for any built fork archives and verify checksums before installation alongside stock `v0.4.0` compatibility suites (`Step 1D` / `Step 2D`).
