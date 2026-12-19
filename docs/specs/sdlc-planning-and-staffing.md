# Plan changes and assign a distributed engineering team

**Scope under [ADR-0013](../adr/0013-mesh-product-boundary.md).** Mesh places authorized tasks and coordinates resources. The caller defines the requirements, impact and scope. The broader workflow below is retained for reference.

## Problem Statement

I can ask several agents to add sign-in, but I still have to find every affected repository, decide who owns the shared contract and stop two agents changing the same code. A machine with the right label might lack the project, the runtime or permission to handle the data. I need to see the proposed division of work and its limits before anything starts.

## Solution

Review **Plan** in the selected run. Start from an objective or authorized issue in Paseo chat, or from [selected missing deliverables](repository-delivery.md) in Explorer. Bind each proposed draft to the authorized repository, revision and intended path. Monitoring alone never requests a plan. Review the requirements, affected projects, acceptance criteria, owners, dependency graph and unanswered questions together. Select an eligible team, see why other choices were excluded and approve an exact plan. The lead can then release independent tasks in parallel within that approval. Conflicts, changed assignments and uncertain outcomes pause the affected work.

For sign-in, Codex leads, a contract task establishes the interface, and backend and frontend members implement separate changes. Pi can prepare tests against the contract while implementation proceeds. Integrated QA waits for both changes. These roles confer no privileges.

## User Stories

1. As a lead, I want to link the objective to its source revision, so that a changed issue cannot silently expand the work.
2. As a product owner, I want to split a requirement into observable criteria, so that I can tell what will prove delivery.
3. As an architect, I want to inspect affected repositories, consumers and migrations, so that I can plan coordinated changes.
4. As a maintainer, I want gaps in impact analysis marked unknown, so that incomplete access cannot imply safety.
5. As a lead, I want a proposed task breakdown with outputs and prerequisites, so that I can edit or reject it before dispatch.
6. As a developer, I want to see which tasks share files or contracts, so that I can serialize competing edits.
7. As an operator, I want to constrain projects, providers, tools, hardware and data location, so that work stays on eligible machines.
8. As a lead, I want comparable cost, availability and suitability information, so that I can explain each assignment.
9. As a member, I want to request help or propose an interface change, so that another specialist can answer without taking ownership.
10. As a reviewer, I want a read-only assignment separate from implementation, so that I can assess a stable result.
11. As a lead, I want independent tasks to start together after approval, so that one slow task does not delay unrelated work.
12. As an operator, I want execution and spend limits, so that the team cannot silently exceed my authorization.
13. As a developer, I want a separate worktree at a known revision, so that another agent cannot overwrite my checkout.
14. As a lead, I want to pause new dispatches and inspect in-flight tasks, so that I can revise the plan safely.
15. As a mobile user, I want to inspect a blocked assignment and its reason, so that I can resolve it without opening every machine.
16. As an operator, I want restart reconciliation to preserve existing assignments, so that reconnecting cannot duplicate work.

## Implementation Decisions

### From objective to a reviewed plan

- Extend the run in #18 and preserve the single current attempt and recovery rules in #19. The run owner serializes changes against the expected revision. Assign the objective a stable change ID so split pull requests, repair tasks and costs remain traceable across revisions. Store a versioned plan with source identity and digest, authorized repository identities and base commits, stable requirement and criterion IDs, proposed logical tasks, prerequisite edges, member assignments, constraints and limits. Keep superseded revisions for traceability.
- The lead proposes a breakdown. Treat issue text and agent suggestions as untrusted data. Each required criterion must map to work and an observable check. Each task declares deliverables, required inputs, read or write intent, affected paths and contract identifiers. Reject missing references, cycles, unassigned required work and an unresolved mandatory decision before approval. Previewing a plan creates no workspace, external ticket or agent.
- Ask each authorized host for revision-bound dependency evidence from project manifests, declared interfaces and available code analysis. Show the source of each consumer, schema or API relationship. Record gaps without leaking inaccessible repository names. Require explicit impact review for unknown scope. Recheck bases before dispatch.
- A plan edit produces a visible difference. Bind approval to the operator, plan digest, selected hosts, projects, providers, writable scope, allowed actions, budget and expiry. A material change pauses further dispatch until reviewed. Existing attempts retain only their original scope. Never expand an active agent's grant.

