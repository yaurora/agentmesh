# 06 — Project, Team, Plan & Local Execution (`MS06`)

[Modular Map](README.md) · [PRD §4 FR-4.2](../../product/prd.md#fr-4-async-delegation-durable-task-correlation--caller-wakeups) · [PRD §4 FR-9.6](../../product/prd.md#fr-9--teams-and-continuity-across-machines-post-release) · [PRD §4 FR-10.3/10.5](../../product/prd.md#fr-10--persistent-agent-teams-across-one-owners-machines-target-plane-3-strategy) · [ADR-0008](../../adr/0008-persistent-agent-teams.md)

> **Scope clarification (2026-12-20):** Standalone single-task delegation requires **no** team or `.agentmesh/team.json` ([ADR-0013](../../adr/0013-mesh-product-boundary.md)); persistent team bindings are optional. Distinguish the **native operation `idempotencyKey`** (durable cross-retry deduplication preventing duplicate worktrees/executions and rejecting changed payloads) from the **per-call correlation `requestId`** (single-request correlation token only, never a substitute for durable operation idempotency).

## Responsibilities

- Maintain durable Plane 3 persistent team bindings and explicit project/repository remote scope over [Plane 2 delivery](../../adr/0012-delivery-anchor-and-autonomous-failover.md).
- Structure every workload through an unambiguous execution hierarchy: Project -> Goal -> Run -> Task -> Attempt -> Local Session.
- Pin the approved plan revision, base repository commit, write-scope rules, and machine-native provider configuration for every attempt ([05](05-capabilities-placement.md)).
- Isolate worker execution in disposable linked Git worktrees with hooks restricted and zero direct mutation of primary checkouts.
- Enforce strict dispatch idempotency across `(sender, requestId)` keys while blocking payload mutation on duplicate keys and forbidding automatic retries when launch state is uncertain.

## Actors, Inputs & Resulting Information

- **Actors:** Operator, Plane 3 Team Coordinator, Target Worker Runtime.
- **Inputs:** Durable team configuration, verified Git remote + base commit, pinned approved plan, Check 3 & Check 4 consent ([03](03-pairing-access.md)), unique `(sender, requestId)` dispatch key.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `DurableTeamProjectScope`: team identifier, persisted across restarts, approved project IDs, canonical Git remote binding, write-scope globs.
  - `AttemptSessionRecord`: goal/run/task/attempt/epoch lineage, pinned plan digest, pinned base commit, isolated worktree reference, local process handle.
  - `DispatchDedupEntry`: durable `(sender, requestId)` key, normalized request payload digest, resulting attempt reference or terminal disposition.

## Happy Path

1. Operator starts a goal tied to a verified project, durable team preset, canonical Git remote, and explicit project + execution consent ([03](03-pairing-access.md)).
2. Delivery authority decomposes or passes the pinned approved plan into scoped tasks and assigns an attempt to a verified worker ([05](05-capabilities-placement.md)).
3. The receiving host verifies idempotency `(sender, requestId)` against `DispatchDedupEntry`, checks Check 3 & 4 grants, creates an isolated linked Git worktree at the pinned base commit, and starts bounded Class A execution using local native providers.
4. Primary repository checkouts on all participating machines remain untouched while milestone commits and artifacts move to [07](07-checkpoints-replication.md).

## Denial, Outage & Recovery

- **Duplicate dispatch vs. payload conflict:** On native Paseo dispatch, `idempotencyKey` durably identifies the operation across retries (whereas `requestId` only correlates one call). Replaying an identical operation key (`idempotencyKey` or legacy `(sender, requestId)`) with the exact same normalized payload digest returns the existing recorded attempt idempotently with zero double launch. Reusing the same operation key with a **changed payload digest** fails closed immediately and records an integrity conflict.
- **Uncertain launch blocks blind retry:** When a dispatch request times out or disconnects before launch confirmation arrives, authority forbids automatic blind retry of that attempt. Operator or watchdog reconciles actual worker state or lets the lease expire (`08`) before allocating a higher fencing epoch.
- **Worktree and write-scope boundaries:** Any file edit outside task `writeScope` or touching primary checkouts or secret files fails pre-export validation (`07`) and aborts promotion.

## Module Handoff

Hands isolated task milestone commits and execution telemetry (`MS06`) to [07 — Checkpoints, Git Bundles & Cross-Domain Replication](07-checkpoints-replication.md).

### Local implementation boundary · 2026-12-20

Persist a stable submission identity before sending work. Bind it to caller, destination, project, scope, workspace and instructions. Return the recorded handle on identical confirmed replay. Reject a changed request with conflict. Recovery uses status reads for a lost MCP reply. An A2A card read failure has no launch effect. A lost first submission response holds the operation. A definitive A2A authorization denial remains denied on the same key. After approval, start a new operation. Persist each result before waking the lead and show a missing acknowledgement without repeating the notification. Commit local team edits as a single revision-checked batch.

## Acceptance Cases

- **`MS06-01` (`positive` — Durable team and repo binding survives restart):** Configured team definition, approved repository remote, and project instructions survive application/host restarts and reject unbound repository remotes.
- **`MS06-02` (`positive` — Hierarchy lineage and pinned plan traceability):** Submitted goal creates linked Run, Task, Attempt, and Local Session records pinned to exact plan revision and base commit SHA across execution and repair.
- **`MS06-03` (`positive` — Isolated worktree preserves primary checkout):** Worker creates files, runs build checks, and commits milestones inside an attempt-scoped linked worktree while the host's primary checkout remains at base commit with clean working tree.
- **`MS06-04` (`positive` — Identical dispatch replay is idempotent):** Repeated dispatch carrying the same `(sender, requestId)` and identical payload digest returns the existing attempt record without spawning a duplicate worker session.
- **`MS06-05` (`negative` — Out-of-scope or unbound repo write rejected):** Dispatch targeting an unmapped repository OR worker touching paths outside declared `writeScope` blocks execution/export fail closed.
- **`MS06-06` (`negative` — Uncertain launch forbids automatic retry):** Dispatch drops after network interruption before launch acknowledgment -> supervisor withholds automatic retry until explicit launch reconciliation or lease-expiry fencing completes.
- **`MS06-07` (`negative` — Same dispatch key with changed payload denied):** Sender reuses an already recorded `(sender, requestId)` key while altering plan, objective, repo, or write-scope payload -> rejected fail closed (`409`/conflict) without launching or mutating the existing attempt.
