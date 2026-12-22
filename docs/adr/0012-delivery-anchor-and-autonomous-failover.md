# ADR-0012 — Delivery Anchor and autonomous lease-fenced failover

**Accepted · 2026-12-17 · Phase 1 (`44a2300`, `16` Anchor tools) live two-Mac Step 1D verified; Phase 2 (`#82`–`#84`, D1–D4) confirmed design target with Step 2A (`#82`) in progress (not yet implemented or live-verified); Phase 3 remains target architecture.**

Supersedes [ADR-0011](0011-hub-free-paseo-collaboration.md); concretely realizes [ADR-0005](0005-exclusive-coordinator-succession.md); refines boundaries for [ADR-0007](0007-distributed-team-state.md), [ADR-0008](0008-persistent-agent-teams.md), and [ADR-0009](0009-app-introduced-machines.md). Amended by [Addendum (2026-12-18)](#addendum-default-temporary-first-use-network-2026-12-18) for decentralized host survivability and low-cost ordinary-computer bootstrap without weakening ADR-0012 continuity, epochs/leases, Class B fencing, or consent rules. *(Historical note: [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) previously proposed fixed 2-of-3 physical `etcd v3` Raft for MS08 Class A failover; [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md) superseded ADR-0014 and retired mandatory Hub/Router startup blocking for Paseo-native discovery on 2026-12-20, while keeping ADR-0012's safety invariants and non-Paseo `acp://`/`a2a://` boundaries.)*

**Scope clarification · 2026-12-19.** [ADR-0013](0013-mesh-product-boundary.md) narrows the original product direction to distributed execution. The Anchor authority and safety decisions below remain in force.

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

**Phase 2 confirmed design decisions (`#82`–`#84`; Step 2A in progress — not yet implemented or live-verified):**

- **D1 — Independent verifier execution mode (`#83`):** Defaults to `hybrid` (structured `argv` acceptance commands executed in a clean isolated worktree with `shell: false` and Git hooks disabled, plus optional independent agent review); schema also supports `command_only` and `agent_only`.
- **D2 — Verifier node isolation policy (`#82`, `#83`):** Defaults to `prefer_different_peer`, enforcing `verifierPeerId !== producerPeerId` whenever another fresh online capability-matching worker exists. Only when a single online eligible worker exists may verification fall back to a fresh isolated worktree session on the same machine, explicitly marked `same_peer_fresh_worktree` in the verdict record, audit trail, and UI; optional `strict_different_peer` forbids same-peer fallback.
- **D3 — Bounded automated repair ceiling (`#82`):** Defaults to `maxRepairRounds = 2`, counted independently from the single-round crash/lease retry limit (`maxAttempts = 3`). Total attempts are capped at `(maxRepairRounds + 1) * maxAttempts` and constrained by `maxWallClockMs`.
- **D4 — Paseo Cockpit entry layout (#84), amended 2026-12-18.** The [final UI](../design/README.md) supersedes the separate default Cockpit tab. Overview owns cross-project decisions and exceptions. Teams, Machines and Settings complete global navigation. Delivery belongs in the repository Explorer because its evidence depends on project and revision. Use existing Paseo chat for conversation. Resolve `{ goalId, escalationId }` links to authorized decisions and keep Anchor configuration and public identity in Advanced settings. This changes presentation only. Anchor authority, the five escalation kinds and approval requirements remain in force.
- **Step 2A Anchor contract delta (`#82`):** Expands Anchor MCP tools from Phase 1's `16` to a target of `19` by adding `anchor_claim_verification`, `anchor_submit_verdict`, and `anchor_list_workers`; adds `role: "execution" | "verification"` to `LeaseToken`; extends Watchdog monitoring to expire `verifying` leases; and completes `anchor_resolve_escalation` transitions for all 5 escalation kinds (`budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, `result_review`).

### 5. Stock `google/agentmesh` `v0.4.0` Compatibility

Remove the mandatory custom-Go-binary barrier (`patches/agentmesh-node-peer-binding.patch`) through two complementary tracks:

- Upstream `target_peer_id` into `google/agentmesh`; and
- Support a verified **stock-`v0.4.0` compatibility mode** using node-verified `X-Peer-Id` combined with Anchor-signed lease and epoch tokens.

This compatibility mode selectively reuses the Ed25519 signed envelope (`packages/mesh-core/src/transport/envelope.ts`), durable `(sender, requestId)` deduplication (`packages/mesh-core/src/transport/receiver.ts`), and removal tombstone (`packages/mesh-core/src/transport/machines.ts`) patterns preserved on local branch `archive/hub-free-spike`.

### Addendum: Default Temporary First-Use Network (2026-12-18)

Target amendment ([modular specs `MS01`–`MS10`](../specs/mesh/README.md), [PRD FR-8.3](../product/prd.md#fr-8-setup-config-generation--diagnostics)). Whole-host outage failover remains unsolved on `f7c3711`. Keep target design distinct from observed runs: `44a2300` Step 1D verified an independent Anchor surviving worker crashes, while a separate stock four-peer loopback lab probe saw a pre-attached second router and Anchor survive producer + `agentmesh-one` loss (`Epoch 2` restored Milestone 2), then saw HTTP `502` on a pinned operator read after closing the sole Anchor post-completion (sequential check after completion, no full-host live proof). A `2026-12-18` loopback `ClassAHandoff` run ([design.md §4.7](../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target)) also passed one isolated Epoch 2 Class A continuation over three fixed local witness directories with replay fenced and no accepted ref, proving neither physical host loss, general HA, consensus protocol, nor Class B/production readiness.

**Historical Google route.** [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md) supersedes automatic Google bootstrap for Paseo installations. The original first-use decision below describes the optional Google integration.

Once installed, the plugin automatically prepares a local private network on an ordinary computer with zero user terminal, path, service config, key, daemon, or paid-server steps. It avoids LAN IP pinning, leaves external nodes and their trust records untouched, and recovers missed signing key rotations only via authenticated continuity from the same owned authority while diagnosing third-party outages. Isolated macOS `arm64` `0.21.3` empty-profile self-start passed locally ([design.md §4.7](../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target)), and a separate test verified recovery across a missed rotation. The published preview and other platforms require an external node. Joining, pairing and multi-host recovery remain open. This lowers initial cost while preserving ADR-0012 continuity, epochs/leases, no-split-brain invariants, credentials, and consent protections. *([ADR-0016](0016-paseo-native-mesh-and-agent-teams.md) superseded [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md)'s `etcd v3` cohort on 2026-12-20; no `etcd` cluster is required or deployed.)*

- **No irreplaceable host & fail-closed takeover invariant:** Target requires zero single irreplaceable physical host, covering simultaneous mid-run loss of original creator, enrollment/control, sole original router, original Anchor, and milestone store. Authoritative takeover requires four concurrent conditions (validated `recoverable` data across two physical failure domains via independent full-context restoration without original disk plus eligible authorized executor, verified authenticated route, elapsed lease grace, and valid exclusive decision authority), rejects returning stale owners, blocks split-side authorization, and forbids timeout self-election. Whenever any prerequisite is missing, automatic takeover stays blocked fail closed. *([ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 `etcd v3` Raft cohort is historical and superseded by [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md).)*
- **Lease-expiry stop, cross-host Class B fencing & planned offline work:** Without reachable authority (including two-host partitions where exclusivity is unprovable or current sole-Anchor outage), protected workers stop strictly at lease expiry (grace only postpones authority-side reassignment), reassignment/publication/Class B writes block, and activation never promises failover. Because local Anchor Class B guard state does not survive host loss, target Class B commits intent, approved commit, epoch, operation ID + digest, and approval bound to that exact operation, commit, and valid epoch (never generic per-epoch approval) across surviving storage pre-execution paired with receiver/`egress://` fencing (`egress://` enforcement target, not delivered on `f7c3711`) and blocks unknown-outcome auto-replay or blind retry until reconciliation. **Planned offline local candidate work (not implemented):** separate, explicitly pre-authorized, scoped, isolated, time- and budget-limited local candidate work may run on a dedicated local branch without claiming ownership, shared writes, or delivery, keeping both candidates on rejoin after revocation checks for explicit reauthorization and independent verification.

### Owner workflow enforcement

**2026-12-20 · Implementation decision within the accepted boundary.** Retain one protected execution route. A Paseo registration is suitable for presence. The [isolated probe](../architecture/owner-workflow.md#reproducible-evidence) observed provider initialization before a target agent hook could reject a launch. The installed hook has no authenticated sender and attempt binding. Direct Connected Hosts agent creation cannot meet the pre-effect authorization requirement. Do not substitute a prompt, terminal or private daemon RPC.

The receiving host makes the final decision using current grants and identity. Unknown work stays blocked until reconciled. A local elapsed-time deadline bounds execution even if wall time moves backward. A failed stop remains fenced and consumes its slot. Lease expiry can still permit a successor under the existing authoritative fencing rules. No delayed acknowledgement extends an expired lease.

Fixed local witness directories exercise the continuation contract only. *(Historical note: [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 physical `etcd v3` Raft cohort was superseded by [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md) on 2026-12-20; no `etcd` cluster is approved for deployment.)* Do not enable a new writer on heartbeat loss, presence changes or a saved milestone.

## Consequences & Implementation Boundary

### Current Status (`44a2300` / Step 1D) vs. Target Scope (Phases 2–3)

- **Phase 1 — Implemented & Live Two-Mac Verified (`44a2300` / Step 1D S1–S7):** Always-On Delivery Anchor (`16` MCP tools), off-device Git staging refs, `<512 KiB` SHA-256 chunks, continuous worker milestone pushes, lease/epoch automatic Class A failover, Class B pre-approval and anti-replay guardrails, and stock `google/agentmesh` `v0.4.0` compatibility are implemented and live-verified across two Macs over Cloudflare Tunnel + separate NAT ([Step 1D evidence](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17)). Legacy Paseo delegation prior to Phase 1 still uses single-host coordination and `patches/agentmesh-node-peer-binding.patch`.
- **Phase 2 — Confirmed Design Target / Step 2A In Progress (`#82`–`#84`; not yet implemented or live-verified):** Step 2A (`#82`, in progress: 19-tool Anchor verification state machine, `LeaseToken.role`, `verifying` watchdog, D2/D3 repair limits, 5-kind escalation resolution); Step 2B (`#83`, blocked by `#82`: Paseo Bridge `hybrid`/`command_only`/`agent_only` isolated-worktree verifier runner + Cockpit evidence/worker RPCs); Step 2C (`#84`, blocked by `#83`: Paseo Overview and repository Explorer, 5-kind exception inbox, notification deep links, and Anchor settings).
- **Phase 3 — Target Scope:** Pluggable Plane 3 Persistent Agent Teams over Plane 2, non-Paseo `acp://`/`a2a://` worker admission, Class B `egress://` policy hardening, and multi-node live failover acceptance.

### Operational Trade-offs

- **Anchor availability dependency:** Co-locating an Anchor with `agentmesh-one` moves that single point of failure from the laptop to the Anchor host and leaves it present there. If the sole Anchor and its node go offline, authoritative reads, reassignment, and publication fail closed (observed returning HTTP `502` on a pinned operator read even while attached to a surviving router), Class B external mutations stay fenced, and unaffected local Class A work runs only until lease expiry without issuing external side effects.
- **Bounded work loss on sudden power loss:** Uncommitted work produced after the last off-device milestone push (`refs/agentmesh/<run>/<task>/<attempt>`) may require re-execution by the replacement attempt, while verified milestone commits and artifacts remain recoverable off-device.
- **Preserved gates:** Existing M0–M3, `#17`, `#40`, and `#55` historical evidence and release gates remain distinct from Phase 1–3 Delivery Anchor verification.
