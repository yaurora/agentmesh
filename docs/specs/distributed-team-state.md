# Replicate team state across authorized mesh peers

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
11. As a project owner, I want synchronization limited to approved members and exportable records, so that discovery alone cannot disclose my team's information.
12. As a project owner, I want revoked peers denied future synchronization and their unreviewed later changes held back, so that an old replica is not a permanent access grant.
13. As an operator, I want an interrupted exchange to resume without losing accepted changes, so that intermittent connectivity does not require manual repair.
14. As a team lead, I want an authorization failure identified separately from a network outage, so that I can correct the right problem without broadening access.
15. As a reviewer, I want each change attributed to the peer that wrote it, so that a forwarding member cannot misattribute or alter another member's work.

## Implementation Decisions

### Record classes

| Class | First-increment records | Writers | Merge behavior |
| --- | --- | --- | --- |
| Team state ([ADR-0007](../adr/0007-distributed-team-state.md)) | Evidence records and task assignment proposals | Any current roster member within the record's scope | Evidence is an append-only set keyed by change ID. Proposals for one task keep every concurrent value until a resolution supersedes them. |
| Protected decisions ([ADR-0005](../adr/0005-exclusive-coordinator-succession.md), [#41](cross-session-coordination.md)) | Execution grants, reservations, plan approval, ownership transfers and run decisions | The run's assigning host or configured authority only | Serialized by that authority. Not replicated as team state. |

A proposal becomes work only when the protected authority issues an execution grant that references it. While that authority is unavailable, conflicts can be seen and annotated but cannot become execution. The first increment does not let team state keep work moving without its coordinator; it keeps evidence and intent from being lost.

A resolution is a team-state record that names the proposals it supersedes. Only roster members holding the lead or owner role for the scope may write one. Concurrent resolutions remain visible as a conflict. A resolution grants nothing; the authority must still issue a grant.

### Membership, authorship and transport

- Follow ADR-0007. Put replica persistence, synchronization and merge behavior in the host-independent mesh core. Host adapters expose state and conflicts without becoming the source of truth.
- The team owner signs roster revisions that list member peer IDs, roles and record scopes. Roster changes are protected decisions under the owner's key, not multi-writer team state. Membership cannot change while the owner is unavailable; existing members keep writing.
- Each change carries a stable ID, its author's peer ID, causal dependencies and a signature by the author's mesh peer key. Every replica verifies the signature and roster membership on receipt, independent of which peer delivered it. Reject changes that fail verification without applying or forwarding them.
- Two peers synchronize directly only with an accepted [ADR-0006](../adr/0006-consent-based-machine-connections.md) relationship sharing the team's project, plus current roster membership on both sides. A team roster does not create a machine connection. Without the connection, the peers must catch up through a third member that holds both.
- Carry synchronization over an authenticated Google AgentMesh peer service. Expose it as a tool on the existing `paseo` MCP service, admitted per caller by [`admitsCaller`](../../packages/mesh-core/src/mcp/access.ts) and then checked against the roster and record scope. Do not publish updates in the directory, assume offline message delivery, modify control-plane gossip or require inference wrapping.
- Check membership, role, record scope and export policy independently of discovery. Deny transfers when authorization cannot be established. Report authorization failures distinctly from unreachability. Never propagate credentials or unapproved workspace content.

### Revocation

- A replica stops synchronizing with a peer as soon as it holds a roster revision removing that peer or its relationship is revoked locally.
- A revoked author's changes already in the causal history of the revoking roster revision stay accepted. Changes from that author that are concurrent with or later than the revocation are quarantined. They are shown separately and are not merged until the owner accepts or rejects them.
- Revocation stops future exchange. It cannot recall records a revoked replica already holds.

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

## Testing Decisions

Use the existing in-process mesh and host seam, following peer discovery, task recovery and protected-run tests. Exercise the public state and peer interfaces, not a library's internal clocks, database tables or message order.

- Start with three roster members with pairwise accepted connections. Keep the origin offline. Isolate the other two, write distinct evidence and incompatible proposals for one task, then restart one survivor before synchronization. Confirm local durability with zero acknowledgements.
- Reconnect only the survivors. Interrupt and resume the exchange, duplicate updates and reverse delivery order. Both views must contain both evidence records exactly once and the same unresolved proposals with their authors. Assert zero dispatches, ownership changes or external effects. Rejoin the origin and verify convergence.
- Skew one survivor's clock by hours in each direction and repeat. The merged view must not change.
- Have one member forward another member's change with a substituted author, and separately with altered content. Receivers reject both and keep the original.
- Give one peer only part of the scopes. It converges on those scopes and receives nothing from the others.
- Deny a discovered nonmember, a roster member without an accepted connection and a disallowed record scope. Verify no protected content leaves the sender, no unauthorized change is applied, and the failure is reported as authorization rather than reachability. Reject malformed changes without corrupting accepted state.
- Revoke a member on one survivor while the member writes on the other. After synchronization, changes in the revocation's causal history remain, concurrent changes are quarantined on both survivors, and the revoked peer can no longer synchronize.
- Keep harness results distinct from deployment evidence. The live three-host gate (#40) remains open until separately exercised.

## Out of Scope

Replacing the network or trust infrastructure; implementing a new consensus service; changing roster ownership while the owner is unavailable; redesigning coordinator succession, inference routing or task execution; recalling data from revoked replicas; history compaction and expiry; synchronizing arbitrary files, secrets or full conversations; and enabling deployment or publication.

## Further Notes

Tracked in [#42](https://github.com/yaurora/agentmesh/issues/42). This is a target specification, not a claim of live replication. See [ADR-0007](../adr/0007-distributed-team-state.md), [protected run authority](../adr/0005-exclusive-coordinator-succession.md), [machine connections](../adr/0006-consent-based-machine-connections.md), [upstream capability assessment](../architecture/agentmesh-capabilities.md#distributed-team-state-what-can-we-reuse) and [the redesign](mesh-team-redesign.md).
