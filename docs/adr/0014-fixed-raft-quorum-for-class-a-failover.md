# ADR-0014 — Fixed Raft quorum for MS08 Class A failover

**Superseded by [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md) · 2026-12-20 (no etcd, no managed-etcd voters).** *(Originally accepted 2026-12-20 for MS08 Class A failover only; historical body preserved unchanged below.)*

Amends [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) by settling its MS08 Class A consensus decision and realizes [ADR-0005](0005-exclusive-coordinator-succession.md) for the owner's fixed multi-host quorum. Leaves [ADR-0007](0007-distributed-team-state.md) (Plane 3 multi-writer team state) and [ADR-0013](0013-mesh-product-boundary.md) (distributed-execution product boundary) unchanged.

## Context

[ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) left production election mechanics open after single-Anchor outages blocked authoritative takeover and local fixed witness directories ([`HandoffVotes`](../../packages/mesh-core/src/anchor/handoff-votes.ts)) exercised only single-host contract behavior. The owner needs an unambiguous, crash-fault-tolerant authority decision for MS08 Class A failover across owned physical hardware without introducing phones, tunnels, extra same-host containers, or unapproved dynamic membership protocols.

## Decision

1. **Fixed Raft quorum (2 of 3 physical voters).** Use a fixed three-voter cohort spanning three distinct physical hosts: MacBook, Windows desktop, and Linux NAS. A majority of **2 of 3** agreeing voters is required for every authoritative commit. No phone, tunnel, or extra container on the same host (such as a second container on the NAS) may act as a voter or count as a second failure domain. Changing cohort membership or adding dynamic voter reconfiguration requires a new ADR.
2. **Backend and transport (`etcd v3` over Tailscale mTLS).** Run `etcd v3` over Tailscale with strict mutual TLS (mTLS) for both peer and client traffic. Tailscale provides private network reachability only. It never grants mesh enrollment, project access, execution consent, or Class B authority.
3. **Scope limited to MS08 Class A only.** This quorum governs MS08 Class A exclusive epoch/lease fencing and successor selection only. It excludes Class B external mutations (`MS09`), Plane 3 team state ([ADR-0007](0007-distributed-team-state.md)), general-purpose consensus, and replacing `google/agentmesh` discovery, enrollment, or transport.
4. **No timeout election, and one vote blocks.** Heartbeat loss, presence loss, or local timeout never triggers self-election. A single surviving voter (1 of 3, such as the NAS alone when Windows is asleep and MacBook is offline) blocks takeover fail closed. Disconnected protected workers stop strictly at lease expiry without running into reassignment grace.
5. **Four concurrent prerequisites for Class A takeover.** Automatic MS08 Class A failover from the last confirmed milestone requires all four simultaneously:
   - Verified `recoverable` checkpoint closure (`MS07`) and an eligible authorized executor (`MS03`, `MS05`).
   - Verified authenticated route between surviving peers and the quorum.
   - Elapsed lease grace (`graceUntil`).
   - Linearizable `2 of 3` Raft quorum commit in `etcd v3` over Tailscale mTLS.

## Enforcement

Each managed assignment binds the cluster ID, sorted voter IDs and physical domains, scoped repository and distinct role keys. Endpoints are routes. A missing majority, lost binding, incompatible membership or unverifiable reply must block authority operations. The decision register uses atomic transactions with revision comparisons and linearizable reads. An expiring auxiliary key protects the prior lease plus grace. A single transaction must observe both its absence and the exact previous assignment revision to record a successor. A losing contender cannot issue work. Keep the decision record after the guard expires. A pending mutation with an uncertain ledger outcome blocks takeover.

A checkpoint notice alone authorizes nothing. Keep content and execution credentials outside Raft. Verify the receiver's signed receipt against the exact milestone, validate the independent restore again and require current executor and route evidence. A private continuation cannot promote a Git ref or publish an external effect. The protocol assumes a fixed, crash-fault-only cohort. Cluster administration, worker isolation and loss of durable voter state have separate [operational gates](../runbooks/raft-local.md#physical-gate-remains-closed).

## Consequences and Evidence Boundary

- **No physical deployment.** The [local gate](../runbooks/raft-local.md) exercises three real etcd processes, a signed Anchor and Git on the same development machine. No `etcd v3` cluster is deployed on the MacBook, Windows desktop, or NAS, and no live physical-host failover evidence exists yet.
- **Honest availability bounds.** Single-host and two-host onboarding remain free of mandatory NAS or paid-server prerequisites. When fewer than 2 of 3 physical voters are reachable, the UI must report takeover as blocked with the missing prerequisite rather than promising automatic failover.
- **Local harnesses remain contract tests only.** Existing `ClassAHandoff` and [`HandoffVotes`](../../packages/mesh-core/src/anchor/handoff-votes.ts) tests using fixed local directories verify single-host contract invariants only and do not establish `etcd v3`, Tailscale mTLS, or physical-host failover evidence.
- **Future scope stays gated.** Extending consensus beyond MS08 Class A, changing the fixed three-host voter set, enabling Class B cross-host automation, or retiring the `google/agentmesh` router each requires a separate ADR decision.
