# MS08 local Raft validation *(Historical — Superseded by ADR-0016)*

> **Historical / Superseded (2026-12-20):** [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) superseded [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3` three-voter Raft). This runbook documents an isolated historical development harness only and is **not** an active onboarding, deployment, or release gate. No `etcd` cluster is required or approved for deployment.

This is an isolated development test for [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md). It does not configure the owner's machines, install a plugin or authorize publication.

## Reproduce

Use the repo's Node toolchain, Git, OpenSSL and an independently verified [etcd v3.7.5 executable](https://github.com/etcd-io/etcd/releases/tag/v3.7.5). Set `ETCD_BIN` to its absolute path and run `npm run test:raft` from the repo root. The command fails if the executable is absent or the version differs. The default `npm test` exercises the core protocol with a simulated register. It cannot substitute for this gate.

The harness uses three process-owned temporary data directories, loopback-only peer and client addresses, disposable test certificates and the real v3 transaction gateway. It stops only its own processes. Never point the harness at a running cluster or reuse fixture credentials. Its three process names describe simulated domains on **one** physical machine.

- Lose one member and compete for one revision. Exactly one conditional commit succeeds. Reject wrong cluster IDs, a changed voter roster, stale revisions and missing client credentials.
- Lose two members. Both reads and writes must stop. Restart members with their existing fixture state and verify the winning revision.
- Advance the successor clock before the independent lease expires. Deny early takeover. Compare a renewed lease with an unrenewed control and require the renewed key to block takeover beyond the original expiry. Do not clear the decision when the lease key expires.
- Transfer signed Git checkpoints through the local Mesh fixture. Stop the Anchor and one voter, remove the producer data and recover into a private checkout. Verify continuity, one Epoch 2 execution and rejection after rejoin. Placement and execution are test callbacks. No model is invoked.

## Authority process boundary

The standalone Anchor supports an optional owner-only `raft.json` alongside `anchor.json`. Its only top-level fields are `cluster` and `assignment`. The [cluster schema](../../packages/mesh-anchor/src/raft.ts) takes decimal string `clusterId` and three voters with `domain`, decimal string `memberId` and distinct canonical HTTPS origins in `endpoint`. The [assignment schema](../../packages/mesh-core/src/anchor/handoff.ts) pins one pending Class A task, its goal, repository, base, write scope and four distinct peer identities. Each role has a peer ID, public key and physical domain. The producer and Anchor may share a machine. The receiver and successor may share a different one. All domains must belong to the voter set.

The authority reads `raft-ca.crt`, `raft-client.crt` and `raft-client.key` from its private directory. The CLI cannot enable the loopback fixture exception. With the issuer stopped, `bind-raft` takes the existing exclusive ledger lock and validates the operator, admitted workers and pending assignment before creating the durable cluster record. A rejected local configuration must leave that task ID available for a corrected binding. A configured `start` must reopen that exact binding. Missing, conflicting, modified or uncertain state blocks serving. Local `status` reports the binding, never a quorum or a guarantee of restoration. A lost write response is not permission to reprovision. Only the original issuer holding its exclusive lock can clear a pending reservation when its binding and its in-memory and on-disk ledger digests all still match. Any changed or missing ledger stays blocked.

## Physical gate remains closed

Before a separately approved physical trial, verify all three actual machines and their private Tailscale routes. Distinct endpoint strings alone cannot establish independent hardware. Use dedicated per-host identities, separate peer and client trust roots, restricted authority services, durable fsync and disjoint OS identities and directories for voters, authorities and code execution. Untrusted agents must not read keys, modify data directories, invoke membership changes, delete fencing records or administer the cluster. Verify these restrictions on the exact client transport. The local fixture does not prove production isolation or access control.

Do not force a new cluster, disable fsync, roll back data directories or restore old snapshots under a live identity. Loss of majority state requires explicit reconciliation and new pins before work resumes. If a decision is committed but execution is unconfirmed, preserve the evidence and block replay. Keep Class B operations and publication disabled. Physical acceptance requires independent backup routing, an eligible native executor with a bounded lease, separate-host restore, stale-worker rejection and an iPhone reconnect check.
