# 04 — Connections, Routers, Roaming & Outage Limits (`MS04`)

[Modular Map](README.md) · [PRD §4 FR-7.1](../../product/prd.md#fr-7-security-policy--trust-boundaries) · [PRD §4 FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics) · [PRD §5](../../product/prd.md#5-non-functional-requirements)

> **ADR-0016 scope note (2026-12-20):** The `google/agentmesh` control-plane/router contract below (`agentmesh-one`, `/mesh/` router attachment, `503` vs. `502`, `#85` node roaming) applies to the **legacy/non-Paseo `google/agentmesh` transport** only. Paseo-native discovery and capability inspection run over Paseo Connected Hosts and App multi-host visibility (`PN-01` in [`paseo-native-mesh.md`](../paseo-native-mesh.md)).

## Responsibilities

- Maintain authenticated P2P and NAT-traversed relay connectivity across ordinary consumer NATs and carrier networks.
- Separate **direct HTTPS control-plane reachability** (enrollment, policy/directory updates, credential renewals) from **`/mesh/` data-plane router dependence**: `google/agentmesh` `v0.4.0` requires at least one live authenticated router attached for `/mesh/` routing.
- Survive host Wi-Fi, phone-hotspot, and VPN IP changes (`#85`) without LAN IP pinning, losing task identity, or corrupting execution when an authenticated router stays reachable, and recover overlapping address loss plus missed signing key rotations only via authenticated continuity from the same owned authority.
- Support independent pre-attached backup routers while preventing false assumptions about always-reachable magic endpoints or insufficient backup state.
- Distinguish zero-router unavailability (`503` service unavailable) from post-completion sole-Anchor unavailability (`502`).

## Actors, Inputs & Resulting Information

- **Actors:** Node transport client, Authenticated mesh router(s), HTTPS Control Plane (`agentmesh-one` or successor authority).
- **Inputs:** OS interface change signals, authenticated router peer attachments, control-plane credential/policy leases.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `RouterAttachmentState`: attached authenticated router count, full discovery/peer-evidence freshness status, reachable authorized provider indicator, route mode (P2P vs. relay).
  - `ControlPlaneLeaseStatus`: direct HTTPS reachability flag, remaining credential validity window, last policy/revocation sync stamp.
  - `AddressChangeEvent`: sanitized interface-transition notice (no raw internal IP leakage in UI/logs/diagnostics), endpoint refresh state, recovery probe result.

## Happy Path

1. Participating hosts attach to at least one authenticated router over P2P or NAT relay and maintain direct HTTPS reachability to the control plane as available.
2. When a laptop changes Wi-Fi networks, loses a prior LAN IP, or toggles a VPN (`#85`), the runtime avoids LAN IP pinning, detects the interface transition, refreshes dial addresses, recovers missed key rotations only via authenticated same-authority continuity, and resumes `/mesh/` connections through the attached router without dropping the current task.
3. If the initial router leaves mid-run while an independent pre-attached backup router remains connected with **current full discovery and peer evidence** and a **reachable authorized service/execution provider**, `/mesh/` communication continues through that backup router.

## Denial, Outage & Recovery

- **Zero live routers (`503`):** When zero authenticated routers are attached, `/mesh/` requests fail closed with `503` service unavailable and clear Cockpit diagnostics. This `503` router-absent state is distinct from the observed `2026-12-18` sole-Anchor outage where stopping the Anchor and its node caused a pinned operator read to return HTTP `502` even while attached to a surviving router.
- **Incomplete backup router state:** Presence of a secondary router alone is insufficient if it lacks current full discovery/peer evidence or if no authorized provider is reachable behind it. Those missing conditions block silent continuation and surface an actionable recovery reason (`10`).
- **Control-plane outage bounds:** Direct HTTPS control-plane outages suspend new enrollments, revocations sync, and renewals while allowing active `/mesh/` sessions to run only until existing valid credential and lease TTLs expire. Long outages beyond TTL block renewals and fail closed without silently extending trust.
- **Address-loss and missed key-rotation overlap (regression target, validation open):** If a Mac loses its prior LAN IP while asleep across a signing key rotation window, the owned supervisor avoids LAN IP pinning, recovers owned processes only via verified ownership and start identity, and restores key continuity strictly through authenticated proof from the same owned authority. Unauthenticated new keys, different-network substitution, external defaults/processes, and third-party router/CP outages fail closed with honest diagnostics.
- **Sanitized roaming & third-party errors:** Concrete bind lockouts, unrecoverable NAT stalls, or third-party outages report clear sanitized causes without leaking raw host IP addresses in UI notices or telemetry.

## Module Handoff

Provides verified reachable peers and router health (`MS04`) to [05 — Capabilities & Placement](05-capabilities-placement.md) and [08 — Movable Authority, Failover & Rejoin](08-failover-rejoin.md).

### Local implementation boundary · 2026-12-20

During a short route outage, keep the same agent, attempt and epoch while the lease is valid. Renew on the original authority when it returns. An interface change and a missed heartbeat are separate signals. Local tests exercise them separately. Roaming with physical sleep and key rotation still needs acceptance.

## Acceptance Cases

- **`MS04-01` (`positive` — Separate-NAT P2P and relay continuity):** Peers across distinct consumer/hotspot NATs exchange authenticated `/mesh/` calls over relay or P2P upgrade -> session stays bound to verified peer identities without manual port forwarding.
- **`MS04-02` (`positive` — IP/Wi-Fi/VPN roam without task drop):** Worker host changes network interface/IP mid-task while an authenticated router stays attached -> address refresh and backoff probe restore traffic within lease TTL while preserving run/attempt state.
- **`MS04-03` (`positive` — Pre-attached backup router with complete evidence sustains work):** Initial router stops mid-run while an independent pre-attached backup router holds current full discovery/peer evidence and a reachable authorized provider -> `/mesh/` calls and milestone sync continue uninterrupted.
- **`MS04-04` (`negative` — Zero routers returns `503`, incomplete backup blocks silently):** Zero live authenticated routers attached OR backup router lacks current peer evidence / reachable provider -> `/mesh/` path fails closed with `503` (distinct from sole-Anchor `502`) and clear Cockpit recovery status.
- **`MS04-05` (`negative` — Control-plane outage respects credential TTL):** Direct HTTPS control plane becomes unreachable beyond cached credential validity -> existing sessions run at most to existing TTL, report third-party outage diagnostics, reject new trust grants or renewals, and never synthesize an unauthenticated bypass endpoint.
- **`MS04-06` (`negative` — Non-roamable interface binding or third-party outage surfaces sanitized diagnostics):** Unrecoverable concrete bind, interface restriction, or third-party router outage stalls dial -> operator sees actionable Cockpit notice naming missing route health or third-party unavailability with zero LAN IP pinning or raw internal IPs exposed.
- **`MS04-07` (`positive` — Address-loss and missed key-rotation overlap recovery):** Participating host loses its prior LAN IP while offline across a signing key rotation -> owned runtime avoids LAN IP pinning and restores process and key continuity automatically via authenticated continuity from the same owned authority without manual steps, and rejects unknown authorities without changing stored trust or taking over external processes. *(Local stock-binary rotation recovery passed in isolation. The combined physical test remains open.)*
