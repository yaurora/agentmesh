# Replicate team state across authorized mesh peers

**Scope amendment · 2026-12-22.** [ADR-0017](../adr/0017-mesh-only-plugin.md) retires team organization, replication and the Teams UI for the Paseo plugin. Keep the earlier design as historical context. Applicable task safeguards remain in force.

## Problem Statement

When the machine that created a team goes offline, other members should not have to wait for it to record progress. If two members work separately, neither should lose valid work or mistake a proposed assignment for permission to act. Today's protected-run copies support coordinator recovery, not independent writers.

## Solution

Give each participating node a durable replica of the team records it is permitted to hold. Authorized peers can record changes independently and catch up directly after reconnecting. Replicas holding the same changes for a scope show the same records and unresolved conflicts. No team home node, permanent writer or central write service is required for these records. The first increment covers independent evidence records and competing task assignment proposals. Execution grants, reservations and run decisions stay with their existing authority.

## User Stories

1. As a team member, I want to record evidence while the founder's machine is offline, so that work can continue.
2. As a reviewer, I want to contribute findings from another authorized node, so that review does not depend on the implementing agent.
3. As a disconnected member, I want to distinguish local changes from changes stored by another authorized replica, so that I know what could be lost with my machine.
4. As a member, I want a locally acknowledged update to survive a restart, so that I can reconnect later without re-entering it.
5. As an operator, I want two surviving peers to exchange updates directly, so that neither depends on the original host returning.
6. As a reviewer, I want both independent evidence records retained, so that later changes do not erase earlier results.
7. As a team member, I want repeated deliveries to have no additional effect, so that reconnecting cannot duplicate work.
8. As a returning member, I want to recover missing updates regardless of arrival order, so that my view agrees with other authorized replicas.
9. As an operator, I want competing proposals for the same task shown together with their authors, so that I can distinguish disagreement from a confirmed assignment.
10. As a worker, I want only a valid execution grant to authorize work, so that seeing a proposal does not start another attempt.
11. As an owner, I want synchronization limited to my mesh machines and the scopes they hold, so that discovery alone cannot disclose my team's information.
12. As an owner, I want removed machines denied future synchronization and their unreviewed later changes held back, so that an old replica is not a permanent access grant.
13. As an operator, I want an interrupted exchange to resume without losing accepted changes, so that intermittent connectivity does not require manual repair.
14. As a team lead, I want an authorization failure identified separately from a network outage, so that I can correct the right problem without broadening access.
15. As a reviewer, I want each change attributed to the peer that wrote it, so that a forwarding member cannot misattribute or alter another member's work.

## Implementation Decisions

### Record classes

