# 08 — Movable Authority, Failover & Rejoin (`MS08`)

[Modular Map](README.md) · [PRD §4 FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics) · [PRD §4 FR-9.3](../../product/prd.md#fr-9--teams-and-continuity-across-machines-post-release) · [ADR-0012](../../adr/0012-delivery-anchor-and-autonomous-failover.md) · [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md) *(supersedes [ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md))*

> [!NOTE]
> The `2026-12-18` four-peer loopback `ClassAHandoff` prototype committed one pre-authorized Class A continuation over three fixed local witness directories after simulated control-plane and Anchor loss with bounds recorded in [design.md §4.7](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target).

## Responsibilities

- Eliminate any irreplaceable physical host by specifying movable logical authority across eligible surviving peers without relying on arbitrary timeout self-election.
- Enforce **strict worker stop at lease expiry** (never at `TTL + grace`, using any grace interval solely to postpone authority-side reassignment).
- Define target automatic failover across simultaneous loss of the original creator, enrollment/control plane, sole original router, original Anchor, and milestone store together.
- Isolate planned future offline local candidate execution on explicit candidate branches without claiming task ownership, shared writes, or Class B delivery.
- Preserve clear honesty boundaries for two-host partitions, superseded historical proposals (*[ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 `etcd v3` cohort was superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md) on 2026-12-20; no `etcd` cluster is approved or deployed*), and observed `2026-12-18` post-completion sole-Anchor HTTP `502` behavior.

### Owner-visible readiness

Report recoverability separately from current ability to take over. Re-evaluate all four conditions when a machine sleeps or a route changes. A reachable provider on a partitioned worker cannot renew an execution lease. Provider loss with an intact lease follows task policy. Neither signal independently authorizes a new writer. A NAS with a checkpoint may lack authority or an eligible executor. Explain the missing condition and re-evaluate automatically. See the [partition and survivor checks](../acceptance.md#owner-workflow-review).

## Actors, Inputs & Resulting Information

- **Actors:** Movable Delivery Authority, Original/Surviving Workers, Offline Pre-Authorized Local Worker (future target), Returning Stale Worker.
- **Inputs:** Lease expiry timestamps, monotonic fencing epochs, cross-domain `recoverable` closures (`07`), live router/peer reachability (`04`), worker placement availability (`05`).
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `AuthorityLeaseRecord`: active holder/peer, `leaseExpiresAt`, optional `reassignmentGraceUntil` (for reassignment delay only, never worker run extension), monotonic `epoch`.
  - `TakeoverEligibilityProof`: four concurrent conditions (`recoverable` cross-domain closure, reachable trusted network, valid decision authority, eligible executor).
  - `OfflineCandidateBranchRecord` *(planned future target, not implemented)*: explicit pre-authorization grant, branch scope, time/budget cap, non-authoritative local status.

## Happy Path (Target Operational Continuity)

1. Protected worker renews heartbeat leases against authoritative storage and stops execution **at or before `leaseExpiresAt`** if renewal fails.
2. When the host holding creator, enrollment/control plane, original router, Anchor, and milestone store fails mid-run, surviving peers do **not** self-elect via timeout alone.
3. If surviving hosts satisfy all four concurrent takeover prerequisites (cross-domain `recoverable` closure in [07](07-checkpoints-replication.md), reachable trusted network with backup router in [04](04-connections.md), valid movable decision capability, and eligible worker in [05](05-capabilities-placement.md)) after lease + grace, authority advances monotonically to Epoch `N + 1` and dispatches resumption from the last confirmed milestone without manual user reconfiguration or stop confirmation.
4. Any late stale worker reconnecting from Epoch `N` receives `409` epoch fencing, ceases stale claims, and reconciles without overwriting newer state.

## Denial, Outage & Recovery

- **Lease-expiry worker stop (no `+ grace` execution):** A disconnected worker stops **at lease expiry**. Grace exists strictly on the surviving authority side to avoid double assignment across transient clock or network jitter.
- **Two-host partition & missing prerequisites:** In a two-node split where exclusivity cannot be proved, or whenever any prerequisite is missing (exclusive authority, `recoverable` data, eligible executor, verified route, or elapsed grace), takeover blocks fail closed and Class B external mutations stay disabled. No timeout triggers self-election. *([ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s `etcd v3` voter cohort is historical and superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md).)*
- **Planned offline candidate work (not implemented):** Separate explicitly pre-authorized, scoped, isolated, time- and budget-limited local candidate execution may continue during disconnect solely on a dedicated local candidate branch without claiming task ownership, shared writes, or delivery. On rejoin, revocations apply first ([03](03-pairing-access.md)), then **both** active and offline candidates remain available for explicit reauthorization and independent verification ([09](09-verification-delivery.md)).
- **Sole-Anchor outage boundary (`2026-12-18` observed lab control):** Distinct from zero-router `503` errors ([04](04-connections.md)), closing the sole Anchor and its node after an Epoch 2 goal finished caused a pinned operator read to return HTTP `502` even while attached to a surviving router. That check observed a sequential post-completion outage, not a failed mid-run whole-host takeover.

## Module Handoff

Hands fenced Epoch `N + 1` completions and rejoined candidate branches (`MS08`) to [09 — Independent Verification & Delivery](09-verification-delivery.md).

### Local implementation boundary · 2026-12-20

Enforce the earlier of signed expiry and a local monotonic deadline. A failed native stop leaves the attempt fenced with its slot occupied. Retry stopping while healthy siblings renew independently. A failed stop cannot be reported as confirmed. The local stop queue is not a durable process supervisor. The fixed witness harness cannot establish live physical failover safety, and `etcd v3` ([ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)) is historical and superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md).

The [local integration](../../architecture/owner-workflow.md#local-class-a-implementation) implements one pre-authorized Class A assignment. Every new or extended lease must install its server-side guard atomically with the committed lease record. Check the previous revision and absence of that guard in the decision transaction. A changed revision fences the claimant. A confirmed live guard permits waiting. Uncertain write results never authorize a launch. The successor polls with a deadline and cancellation signal. A completed original candidate cannot be taken over. A private successor commit still requires independent verification and separate delivery authority.

The [historical three-process `etcd` harness](../../runbooks/raft-local.md) *(ADR-0014 superseded by ADR-0016)* uses `etcd`, mTLS, a signed Anchor and real Git on one machine. It does not count as MS08-01 physical acceptance, and no `etcd` cluster is deployed or required on plugin installations.

## Acceptance Cases

- **`MS08-01` (`positive` — Simultaneous whole-host loss takeover with no `etcd` mandate):** Physical host running creator, control, original router, Anchor, and milestone store disappears mid-run while surviving peers satisfy all four prerequisites (restore-eligible `recoverable` closure and executor, verified route, elapsed lease grace, and exclusive decision authority — *[ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s `etcd v3` cohort is historical and superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md)*) -> Epoch increments without manual reconfiguration and resumes Class A from the last confirmed milestone without original host or disk. *(Target; not yet implemented or live-verified.)*
- **`MS08-02` (`negative` — Disconnected worker stops strictly at lease expiry):** Partitioned worker misses heartbeat renewal -> worker process stops Class A work at `leaseExpiresAt` (without running into reassignment grace) and keeps Class B disabled.
- **`MS08-03` (`negative` — Timeout self-election and single-vote takeover blocked):** Two-node partition, single surviving voter (1 of 3), or isolated host whose lease expires attempts unilateral takeover -> takeover fails closed, blocking dual-side promotion and reassignment.
- **`MS08-04` (`positive` — Stale returning worker fenced by monotonic epoch):** Original worker from Epoch `1` reconnects after Epoch `2` takeover and sends heartbeats or pushes -> receives `409` epoch fence, aborts stale execution, and overwrites zero newer records or refs.
- **`MS08-05` (`positive` — Pre-authorized offline candidate branch preserved for rejoin review, planned target):** Disconnected node holding explicit pre-authorized, scoped, time/budget-capped offline authorization writes only to an isolated local candidate branch without claiming ownership or Class B delivery -> upon rejoin, revocation checks run first (`03`), then both candidates remain visible for explicit reauthorization and independent verification (`09`).
- **`MS08-06` (`negative` — Unlisted offline work blocks without pre-authorization):** Disconnected worker lacking explicit pre-authorization attempts offline continuation or shared branch mutation -> stops at lease expiry and quarantines any unauthorized local diff.
- **`MS08-07` (`negative` — Independent verification blocked from using vanished original disk):** Surviving peer verifier restores and verifies Epoch `N + 1` work solely from `recoverable` cross-domain bundle closure (`07`) with original creator disk offline.
- **`MS08-08` (`negative` — Post-completion sole-Anchor stop returns HTTP `502` on pinned read):** Replicating the `2026-12-18` loopback control: after Epoch 2 goal completion, stopping the sole Anchor and its node causes a pinned operator read to return HTTP `502` even while attached to a surviving router, confirming sole-Anchor dependency where movable authority is absent.
