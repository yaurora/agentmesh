# Cross-session coordination

**Post-release target** · [GitHub issue #41](https://github.com/yaurora/agentmesh/issues/41)

## Problem Statement

I can ask two agents in different sessions to change authentication without either knowing about the other. Each plan looks safe in isolation. They can duplicate a feature, change the same file, disagree about an API or compete for the same test database. A clean Git merge can still break the product. When one machine disconnects, I cannot safely assume its agent stopped writing.

I want independent work to keep moving. When work overlaps, I need to see the reason, who can resolve it, what has already changed and which checks must run again. I should not have to monitor every conversation or give agents broader repository access.

## Solution

Show a project-wide view of participating sessions in Teams. Before work starts, compare each assignment with active work across runs and machines. Reserve the approved resources before dispatch. Let independent work proceed. For a collision, offer an explanation and a choice to divide ownership, wait for a prerequisite or consolidate the work under one owner. Review any change to the approved plan before acting on it.

For example, Codex is refactoring authentication on one Mac while Antigravity proposes SSO on another. Both intend to edit the authentication service. Codex can retain the service and publish an agreed provider contract. Antigravity can work independently on the provider within a revised scope. Claude continues unrelated dashboard work. Pi waits for the combined revision before certifying the change. If Codex disappears, its ownership stays unresolved until the old writer is proven unable to continue.

## User Stories

1. As a developer, I want to find related work before starting a session, so that I can join an existing effort instead of duplicating it.
2. As a lead, I want separate team runs to see competing work, so that independent approvals cannot authorize conflicting writes.
3. As a project owner, I want authorized clones of the same repository recognized across hosts, so that different local project names cannot hide an overlap.
4. As a contributor, I want unrelated repositories and modules to run in parallel, so that a single busy agent does not stall the team.
5. As a reviewer, I want to inspect a pinned revision while implementation continues, so that review does not consume a writer’s reservation.
6. As a planner, I want file, directory and unknown write scopes checked together, so that a broad task cannot silently overlap a narrower one.
7. As an API owner, I want producers and consumers to agree on a contract revision, so that changes in different repositories remain compatible.
8. As a database maintainer, I want conflicting migrations ordered, so that two sessions cannot independently consume the same migration sequence.
9. As a QA engineer, I want exclusive access to a mutable test environment when required, so that another run cannot invalidate my results.
10. As a release manager, I want deployments to a shared target ordered, so that concurrent releases cannot overwrite one another.
11. As an operator, I want a conflict to show its cause, affected assignments and safe actions, so that I can resolve it without reading logs.
12. As a lead, I want to divide a task along a clear ownership boundary, so that both agents can make progress safely.
13. As a lead, I want to queue one assignment behind another, so that the second worker starts against the accepted output.
14. As a lead, I want to consolidate duplicate work under one owner, so that I preserve existing edits and avoid a second implementation.
15. As an agent, I want to propose an interface and exchange scoped decisions with another session, so that I can coordinate without exposing private context.
16. As an approver, I want to see the changed owner, scope, permissions and cost bounds, so that a proposal cannot silently expand a grant.
17. As a host owner, I want my machine to reject stale or conflicting admissions, so that remote approvals cannot override local policy.
18. As a developer, I want actual changes compared with declared scope during work, so that I can correct drift before integration.
19. As a developer using an external editor, I want observable changes preserved and flagged, so that automation cannot overwrite my work.
20. As a coordinator, I want retries to return the original decision, so that a lost acknowledgement cannot start another agent.
21. As an operator, I want claims to survive a restart or network partition, so that a disconnected writer cannot be duplicated.
22. As a replacement worker, I want an approved handoff tied to my own attempt, so that I can resume without inheriting old permissions.
23. As a contributor, I want a returning worker’s late edits retained for review, so that useful work survives without replacing the accepted result.
24. As an integrator, I want changes combined in dependency order away from working checkouts, so that conflict resolution cannot damage ongoing work.
25. As a QA engineer, I want required checks tied to the combined candidate, so that a clean merge cannot hide an incompatible change.
26. As a reviewer, I want changed bases and contracts to invalidate affected evidence, so that unrelated verified work remains useful.
27. As a mobile operator, I want to trace a conflict to the owning task and back, so that I can review the same decision from my phone.
28. As a security owner, I want restricted reservations to block work without revealing private details, so that coordination preserves access boundaries.
29. As an auditor, I want to reconstruct ownership, approvals and integration decisions, so that I can explain why an attempt ran or waited.

## Implementation Decisions

### Participation and authority

- Extend planning and admission in the host-agnostic core with a durable shared work registry. A participating standalone session needs a stable session and assignment identity even without a team run. Apply the same admission rules to participating manual, scheduled and recovered assignments. A preview is advisory and creates no worktree, worker or lasting reservation.
- Use an owner-approved repository identity shared by authorized clones. Validate the local project mapping and immutable base on each host. A path, display name, branch or matching commit alone cannot establish repository identity. Refuse managed writes when the mapping is ambiguous.
- For each protected scope, participating coordinators and receiving hosts must agree on one authoritative reservation decision. Serialize competing claims durably at that authority. Independent local caches cannot grant ownership. If the authority is unavailable or disputed, hold new conflicting admissions and transfers. Preserve existing claims. Continue unaffected work within its existing authorization. Do not elect a successor on timeout.
- The core owns conflict evaluation, admission, reconciliation and audit. Host adapters verify access, enforce supported boundaries, report changes and supply stop or isolation evidence. Use the existing authenticated mesh and host contracts. Keep discovery, native pairing, worker capacity, resource ownership and permission to execute separate. No new standing access follows from participation.

### Conflict decisions

| Evidence | Required behavior |
| --- | --- |
| Independent scopes or read-only inspection of immutable inputs | Permit parallel work subject to existing capacity, policy and budget. |
| Same repository and overlapping writes | Compare normalized file and directory boundaries, including ancestor paths. Require ordering or a single owner. Different branches or worktrees alone do not remove overlap. |
| Unknown write scope in a known repository | Treat it as a write to the entire repository. Explicit read-only work must be distinguishable from missing declarations. |
| Shared contract, migration sequence, mutable environment or deployment target | Use a stable, owner-approved resource identity across repositories. Serialize incompatible mutations. Gate dependent consumers on the accepted revision or receipt. |
| Similar goal, issue or inferred dependency | Show the evidence and suggest coordination before spending resources. Similarity alone cannot merge tasks, disclose private work or grant or revoke ownership. |
| External edit, remote ref change or unsupported session | Mark the limits of observation. Revalidate affected work and block unsafe integration. Never claim that an unmanaged writer has stopped. |

- Validate resource identifiers and repository-relative paths at admission and integration. Reject escaping or ambiguous paths. Respect host path semantics and include both sides of renames. Use isolated worktrees for managed writes. Require host enforcement where a hard write boundary is mandatory.
- Bind each claim to the authenticated owner and destination, project and resource identities, access mode, base revision, approved scope and revision, session or run, task, attempt and a unique request identity. Persist the current ownership version, decision, evidence and timestamps. Never treat a claim as a credential.
- Acquire all required reservations before dispatch. A partial acquisition cannot authorize any execution. Release confirmed unused holds on refusal and reconcile uncertain holds before retrying. Handle competing requests without indefinite circular waits. Recheck ownership, host grants, capacity and budget at the receiving host before side effects. An exact retry returns the recorded outcome. Reject changed requests under a reused identity and stale ownership versions.

### Coordination, interruption and delivery

- In Overview surface pending decisions. In Teams show authorized sessions and their schedule, the conflicting resource, current and requesting owners, blockers and safe actions. Retain selection across graph perspectives and compact views. Machines shows workload and unresolved ownership. Settings explains participation and protected resources. Keep the four approved destinations.
- A resolution is a proposal. Divide scopes with an agreed contract, queue behind an accepted prerequisite, or consolidate under one owner. Preserve edits and attempt history. Validate the revised dependency graph across runs and reject cycles. Show the difference and require fresh approval for changed scope, placement, inputs or authority. A queued task must recheck its base, grants and reservations before starting. Agent conversation alone never transfers ownership.
- Monitor authorized Git changes where supported. On scope drift, hold affected dispatch and integration, request safe pause where supported and preserve the work. Show what is still running. Check actual changes again before integration regardless of monitoring support. Never silently stash, reset, overwrite or terminate unrelated work.
- Persist unresolved ownership across disconnects, cancellation requests and restarts. A missing heartbeat, expired approval, checkpoint or closed UI is insufficient proof of retirement. Reconcile outstanding effects and verify the old attempt stopped or is independently isolated before releasing or transferring its scope. Require explicit operator confirmation, fresh destination admission and a new ownership version for replacement. Reject stale commands and keep late results historical. If proof is missing, display **Waiting for stop confirmation** or **Waiting for coordinator** as appropriate.
- Keep pending changes visible after the writer stops. A subsequent assignment must account for accepted or outstanding outputs. Integrate authorized outputs against the current target in dependency order without changing source checkouts. Reject undeclared writes, incompatible bases and unresolved merges. Invalidate affected reviews and checks on revision drift. Require contract, migration and regression evidence as applicable on the exact combined revision. Recheck the target before promotion. Deployment requires separate approval. Reconcile an unknown deployment outcome before replay.
- Reauthorize each inspection and action. If details are restricted, return a generic blocked reason and permitted next step. Do not expose another session’s identity, paths, messages, prompts, tokens or repository metadata without permission. Record attributable decisions and receipts within existing retention and redaction rules. A stale client cannot approve, release or transfer.

## Testing Decisions

Use the two approved seams. Assert visible decisions, worker starts, worktrees, Git trees, receipts and evidence. Avoid assertions about private locks, storage layout or scheduler internals.

- **Seam 1 — real core, in-process mesh nodes and in-memory hosts.** Use independent coordinators, durable stores, temporary Git repositories and multiple clones. Extend the scheduled overlap, concurrent release, admission, interruption and Git integration tests. Race requests at admission, drop acknowledgements, restart participants and compare actual effects. Test scopes that should run concurrently alongside blocked ones.
- **Seam 2 — Paseo SDK host and rendered client.** Drive independent sessions through the real plugin tools, RPCs and subscriptions. Extend existing plan review, permission, recovery and compact/wide rendering tests. Verify restricted views, actionable explanations, selection, stale decisions and approval after a proposed resolution.
- **Live acceptance.** Use separately authorized hosts, disposable projects and a test-only shared resource. Race independent leads on separate machines, interrupt the winner and inspect both clients after reconnecting. Record sanitized decisions, attempt counts and candidate evidence. Report unsupported isolation as blocked. Leave deployment and the discovery-only installation unchanged.

### Acceptance criteria

- [ ] **AC1.** Two independent runs on different hosts and a participating standalone session contend for the same scope through distinct clone mappings. Exactly one writer starts. Losing requests create no worker, worktree or external effect. Disjoint work and pinned read-only reviews can proceed.
- [ ] **AC2.** Directory overlap, unknown scope, renames and shared contracts are detected. Similar names with distinct path boundaries remain independent. A duplicate-goal suggestion has no automatic side effects.
- [ ] **AC3.** Competing migration, test-environment and release requests respect shared ownership across repositories. A failed multi-resource admission starts nothing and leaves no confirmed unused hold.
- [ ] **AC4.** Split, queue and consolidate each preserve existing edits and history. Cycles, stale approvals and unapproved changes are refused. The queued worker uses the accepted predecessor output.
- [ ] **AC5.** A lost response, restart, replay or partition cannot double-dispatch, double-charge a reservation or transfer an unresolved claim. Once proof and approval exist, one replacement starts. A returning old owner cannot advance the task.
- [ ] **AC6.** An external edit, scope expansion or target change is surfaced without modifying the original checkout. A clean textual merge with a failing contract check cannot pass. A changed candidate reopens affected checks.
- [ ] **AC7.** Both compact and wide clients show the same permitted conflict and next action. Revocation removes protected details and blocks stale actions. Audit evidence identifies the accepted decision without exposing unauthorized data.
- [ ] **AC8.** Live evidence distinguishes actual host enforcement, advisory observation and unsupported capabilities. No test needs a production release, broader pairing access or a silent local fallback.

## Out of Scope

A global scheduler for unrelated runs. Universal locking of arbitrary editors, external CLIs or Git hosts. Guaranteed detection of every semantic conflict. Automatic destructive merge resolution, silent reassignment, replication of private conversations, a new mesh transport, automatic coordinator election or permission to publish or deploy.

## Further Notes

This extends the live graph (#18), interrupted recovery (#19), planning and admission (#20), quality gates (#21), integration and delivery (#22) and team continuity (#24). Existing scheduled plans compare declared changes within one run. Per-daemon capacity reservations and Git integration checks do not establish cross-session ownership.

Start with two independent sessions racing for the same protected resource and an unrelated assignment proceeding. Keep the initial authority explicit. Any later succession must satisfy the independent isolation and exclusive ownership requirements in #28, #29 and #35. Until then, unavailable authority blocks new decisions for its scope.

## Implementation status

The [participating deployment contract](../architecture/design.md#43-distributed-software-delivery) is opt-in. The local core and Paseo harnesses exercise competing standalone and team requests, clone mappings, shared resources, stale decisions, Git drift, stop evidence, checkpoint replacement, candidate revalidation and revocation in compact and wide views. The authority operator can review mapped claims. Other leads receive a generic conflict without another session's paths or identity.

A proposal records an operator decision and retains the original attempt. A lead must submit revised work for review. A queue links the new attempt to the proposal and released outputs using versioned work receipts. The authority rejects pending prerequisites and reused proposals. Decisions identify the authenticated authority peer. Paseo supplies no individual reviewer identity in this workflow. There is no automatic cross-run scheduling or general dependency editor. Matching task titles provide an advisory warning during plan review on the authority. Other hosts receive a generic conflict at admission. A host must independently enforce any required filesystem sandbox. Read-only inspection does not reserve work. An agent described as a reviewer is still a writer. Git monitoring cannot stop arbitrary editors or certify external systems. Integration and release evidence depend on the host's authorized inputs and checks.

Live two-host acceptance remains outstanding. Keep the existing discovery-only machines unchanged. Use separately authorized disposable projects for AC8 and record the difference between observed changes and enforced isolation.
