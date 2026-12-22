# ADR-0007 — Fully distributed multi-writer team state

**Superseded for the Paseo plugin.** [ADR-0017](0017-mesh-only-plugin.md) removes team management and replication from the plugin. This record documents the earlier core strategy.

**Accepted · 2026-12-16 · Design target, not deployed.**

**Boundary with [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) (2026-12-17, Phases 1–3 target; not yet implemented on `9237b84`):** Plane 2 Goal, Run, Task, Attempt, Lease, and Checkpoint state is Anchor-authoritative; Plane 3 team configuration and memory may use multi-writer team state as an optional governance module.

## Context

Team records such as evidence and task proposals live on the assigning host today. When it goes offline, other members cannot record progress, and a partition can leave members with no shared view at all. [ADR-0005](0005-exclusive-coordinator-succession.md) already requires one independent authority for exclusive run decisions; that authority may itself be unavailable. Upstream Google AgentMesh can carry peer requests but offers no [multi-writer store or offline delivery](../architecture/agentmesh-capabilities.md#distributed-team-state-what-can-we-reuse).

## Options considered

- **Single home-node writer (current).** Simple and serialized, but every write stops when that host is unreachable.
- **Elected leader with a quorum log.** Survives the loss of a minority. In the target scenario the origin is offline and the two survivors are isolated from each other, so no majority exists and neither side can write.
- **Multi-writer replication with explicit conflicts.** Every authorized replica can write locally and reconcile later. Concurrent decisions must be preserved and surfaced, not serialized.

## Decision

Authorized nodes can independently record team changes without a home node, elected writer or central write service. Replicas holding the same authorized changes for a scope must agree, including on unresolved conflicts. Preserve competing decisions rather than silently overwriting one. Each change is signed by its author and verified at every replica, independent of the peer that delivered it. Membership is the set of [mesh machines](0009-app-introduced-machines.md) each host records, not multi-writer state.

Recording a change is not permission to execute it. ADR-0005 still governs exclusive decisions within a protected run, and [#41](../specs/cross-session-coordination.md) still serializes reservations at their authority. A partition must not grant a second worker authority to act on the same task. The [specification](../specs/distributed-team-state.md) classifies the first-increment records and leaves the replication protocol and library open.

### Local commit boundary · 2026-12-20

Serialize edits inside each replica. Recheck the expected revision in that queue. Stage a team's fields together, sign the changes and write the complete draft before publishing it to readers or peers. The same commit boundary applies to incoming changes, explicit identity pins, quarantine decisions and acknowledgements. A failed rename leaves the previous projection visible. This preserves independent writers and does not grant work authority.

## Consequences

- Writes continue through any partition, but users must see and resolve conflicts. Conflict handling becomes a product surface, not an internal detail.
- Replicated history grows with every change. Retention, compaction and residency expiry need a later decision.
- Per-change signatures add key handling and verification cost to every replica.
- Removing a machine stops future exchange but cannot recall data it already holds.
- A conflict cannot become execution while the protected authority is unavailable.
