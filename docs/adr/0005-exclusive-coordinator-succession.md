# ADR-0005 — Exclusive coordinator succession

- **Status** — Accepted as the protocol decision for [#29](https://github.com/yaurora/agentmesh/issues/29). Live transfer remains disabled.
- **Date** — 2026-12-16
- **Scope** — One protected team run, not general [team-state writes](0007-distributed-team-state.md). The [continuity design](../architecture/design.md#44-continuity-across-machines) treats coordinator loss separately from worker and lead loss.
- **Realization (2026-12-17)** — [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) concretely realizes this single independent authority via the Always-On Delivery Anchor co-located with `agentmesh-one` and adds lease-fenced automatic Class A failover (target architecture for Phases 1–3; not yet implemented on `9237b84`). [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) (2026-12-20, no deployment or live evidence yet) approves fixed 2-of-3 physical Raft (`etcd v3` over Tailscale mTLS on MacBook, Windows, and NAS) for MS08 Class A failover only, with no election on timeout and one vote blocking.

## Context

During a partition, two coordinators can each have a plausible copy of a run. An isolated receiver may also hold a previously correct owner identity. Reachability and timestamps cannot establish who may authorize the next action.

## Decision

Use a single independent authority for the run. Every receiver must reach the same linearizable authority for every new decision. Each run has a durable record of the owning peer, monotonically increasing ownership epoch, acknowledged revision and digest of the complete run record. The operator provisions the initial record once. A candidate, an agent and a worker cannot nominate themselves through a task RPC.

1. Before succession, an authorized management service validates that the candidate is eligible and holds the latest acknowledged run record. The record includes the approved plan, assignments, decisions, active claims, reservations, deduplication keys, pending intents and effect receipts. Storage must be durable outside the old coordinator's failure domain, verified against the digest and permitted by export and residency policy.
2. The authority serializes transfer and decision acceptance for that run. Transfer compares the full expected record, rejects a pending decision, installs one eligible successor and increments the epoch atomically. Concurrent offers for the preceding epoch lose. No election follows a timeout.
3. Before acting, the receiving host authenticates the sender, checks its local grants and binds the decision digest to the exact authorized operation. It asks the authority to commit that decision against the current run, owner, epoch, revision and record digest. The request includes the receiver and a fresh challenge. Only a matching authenticated acknowledgement of a durable pending decision permits that receiver to proceed. Cached responses cannot authorize new work.
4. While an intent is pending, the authority refuses all new decisions and transfers for that run. After reconciliation, the management service verifies the receipt and an independently stored, complete next revision. The authority atomically advances the acknowledged revision and clears the intent. An uncertain outcome stays pending. Owners must reconcile effects before any retry.
5. Restart requires the authoritative record including pending work. Missing, corrupt, rolled-back or conflicting state, loss of the independent writer guarantee, or lack of a current acknowledgement means **Waiting for coordinator**. A returning owner must obtain the current epoch. Earlier authorizations cannot be replayed. Existing authorized work can continue only within its original limits.

## Deployment and evidence

Eligible deployments need an independently administered, authenticated authority with one enforced writer, durable monotonic storage, trusted management of replica acknowledgements, and this gate at every receiver. The authority may itself be a single point of unavailability. No receiver grants a new decision during isolation. Ordinary Paseo installations keep the original assigning host as sole coordinator.

The [core reference](../../packages/mesh-core/src/tasks/authority.ts) models one external writer with a private atomic file. Its management calls represent already verified eligibility and replication acknowledgements. The [receiver tests](../../packages/mesh-core/test/authority.test.ts) exercise competing transfers, isolated and stale receivers, missing proof, pending effects, restart and return of an old owner. A test file cannot enforce exclusive writer deployment, replicate a complete run or provide rollback protection. The example is outside the public package exports and plugin RPCs. The [persisted survivor harness](../../packages/mesh-core/src/tasks/replica.ts) exercises #33 and #35 with a separate replica directory and an authenticated host boundary. The authority serializes publication using an exclusive `authority.json.lock` directory and rechecks the durable head under the lock. A lock surviving a crash requires management recovery after independently verifying the absence of an active writer. Never remove it on a timeout. Live integration requires a trusted provider and the deployment conditions above.

A coordinator receipt grants no project access, worker isolation, lead identity, export right or permission to deploy. The worker may still be running. Any replacement requires the independent checks in [#28](https://github.com/yaurora/agentmesh/issues/28).