| Class | First-increment records | Writers | Merge behavior |
| --- | --- | --- | --- |
| Team state ([ADR-0007](../adr/0007-distributed-team-state.md)) | Evidence records and task assignment proposals | Any [mesh machine](../adr/0009-app-introduced-machines.md) holding the record's scope | Evidence is an append-only set keyed by change ID. Proposals for one task keep every concurrent value until a resolution supersedes them. |
| Protected decisions ([ADR-0005](../adr/0005-exclusive-coordinator-succession.md), [#41](cross-session-coordination.md)) | Execution grants, reservations, plan approval, ownership transfers and run decisions | The run's assigning host or configured authority only | Serialized by that authority. Not replicated as team state. |

A proposal becomes work only when the protected authority issues an execution grant that references it. While that authority is unavailable, conflicts can be seen and annotated but cannot become execution. The first increment does not let team state keep work moving without its coordinator; it keeps evidence and intent from being lost.

A resolution is a team-state record that names the proposals it supersedes. Only the owner, from any app, or the team member holding the lead role ([ADR-0008](../adr/0008-persistent-agent-teams.md)) may write one. Concurrent resolutions remain visible as a conflict. A resolution grants nothing; the authority must still issue a grant.

### Membership, authorship and transport

- Follow ADR-0007. Put replica persistence, synchronization and merge behavior in the host-independent mesh core. Host adapters expose state and conflicts without becoming the source of truth.
- Membership is the set of mesh machines each host records under [ADR-0009](../adr/0009-app-introduced-machines.md). It is not multi-writer team state. A machine may hold only the scopes for projects bound on it.
- Each change carries a stable ID, its author's peer ID, causal dependencies and a signature by the author's mesh peer key. Every replica verifies the signature and that the author is a mesh machine on receipt, independent of which peer delivered it. Reject changes that fail verification without applying or forwarding them.
- Two machines synchronize directly only when each lists the other as a mesh machine. Machines introduced by different apps that do not list each other catch up through a machine that lists both.
- Carry synchronization over an authenticated Google AgentMesh peer service. Expose it as a tool on the existing `paseo` MCP service, admitted per caller by [`admitsCaller`](../../packages/mesh-core/src/mcp/access.ts) and then checked against mesh machine membership and record scope. Do not publish updates in the directory, assume offline message delivery, modify control-plane gossip or require inference wrapping.
- Check membership and record scope independently of discovery. Deny transfers when authorization cannot be established. Report authorization failures distinctly from unreachability. Never propagate credentials or unbound workspace content.

### Removal

- A replica stops synchronizing with a machine as soon as it records that machine's removal.
- A removed machine's changes already in the causal history of the removal record stay accepted. Its changes that are concurrent with or later than the removal are quarantined. They are shown separately and are not merged until the owner accepts or rejects them.
- Removal stops future exchange. It cannot recall records a removed machine already holds.

### Scopes and convergence

- Each record scope is its own replication unit. A change may depend only on changes in the same scope, so a peer never needs a change it is not permitted to hold.
- Convergence is per scope: replicas holding the same verified changes for a scope show the same records, proposals and conflicts. Arrival order and wall clocks cannot select a winner.
- Exchange missing changes after reconnecting, tolerate duplicates and interrupted transfers, and validate each incoming change before applying it.

### Durability and acknowledgement

- Durably store a local change before reporting it saved.
- A change counts as acknowledged when at least one other authorized replica confirms it stored the change durably. Show local-only changes and the number of confirming replicas.
- Retain enough history to distinguish concurrent proposals from revisions. Retention, compaction and residency expiry for replicated history are open questions for a later increment.

### Boundaries

- Preserve ADR-0005 and existing work reservations. Replication must not grant authority, dispatch tasks, issue approvals, transfer ownership or replay external effects. If ownership is uncertain, protected actions stay blocked.
- Prefer an established replication library if it meets these behaviors, scope-per-unit replication, per-change author signatures and runtime boundaries. No library, wire format or conflict-resolution UI is selected by this spec.

## Local publication checks

Race two saves based on the same revision. Only one may succeed. Inject a storage failure during a local edit and remote import. Neither edit may appear in exports, notifications, or a subsequent successful save after reopen. The tests in `team-state.test.ts` and `teams-persistence.test.mjs` exercise these local boundaries. Partition convergence and physical-host recovery remain separate acceptance criteria.

## Testing Decisions

Use the existing in-process mesh and host seam, following peer discovery, task recovery and protected-run tests. Exercise the public state and peer interfaces, not a library's internal clocks, database tables or message order.

- Start with three mesh machines introduced to each other. Keep the origin offline. Isolate the other two, write distinct evidence and incompatible proposals for one task, then restart one survivor before synchronization. Confirm local durability with zero acknowledgements.
- Reconnect only the survivors. Interrupt and resume the exchange, duplicate updates and reverse delivery order. Both views must contain both evidence records exactly once and the same unresolved proposals with their authors. Assert zero dispatches, ownership changes or external effects. Rejoin the origin and verify convergence.
- Skew one survivor's clock by hours in each direction and repeat. The merged view must not change.
- Have one machine forward another machine's change with a substituted author, and separately with altered content. Receivers reject both and keep the original.
- Give one machine only part of the scopes. It converges on those scopes and receives nothing from the others.
- Deny a discovered peer that is not a mesh machine and a request for a scope the machine does not hold. Verify no protected content leaves the sender, no unauthorized change is applied, and the failure is reported as authorization rather than reachability. Reject malformed changes without corrupting accepted state.
- Remove a machine on one survivor while that machine writes on the other. After synchronization, changes in the removal's causal history remain, concurrent changes are quarantined on both survivors, and the removed machine can no longer synchronize.
- Keep harness results distinct from deployment evidence. The live three-host gate (#40) remains open until separately exercised.

## Out of Scope

Replacing the network or trust infrastructure; implementing a new consensus service; redesigning coordinator succession or task execution; recalling data from removed machines; history compaction and expiry; synchronizing arbitrary files, secrets or full conversations; and enabling deployment or publication.

## Further Notes

Tracked in [#42](https://github.com/yaurora/agentmesh/issues/42). This is a target specification, not a claim of live replication. See [ADR-0007](../adr/0007-distributed-team-state.md), [protected run authority](../adr/0005-exclusive-coordinator-succession.md), [mesh machines](../adr/0009-app-introduced-machines.md), [persistent agent teams](agent-teams.md) (team definitions and memory are later record classes), [upstream capability assessment](../architecture/agentmesh-capabilities.md#distributed-team-state-what-can-we-reuse) and [the redesign](mesh-team-redesign.md).
