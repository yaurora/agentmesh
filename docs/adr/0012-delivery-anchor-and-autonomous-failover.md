# ADR-0012 — Delivery Anchor and autonomous lease-fenced failover

**Accepted · 2026-12-17 · Architecture decision accepted for Phases 1–3; not yet implemented in code on `9237b84`.**

Supersedes [ADR-0011](0011-hub-free-paseo-collaboration.md); concretely realizes [ADR-0005](0005-exclusive-coordinator-succession.md); refines boundaries for [ADR-0007](0007-distributed-team-state.md), [ADR-0008](0008-persistent-agent-teams.md), and [ADR-0009](0009-app-introduced-machines.md).

## Context

**Product North Star.** `agentmesh` targets a fault-tolerant, autonomous SDLC delivery network built on `google/agentmesh` (`v0.4.0+`) where a human can drive any capable device from anywhere, any individual node or agent can go offline or lose power at any moment without losing or stopping goals or tasks, and human attention is reserved for business expectations, executable acceptance criteria, and final result review.

Two prior architectural paths fail this goal:

1. **Hub-free app-only transport ([ADR-0011](0011-hub-free-paseo-collaboration.md)).** Routing coordination and message exchange solely through an open Paseo app halts delivery whenever the desktop or mobile app or laptop closes, and shuts out non-Paseo headless, Linux, and GPU machines that belong in an owner's delivery network.
2. **Stop-confirmation-gated failover and single-host coordination.** Requiring the original worker host to reconnect and confirm retirement (`Waiting for stop confirmation`), combined with single-host laptop coordination, stalls unattended SDLC whenever a machine disconnects or loses power.

## Decision

### 1. Three-Plane Architecture

Separate network transport, delivery continuity, and team governance into three cleanly decoupled planes:

- **Plane 1 — Network & Zero-Trust Substrate:** `google/agentmesh` (`v0.4.0+`, pinned at `2cd63a2`) provides the `agentmesh-one` NAT-piercing relay and control plane, `mcp://`, `a2a://`, `acp://`, and `egress://` service primitives, libp2p QUIC/TLS transport, and Biscuit + Datalog authorization policy.
- **Plane 2 — Always-On Delivery Network Kernel:** Host- and governance-agnostic `@agentmesh/core` paired with a lightweight **Always-On Delivery Anchor** managing Goals, Runs, Tasks, Attempts, heartbeat leases, monotonic fencing epochs, off-device Git milestone refs, SHA-256 artifact chunks, and Class A/B effect boundaries.
- **Plane 3 — Pluggable Organization Strategies & Human Cockpit:** Autonomous organization modules — with Persistent Agent Teams ([ADR-0008](0008-persistent-agent-teams.md)) as the first strategy, replaceable in the future without rewriting Plane 2 — plus the Paseo Cockpit UI (goal input, live autonomous trajectory, exception inbox, and candidate evidence review).

### 2. Lightweight Always-On Delivery Anchor (realizes [ADR-0005](0005-exclusive-coordinator-succession.md))

Deploy a lightweight **Always-On Delivery Anchor** co-located with `agentmesh-one` (on a small VPS, Cloud Run, or always-on host). The Anchor realizes ADR-0005's single independent authority and holds:

