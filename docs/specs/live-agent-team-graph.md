# Live agent team graph across machines, roles and tasks

**Scope amendment · 2026-12-22.** [ADR-0017](../adr/0017-mesh-only-plugin.md) retires team organization, replication and the Teams UI for the Paseo plugin. Keep the earlier design as historical context. Applicable task safeguards remain in force.

## Problem Statement

When I ask Codex to lead a change across machines, a list of peers tells me where I could send work. A list of tasks tells me which calls finished. I still cannot tell who is on my team, which agent actually took a task, who is waiting for whom, or whether a quiet machine is still working. A second delegation by a team member is especially hard to follow. Opening separate native sessions to reconstruct this picture defeats the purpose of a single control surface.

## Solution

Open **Teams** from Overview or inspect a run from **Mesh tasks** in Explorer. The [org chart](agent-teams.md#teams-and-members) shows durable reporting lines. Live shows current tasks and directed messages within the displayed time window. For concurrent sessions resolve each message to authorized participants and the correct attempt. Hide inaccessible content and edges, show last-confirmed time when stale and never infer a message from delegation alone. The task inspector opens the corresponding Paseo conversation.

For a run proposed from chat or selected deliverables, choose a lead. Edit the roster side by side or in a stack on small screens. Each role has a task, machine, shared project and provider. Delegation and prerequisites are independent. **Add reviewer** starts with a dependency on the preceding task. Clear the dependency to allow parallel work. Remove links to a role before deleting it. Saving creates a plan. Select a ready task to review instructions and delegate it in a new worktree.

**Team** connects the lead to each assignment and its delegated subtasks. **Attention** keeps the path to a blocked assignment visible. **Machines** groups work by current host and **Dependencies** shows prerequisite stages. Switching views preserves selection. Inspect progress, input requests, activity and Git state beside the graph or inline below the selected card on a phone. Follow a dependency from the inspector to the task holding up work. **Run tools** contains evidence, delivery and lessons.

For example, Codex leads a release, Antigravity implements a service and Pi handles QA. Pi is waiting for the service contract. An offline Antigravity host leaves a visible last-known assignment. If the task later moves to a replacement, the graph keeps its history and shows one current owner. These are example assignments, not privileged roles.

## User Stories

1. As a team lead, I want to start a named run from my workspace and identify its lead, so that independent efforts in one repository stay separate.
2. As a team lead, I want to assign a role independently of a provider, so that two Codex agents can have different responsibilities.
3. As a team lead, I want to choose a permitted peer, project and provider or accept that host’s default, so that I control where a task runs.
4. As an operator, I want to see the requested and confirmed providers separately, so that I can verify who accepted a task.
5. As an operator, I want to see multiple agents on the same machine and one agent working on multiple tasks, so that I understand capacity and ownership.
6. As a contributor, I want to delegate a subtask within my run, so that the lead can follow a chain of authorized handoffs.
7. As a reviewer, I want to distinguish delegation from a prerequisite, so that I can tell who assigned work and what is blocking it.
8. As a QA agent’s operator, I want to see which prerequisite failed, so that I know why QA cannot proceed.
9. As a lead, I want to see participating machines with no current work, so that an idle member is distinguishable from a disconnected one.
10. As a lead, I want discovered but unassigned machines shown separately, so that discovering a service does not imply membership.
11. As an operator, I want progress based on declared milestones, so that the dashboard never invents a completion percentage.
12. As an operator, I want the last confirmed time and source of a status report, so that I know when progress may be stale.
13. As a lead, I want task totals to survive retries, nested work and multiple views, so that I can trust the count.
14. As a developer, I want to inspect authorized task activity, worktree and Git state from the graph, so that I can investigate a delay in context.
15. As an approver, I want to open the existing permission prompt for the correct task, so that I can respond without granting wider access.
16. As a task owner, I want to send a follow-up or stop a supported task, so that I can intervene without opening another machine’s desktop.
17. As an operator returning from sleep, I want the current run restored without duplicate agents or notifications, so that I can pick up where I left off.
18. As an operator, I want interrupted and reassigned tasks to retain their previous attempts, so that I can see where the work moved.
19. As a mobile or screen reader user, I want an ordered, navigable representation of the team, so that understanding a dependency never requires dragging a canvas or recognizing a color.
20. As a project owner, I want visibility restricted to authorized participants and data, so that membership in one team cannot reveal unrelated work.
21. As a user of an older peer or third-party A2A service, I want unknown fields clearly marked, so that partial support does not create a misleading agent identity.

## Implementation Decisions

### Identity and ownership

- A **run** is one execution of a team objective. Its originating host owns a durable run ID, display title, lead agent, workspace scope, membership, task relationships and monotonically increasing snapshot revision. Only authorized local operators or the owning agent may alter that scope. Creation alone dispatches no work.
- A **member** is a role assignment within a run. An **agent** is a concrete host session identified by verified peer ID and host agent ID. A **provider** is the runtime that executes it. A role is a human-readable responsibility with no authorization semantics. Keep a member visible when idle. Replacing its agent preserves the old binding in history.
- A **logical task** has one stable ID within the run, an assigning member, an assigned member, an optional parent task, zero or more prerequisites and a current attempt ID. Each **attempt** represents one dispatch and references its own existing `meshTaskId`, protocol, verified peer, project, workspace, agent or external task ID. First dispatch creates attempt one. An external service without a confirmed agent is a service endpoint, never a fabricated agent.
- The run owner serializes edits against the expected revision. Reject cross-run references, self-edges and cycles in either hierarchy. Delegation is a parent-child relationship. Dependencies are directed prerequisite edges. A failed or canceled prerequisite remains unsatisfied. Display the reason and require an explicit plan change or successful recovery. No automatic dependent launch in this slice.

### Distribution and trust

- The host-agnostic core owns identity, durable correlation, validation, merging and graph projections. The Paseo adapter supplies host facts, exposes actions and renders the views. Keep ADR-0001 through ADR-0004 intact. Use the existing verified discovery, authenticated MCP and A2A boundaries. Native pairing stays optional.
- Extend delegation with optional run, parent, member and requested-provider information. The receiving adapter validates local project, role-independent provider policy, availability, model and tool policy before creating a workspace or agent. Default-only hosts may accept the default or an exact match. Reject unsupported explicit selections before dispatch. Never silently substitute another provider. Record confirmed provider and agent identity from the receiving host after creation. A requested value alone is not confirmation.
- The originating host maintains the authorized run projection. For nested work the immediate caller records the child relationship and relays scoped updates back along the delegation chain. Validate the contributor against the recorded parent attempt and verify each hop. Distinguish relayed reports from directly verified peer facts. Require explicit permission to share each descendant with the run owner. Hidden descendants contribute no names, edges or counts. A report never grants direct access to a grandchild.
- Keep the existing task and callback contracts compatible. Exchange optional versioned graph information only with capable peers through authenticated task operations. Bind each update to the run, logical task, attempt, sender and monotonically increasing source revision. Preserve existing callback sequence and wakeup semantics. A2A peers lacking the extension contribute standard task state and supported artifacts only. Reject unsupported graph-specific operations while retaining ordinary delegation.
- Extend `MeshTaskStore` with versioned, atomic run and attempt records. Read pre-feature tasks in their current workspace without inferring teams from titles, machine labels or timestamps. Use stable IDs for joins. Reopening a run or receiving an older event must never create another dispatch.

### Progress and interaction

- The server sends an authorized initial snapshot through the existing `mesh.events` subscription, then revisioned updates. A host switch clears the previous projection immediately. Reconnect or a revision gap triggers a fresh snapshot before applying later updates. Ignore stale or duplicate revisions. Recheck authorization on subscriptions, refreshes and actions. Remove revoked data from active clients. Never publish run details in discovery metadata or Agent Cards.
- Keep task state, connectivity and dependency status independent. Show last confirmed time, current phase and the source of each report. A disconnected subscription, unavailable peer or failed refresh marks the affected information stale. Silence alone cannot mean failed, stopped or complete. A successful status refresh restores freshness. Keep existing MCP reconciliation and A2A polling as the repair path.
- Allow the executing agent to report a short phase and an explicit milestone list with stable IDs through a task-scoped progress operation. Mark agent reports as reported. Validate membership, attempt, order, size and milestone bounds. A report cannot complete a task, satisfy a prerequisite or grant permission. Scope changes update the denominator visibly. With no measurable plan show state and last activity only.
- Count each visible leaf task once across all attempts. Display completed over total, with failures, cancellations, waiting and unmeasured work labeled separately. Include failed and canceled leaves in the total until explicitly removed from the plan. Never average per-task percentages. A container with children contributes no extra unit. A run with no work shows an empty state.
- **Team** groups by lead and delegation. **Machines** groups the same members by peer and shows verified availability. **Dependencies** shows the prerequisite chain and the first unmet requirements. Preserve selection by stable ID across views and refreshes. Use a details pane on wide screens and a drill-down list on compact screens. Provide text status, accessible labels, theme tokens and keyboard-accessible actions using portable React Native primitives.
- Route supported controls through existing ownership and permission checks. Disable unavailable controls with a reason. Do not imply authority from graph visibility. Show the current attempt separately from history. Recovery actions become available only when the recovery capability exists. No prompts, credentials, raw patches, permission bodies or private paths in graph broadcasts, notifications or logs.

## Testing Decisions

Test user-observable results at the two boundaries approved in #1. Exercise real coordinators, stores and subscriptions. Never assert internal object layout or mock a chain of internal calls.

- **Seam 1, mesh transport and host.** Extend the existing fake node and in-memory host scenarios for durable spawn, duplicate callbacks and reconnect. Run a lead, a worker and a nested worker through authenticated bridges with real temporary stores. Exercise provider selection, conflicting peer facts, multiple agents per machine, two runs with overlapping names, nested visibility, missing evidence, revoked access, cycle rejection and legacy A2A. Reorder, replay and interrupt updates. Assert exact visible membership, totals and no duplicate dispatch.
- **Seam 2, Paseo SDK.** Extend the real plugin entry-point tests for live subscribers, workspace tasks, permission controls and notification deduplication. Verify all three views, host switching, partial snapshots, last-known state, compact navigation, theme changes and accessible status. A rejected provider request must create no workspace. Selecting an old attempt must never act on the replacement.
- **Release evidence.** On at least two real machines, use a lead and two members with distinct roles, including two sessions sharing a machine. Verify provider identities against the receiving hosts. Interrupt one connection, restore it and compare the graph to the task histories. Review wide and compact layouts in both themes. Record sanitized outcomes and mark unavailable providers untested.

## Out of Scope

Automatic team staffing, persistent reusable team templates, load balancing, scheduling, automatic reassignment, checkpoint transfer, and an organization-wide inventory of unrelated agents. No new transport, mandatory native host pairing or changes to Paseo core.

## Further Notes

This is a post-#17 extension to #1. The companion recovery specification #19 consumes the same run, task and attempt identities.

### Acceptance criteria

- [ ] One run shows a lead, two members, multiple agents on one machine and a nested delegation. Roles, actual providers and verified or relayed machine identities are distinguishable.
- [ ] Switching views preserves selection. Every visible task has a single current attempt, auditable history and an honest progress indicator.
- [ ] A prerequisite failure explains the downstream wait. Duplicate or reordered updates cannot advance progress or repeat a wakeup.
- [ ] A disconnected worker stays visible as stale. Reconnect and plugin restart restore the same run without spawning work.
- [ ] A rejected provider choice, forged report, revoked project or unauthorized graph action fails closed. Unrelated team data stays private.
- [ ] Existing ungrouped tasks and standard A2A peers remain usable. Compact, wide, light, dark and accessible navigation pass the release review.