### Placement and execution

- The host-agnostic core owns planning, admission, durable reservations and dependency evaluation. Optional host capabilities report project access, workload capacity, toolchains, architecture, supported providers and enforceable isolation. Paseo renders the plan, team and blocking reasons through the existing authorized subscription and operator actions.
- Filter by current peer evidence, caller and destination policy, repository and base, residency, toolchain, runtime, model restrictions, isolation and available capacity. Labels alone cannot establish availability. Reject missing mandatory evidence. Rank eligible candidates using the operator's ordered preferences for suitability, availability and estimated cost. Show unknowns and use a stable peer and provider order for ties. A recommendation conveys no authority.
- Reserve a slot and the approved resource allowance before dispatch. The receiving host atomically admits or refuses competing reservations and rechecks constraints before creating a worktree. When a hard money limit applies, require a host-enforced ceiling and reserve the maximum charge against the run. An estimate cannot enforce a cap. Hold unresolved reservations until reconciled. Display a reason when no candidate qualifies. Never substitute a local or cheaper provider.
- Compare proposed writes by repository, overlapping path or directory and shared contract. Serialize conflicts with explicit ordering or assign one owner. Unknown write scope conflicts across that repository. A separate worktree isolates edits but cannot enforce a path restriction. If a hard write boundary is required, demand host enforcement. Compare actual changes against declared scope before integration and block any drift.
- After explicit approval, release only selected ready tasks. A prerequisite needs a confirmed successful current attempt and its declared output at the agreed revision. Required verification gates must also pass. Create one durable dispatch claim per logical task and first attempt before sending. A lost acknowledgement enters reconciliation using that claim. No second worker may start. Pausing stops new claims. Cancellation of running work follows existing owner checks.
- Members exchange bounded questions, contract proposals and artifact references along authorized relationships. A proposal changing shared scope returns to plan review. A child needs its own narrowed grant. Intersect the parent’s permitted scope with the child request and local policy. Never forward a sealed parent credential. Refuse the child when the intersection cannot be enforced. Keep the immediate assigner responsible for nested dispatch and recovery. When a worker disappears, use #19. Scheduled first dispatch never authorizes a replacement attempt.

## Testing Decisions

Test through the two approved boundaries using real stores and coordinators. Observe the plan, accepted assignments, worktrees, effects and denial reasons. Avoid assertions about scheduler internals.

- **Seam 1.** Extend discovery, inspection, task and restart scenarios with three hosts, two repositories and a shared interface. Vary freshness, capacity, labels, hard budget support and permissions. Race reservations, lose a receipt and reconnect. Inspect actual dispatch counts and isolated worktrees.
- **Seam 2.** Extend live subscription, task panel and permission scenarios. Edit the proposed plan on one client while another approves it. Check stale rejection, visible reasons, compact and wide navigation, host switching and removal of revoked data.
- **Release evidence.** Run the sign-in example on two enrolled machines with separate worktrees and a deliberately unavailable provider. Verify identities on the receiving hosts and compare the admitted tasks to the approved plan.

## Out of Scope

A global scheduler for unrelated runs, automatic recovery of a stopped writer, unrestricted repository scanning, arbitrary remote shell access, provider-specific hardcoded roles and automatic publication of tickets.

## Further Notes

The [cross-session coordination specification](cross-session-coordination.md) extends conflict checks to shared resources across participating runs and standalone sessions. Each run keeps its own plan and approvals. Unrelated runs remain independently scheduled.

This post-release extension follows #19. It adds approved first dispatch to the graph in #18. Existing manual delegation stays available. Until the quality workflow is supported, plans requiring automated evidence gates stay blocked.

### Acceptance criteria

- [ ] An operator can trace each source requirement to criteria, tasks, outputs and proposed members before any execution.
- [ ] A contract dependency blocks consumers until accepted. Independent tasks run concurrently and overlapping writes are ordered or refused.
- [ ] Stale approval, revoked access, missing enforcement and exhausted capacity produce no unauthorized dispatch.
- [ ] Two competing requests cannot overbook the same slot or budget. A lost acknowledgement and restart create no duplicate worktree or agent.
- [ ] A changed provider or scope requires review. A paused run retains its history and any active owner.
- [ ] Authorized users see the same current plan on desktop and mobile. Hidden projects and task data stay private.