- Authoritative Goal, Run, Task, and Attempt state;
- Monotonic fencing epochs and active worker heartbeat leases;
- An off-device Git staging ref mirror scoped per attempt (`refs/agentmesh/<run>/<task>/<attempt>`);
- A SHA-256 content-addressed artifact store transferring payloads in `<512 KiB` chunks (safely below upstream `google/agentmesh` `#1091`'s 1 MiB stdio MCP reply ceiling).

### 3. Effect-Class Isolation & Autonomous Lease-Fenced Failover

Partition all task work into two explicit effect classes:

- **Class A (safe/isolated work):** Coding, refactoring, builds, unit/integration tests, and code review. Workers run in isolated worktrees or sandboxes with read-only `egress://`, write only to attempt-scoped Git refs (`refs/agentmesh/<run>/<task>/<attempt>`), and push milestone commits continuously off-device to the Anchor. On heartbeat or lease expiry, the Anchor atomically increments the fencing epoch and automatically dispatches a replacement attempt on an eligible online worker starting from the latest pushed milestone ref — **zero human stop-confirmation required**. Returning stale workers have late writes rejected or archived harmlessly.
- **Class B (irreversible/external mutations):** Pull request creation or updates, branch merges, deployments, and external writes. Class B operations are strictly fenced by the current Anchor epoch, short-lived attenuated Biscuit credentials, and `egress://` policy enforcement. Partitioned or stale workers are cryptographically unable to execute Class B mutations.

### 4. Autonomous Verification Loop & Exception-Only Escalation

Workers execute autonomously inside sandboxed guardrails without per-tool permission popups. Completed Class A execution feeds an independent verifier evaluated against the human's executable acceptance criteria with bounded automated repair loops. Delivery escalates to the human **only** on business ambiguity, retry or budget exhaustion, policy conflict, or final Class B approval and result review.

### 5. Stock `google/agentmesh` `v0.4.0` Compatibility

Remove the mandatory custom-Go-binary barrier (`patches/agentmesh-node-peer-binding.patch`) through two complementary tracks:

- Upstream `target_peer_id` into `google/agentmesh`; and
- Support a verified **stock-`v0.4.0` compatibility mode** using node-verified `X-Peer-Id` combined with Anchor-signed lease and epoch tokens.

This compatibility mode selectively reuses the Ed25519 signed envelope (`packages/mesh-core/src/transport/envelope.ts`), durable `(sender, requestId)` deduplication (`packages/mesh-core/src/transport/receiver.ts`), and removal tombstone (`packages/mesh-core/src/transport/machines.ts`) patterns preserved on local branch `archive/hub-free-spike`.

## Consequences & Implementation Boundary

### Current Code (`9237b84`) vs. Target Architecture (Phases 1–3)

- **Current state at `9237b84`:** Uses single-host coordination, operator-confirmed worker retirement (`Waiting for stop confirmation`), the patched peer-bound Go node (`patches/agentmesh-node-peer-binding.patch`), and local harnesses for ADR-0005, ADR-0007, ADR-0008, and ADR-0009. None of the Always-On Delivery Anchor, lease-fenced automatic Class A failover, `<512 KiB` Anchor chunk transfer, or stock-`v0.4.0` compatibility mode are implemented in code at `9237b84`.
- **Target implementation (Phases 1–3):** Phase 1 introduces the Delivery Anchor kernel, off-device Git refs, `<512 KiB` SHA-256 chunks, and stock `v0.4.0` compatibility; Phase 2 delivers lease-fenced autonomous Class A failover, Class B cryptographic epoch + Biscuit + `egress://` fencing, non-Paseo `acp://`/`a2a://` admission, and autonomous verification with bounded repair loops; Phase 3 integrates pluggable Plane 3 Persistent Agent Teams and the Paseo Cockpit UI with live multi-machine failover acceptance.

### Operational Trade-offs

- **Anchor availability dependency:** Reserving an always-on Anchor co-located with `agentmesh-one` eliminates single-laptop coordination failure; if the Anchor itself is unreachable, Class B external mutations fail closed while existing local Class A workers continue within their active epoch without issuing external side effects.
- **Bounded work loss on sudden power loss:** Uncommitted work produced after the last off-device milestone push (`refs/agentmesh/<run>/<task>/<attempt>`) may require re-execution by the replacement attempt, while verified milestone commits and artifacts remain recoverable off-device.
- **Preserved gates:** Existing M0–M3, `#17`, `#40`, and `#55` historical evidence and release gates remain distinct from Phase 1–3 Delivery Anchor verification.
