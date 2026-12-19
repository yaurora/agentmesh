# Agent Mesh redesign — teams that survive machine failure

**Status** — Design direction approved for implementation. This remains a post-release target. The [PRD](../product/prd.md) sets the product direction. The [architecture](../architecture/design.md#44-continuity-across-machines) distinguishes existing host support from the requirements below. This document changes no deployment permissions.

**Implementation status** — The [first increment](../architecture/design.md#first-redesign-increment) covers machine eligibility, live decisions and portable briefs. Independent worker isolation and coordinator succession have harness evidence only. [ADR-0005](../adr/0005-exclusive-coordinator-succession.md) records the authority decision. The [next increment](../architecture/design.md#planning-through-verified-results) covers local planning through results and a persisted host simulation of combined loss. The [Paseo run views](../architecture/design.md#reviewing-a-run-in-paseo) implement Plan, Live and Result with scoped conversation, usage and change inspection. Compact and wide interaction tests and simulated React Native Web previews do not establish native phone acceptance. The end-to-end acceptance criteria below remain product targets until #40.

> **Scope Reconciliation (2026-12-18):** Under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and [`docs/specs/mesh/README.md`](mesh/README.md), primary UI navigation expands from four tabs to five with `Cockpit` added first ([`10-cockpit.md`](mesh/10-cockpit.md)), Class A lease-fenced failover replaces legacy **Waiting for stop confirmation** prompts wherever authoritative continuity state survives ([`08-failover-rejoin.md`](mesh/08-failover-rejoin.md)), and app-introduced machines under [ADR-0009](../adr/0009-app-introduced-machines.md) cover relationship pairing on already-enrolled hosts while preserving explicit first-use project and execution approval ([`03-pairing-access.md`](mesh/03-pairing-access.md)).

## Problem Statement

I want to describe one outcome from my phone and use the machines I already trust. My laptop has the project, a Linux machine can reproduce a failing test, and a second Mac can build the client. Today I still have to choose where much of that work runs. If a machine disappears, I have to determine what survived, whether the agent is still writing and how to brief its replacement. Losing the machine that assigned the work can strand the whole team.

The test of the redesign is whether I can shut down a machine mid-run and return to the **same goal, task history and verified work** on another authorized host. When that cannot be done safely, I need to know exactly what is missing and which work can still proceed.

## Solution

A **run** is the durable record of a goal. Teams shows the agents and work behind a run when a team is used. Direct delegation is independent of team setup and project milestones under [ADR-0013](../adr/0013-mesh-product-boundary.md). Agents and machines can change during a run. The run keeps the relationship between each decision, deliverable, owner and check. A machine contributes only capabilities its owner chooses to share.

### Example — fix duplicate checkout charges

1. From Paseo I enter “Prevent duplicate charges on retry. Prove the fix on Linux and check the Mac client.” I select the project and prohibit production writes.
2. The lead proposes a backend fix on Studio, independent client work on MacBook, and a Linux regression test against the combined revision. I can see why each machine qualifies, which data will move, and whether each task can survive losing that machine. I approve the plan.
3. Studio saves an off-machine checkpoint after implementing the fix. The handoff records the idempotency decision, a passing unit test and a remaining concurrency test. Studio goes offline during that test. The client work continues. The Linux agent waits for the correct revision.
4. Once the old attempt is proven unable to write, the team proposes an authorized replacement. I review the saved work and the gap since capture. The new agent restores the change, reads the decision, reruns the unfinished test and supplies its result. I never have to paste the original conversation. If isolation cannot be proven, I see **Waiting for stop confirmation** instead.
5. I receive a single result showing the candidate revision, checks, remaining risks and the handoff. The team has no permission to deploy.

### What changes in the live graph

The default view answers three questions at a glance. What is moving? What needs me? What would be lost if a machine disappeared? Keep the goal and last confirmed update visible. Show the next blocked decision before the full roster.

- **Team** connects the lead to the responsible roles. Each assignment shows the current agent, actual provider when known, host, capability in use, deliverable and last verified milestone. Selecting an agent reveals its authorized handoffs and decisions.
- **Machines** groups those same assignments by host. Show the relevant resources each contributes, where verified copies are held and tasks that depend on a single machine. An unavailable host stays visible with its last confirmed state.
- **Dependencies** shows which output or decision each task needs. Follow a blocking link to its owner. After reassignment, keep one task card, update its owner and retain the prior attempt in its history.

For example, a blocked card can read **Linux regression test · Waiting for backend revision**. Its upstream card can read **Studio unreachable · Changes saved on MacBook · Waiting for stop confirmation**. The inspector shows what proof is missing and the last safe action. Use text alongside status colors.

### Approved interaction design

Follow the [approved Pulse Mesh canvas](../design/README.md). Use four primary destinations in order — **Overview**, **Teams**, **Machines** and **Settings**. Overview is the global cockpit. Do not add a fifth primary tab, duplicate the host header, repeat management controls across destinations or build a second chat. Keep Plan, Live and Result within the selected run inspector. Open recovery from the affected task or decision. Preserve the selected task when switching perspectives or returning from inspection.

On wide screens, place the team graph beside the selected member’s inspector. On compact screens, show the same relationships as a linked hierarchy with inline inspection. Lead with the goal, the next decision and the last confirmed update. Count verified deliverables against the total. Use a milestone when finer progress is unknown. The prototype’s sample roster, progress bars, simulation controls and isolation events are illustrative.

### Product surfaces

| Surface | What the user sees and can do |
| --- | --- |
| Overview | Surface blockers and authorized projects. Add project offers local linking, cloning and Git initialization. Open a project for its repository, optional team, tasks, results and per-machine read and run grants. A new binding has no grants. Open the corresponding project, task or decision. Hide inapplicable metrics. |
| Explorer · Mesh tasks | Show only work scoped to the current workspace and project. Use native files, diffs and chat. |
| Teams | Start with a template or existing profiles. Open the org chart by default. Switch to Live or Member library. See [member and activity rules](agent-teams.md#teams-and-members). |
| Machines | Use an interactive map centered on the local host. Pulse each discovered machine awaiting connection, even when it is not selected. Stop the pulse when it connects or becomes unavailable. Keep a visible status label and use a static highlight when reduced motion is enabled. Select any node, including this machine, to edit its friendly name or restore its reported name. Use the friendly name consistently across the map, team views and task inspectors. Keep the reported name and verified peer ID available in the inspector. Select a machine to inspect executor readiness, edit skills and open a linked project. Project links here are read-only. Use the [connection and trust states](#machine-connection-and-trust) for each pair. Guide enrollment, show verified identity and capabilities, distinguish unavailable discovery from an empty result, and explain why a host cannot take a role. Keep optional native pairing separate from sharing a project or executing work. |
| Teams · Plan | Review a proposal originating in Paseo chat or an explicit repository drafting request. Show the proposed lead, roles, dependencies, input and output boundaries, machines, providers and placement reasons. Edit any assignment or use the existing manual roster. Review differences before approving. |
| Teams · Live | Show the goal, completed work, next decision and recovery coverage above the graph. Switch between delegation, machine and dependency views without losing selection. Inspect an attempt, ask for input, open authorized activity, pause dispatch or request a checkpoint. |
| Teams · Recovery | Show the affected branch, last confirmed contact, saved revision, missing work, old and proposed owners, proof of retirement or isolation, and unresolved effects. Offer only actions whose prerequisites are met. |
| Teams · Result | Map each criterion to an artifact and check on the relevant revision. Show incomplete work, costs where measured, recoveries and any separate release decision. Keep historical runs accessible. |
| Settings | Notifications, collapsed Advanced for network and recovery, and About Agent Mesh for versions and updates. No project grants, global executor or tool prompt policy. |

Explorer and notifications open the same run and selected task. A compact screen shows the same actions inline. Show last-confirmed data with a timestamp during disconnection. Never present a stale client as able to approve, cancel or dispatch. Verify access again before showing retained details.

### Machine connection and trust

See the [relationship protocol and evidence limits](../architecture/design.md#reviewing-a-run-in-paseo) and [ADR-0006](../adr/0006-consent-based-machine-connections.md).

**Target change ([ADR-0009](../adr/0009-app-introduced-machines.md), reconciled under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and [`03-pairing-access.md`](mesh/03-pairing-access.md)).** For already-enrolled Paseo hosts in one app, adding a host to the app establishes only the machine relationship without a duplicate machine trust screen, while enrollment, explicit first-use project and execution approval, and Class B external approval remain distinct controls. Non-Paseo `acp://` and `a2a://` enrolled peers join under the owner's network policy. Offer Connect only for eligible disconnected nodes. Manage project grants in Project overview. Skills confer no access. The Connect, Accept, trust level and project sharing flow below remains active for legacy consent hosts. See [agent-teams.md](agent-teams.md).

**Legacy flow only.** Connecting two machines must need no terminal, configuration file or policy edit after both join the mesh. The requesting owner selects a discovered machine, chooses **Connect**, picks one trust level and optionally shares projects. The other owner gets a notification and an inline request on Overview and Machines, then chooses **Accept** or **Decline**. Accepting can share that owner's projects too. Projects whose normalized Git remote matches one of the requester's projects are preselected. The decision takes effect at once on both sides and the requester is notified.

| Trust level | Meaning |
| --- | --- |
| Ask before each task | Either machine can send tasks. Each task waits for approval on the machine that runs it. |
| Run tasks without asking | Tasks in projects the worker shared with that caller start with Codex Full Access and no per-tool prompts. |

One level applies in both directions. Either owner can lower it, change the projects they share with that machine or disconnect at any time without the other machine online. Raising the level needs a new connection. Shared projects belong to one machine pair. A host can share 5 projects with one machine and 10 with another. An accepted machine with no shared projects can be inspected but cannot start tasks. A decline pauses repeat requests from that machine for 10 minutes and must not be reported as a mesh policy failure.

| Evidence for this pair | Map | Inspector |
| --- | --- | --- |
| Available: discovered without a confirmed connection | Gently pulse a color-changing light during discovery. Draw no lines to any machine. | Show **Connect**. Distinguish a machine that is not offering Paseo from a failed check. |
| Reachable without an accepted connection, including a pending request | Draw a dotted line between these two machines. | Show **Waiting for reply** with **Cancel request**, or the incoming request with **Accept** and **Decline**. One-sided acceptance is insufficient. |
| Connected with current acceptance proven in both directions | Draw a solid line between these two machines. | Show the trust level, the projects shared with that machine and **Change shared projects** and **Disconnect**. |

Use the same state labels on desktop and mobile. Keep a static candidate indicator when reduced motion is requested. Selecting a machine must not create or upgrade a connection. On loss of connection evidence remove the line. On loss of mutual trust evidence keep only a dotted line if the connection remains confirmed. Never infer a link between two remote peers from their visibility to the same local host.

Selecting a node or a confirmed link opens its inspector. Lead with the current state and one primary action in plain language. Keep full IDs, services, labels and recent transitions under **Details**. Show offline state with **Try again**. When the mesh refuses the pair, say that the mesh administrator must allow Paseo between the two machines. Keep discovered peers separate from saved relationships when a familiar name changes IDs. The map and list share filters, team workload and checkpoint coverage with direct links to assignments.

Choosing **Run tasks without asking** authorizes unattended Codex Full Access for that machine pair in the projects each owner shares. Present the unrestricted file and network implications before consent, and say when this host's provider settings would still require approval. Verify the peer again for every launch. Never accept a mode or grant supplied by the task sender. The worker must start eligible assignments without a second human confirmation. Revocation or lost evidence must prevent further Full Access launches. Do not auto-answer questions or approve recovery, native pairing or external effects.

## User Stories

1. As a developer, I want to state a goal once so that I can start without assembling a roster.
2. As a project owner, I want to define where data may be processed so that private inputs stay on approved machines.
3. As a lead, I want current verified capabilities and available capacity so that I can explain every assignment.
4. As an operator, I want to see missing capabilities before starting so that I can connect a suitable machine or revise the plan.
5. As a reviewer, I want the plan to show dependencies and conflicting edits so that parallel execution is safe.
6. As a host owner, I want the receiving machine to enforce its own limits so that another user's plan cannot grant access.
7. As a contributor, I want authorized questions, decisions and artifacts attached to the task so that teammates can act on them.
8. As an operator, I want to see actual providers and current owners so that a requested provider is never mistaken for the one doing the work.
9. As a mobile user, I want to trace a blocker to its responsible agent so that I can resolve it without opening every session.
10. As a developer, I want to see which milestone survived off the worker so that I know what I could lose by shutting it down.
11. As a replacement agent, I want the saved changes, rationale, checks and next step so that I can resume across providers without private session access.
12. As a lead, I want independent branches to continue while a failed branch recovers so that one machine does not stall the team.
13. As an operator, I want the team to distinguish a network partition from a stopped worker so that two agents cannot change the same task.
14. As an operator, I want to replace a lost lead without restarting workers so that active work keeps its history.
15. As a run owner, I want another authorized host to regain coordination after loss of the original host so that a durable run is usable elsewhere.
16. As an approver, I want uncertain external actions reconciled before continuation so that a deployment or charge is never repeated blindly.
17. As a reviewer, I want one result tied to the exact candidate so that a successful agent turn cannot conceal missing acceptance evidence.
18. As an owner, I want to add a Git project and choose its allowed machines in one place so I can review read and execution grants together.
19. As a user, I want ordinary preferences separated from technical settings so I can start without configuring infrastructure.

## Implementation Decisions

### One goal, one run, multiple attempts

Preserve the identities in the [team graph](live-agent-team-graph.md). A run has a stable ID, goal, requirements, criteria and versioned plan. A logical task has a stable ID, expected output, inputs, prerequisite edges and write scope. A role describes responsibility. An attempt records the actual agent, provider, peer, project, execution ID and evidence. Reassignment appends an attempt to the same task. Count a leaf task once. Display the old and new owners with the handoff reason.

The lead agent proposes work and synthesizes results. The coordinator is the host authorized to record decisions and dispatch work for a given scope. A host may serve both functions. Replacing a lead grants no coordinator rights. A team graph edge grants no access to another machine.

### Discover, plan and distribute

- Resolve the goal in an authorized project. Treat supplied text, agent suggestions and peer advertisements as untrusted. Reject missing mandatory inputs, dependency cycles and unresolved write conflicts before approval. A preview starts no worker and changes no repository.
- Discover by verified identity and labels. Inspect the currently advertised service and confirm project mapping, immutable base, OS, tools, provider, residency, isolation, capacity and enforceable limits as required. Explain the decisive capability and any missing evidence. A reachable host can still be ineligible. Never quietly run a mesh assignment locally.
- Apply [planning and staffing](sdlc-planning-and-staffing.md) to ranking, reservations and approval. The operator can override a recommendation within eligible choices. Bind approval to the reviewed revision, destinations, actions, budget and expiry. A new peer can improve a proposal but cannot inherit approval.
- Apply [cross-session coordination](cross-session-coordination.md) before dispatch and again at integration. Surface conflicts across participating runs in Overview and Teams. Retain the selected task when reviewing competing ownership. Keep protected details private.
- Release independent ready tasks within the approved plan. Recheck admission at the receiver. For an unavailable destination, reconsider unstarted work first. Moving outside approved scope requires review. A sent request with a lost reply is in flight until reconciled.
- Separate delegation from prerequisite relationships. A dependent task requires the accepted output at the expected revision and any required checks. A recovered task that changes an input invalidates affected checks. Preserve unrelated verified work.
- Keep questions, answers, decisions, artifact references and handoffs on the authorized task timeline. Show the actor, recipient, time and affected revision. Share only the context needed by the recipient. A child receives its own narrower authorization.

### Make context portable before failure

At meaningful milestones, before a planned handoff and on request, capture at the next consistent safe point. While edits are in progress, show the previous verified capture and mark newer work at risk. A progress event alone is never a backup.

| Handoff content | What a replacement can rely on |
| --- | --- |
| Intent | Approved objective, criteria, constraints, relevant decisions with rationale, rejected approaches and open questions. |
| Work | Repository identity, immutable base, captured edits, resulting tree, authorized artifact references and integrity digests. |
| Progress | Completed steps, checks with inputs and outcomes, known failures, unverified claims, next action and omitted work. |
| Team | Prerequisite revisions, consumers waiting on outputs, responsible roles, outstanding questions and current attempt history. |
| Effects | Operation identifiers, authoritative receipts, unknown outcomes and actions requiring new permission. |

Use the [checkpoint contract](interrupted-task-recovery.md) for bounded content, validation, explicit export and import grants, retention and revocation. Keep secrets, raw transcripts, private reasoning, provider session internals and permission grants out of the handoff. Validate restored files and treat narrative content as data. A replacement obtains fresh credentials and permissions.

Show **No verified checkpoint**, **Local only**, **Verified off machine** or **Status only** alongside capture time and any exclusions. Mark a copy verified only after an authorized independent host confirms the complete manifest and content. Show separately whether a compatible destination and safe transfer of authority are available. A copy can survive a failure even when execution must wait. Never promise recovery of uncaptured work.

### Redistribute without duplicate ownership

Track connectivity, execution, checkpoint coverage and authority separately. Loss of contact is evidence of uncertainty. A timeout, expired credential, operator assertion or missing heartbeat cannot prove the old worker stopped.

| Event | Required response | Keep blocked |
| --- | --- | --- |
| Client sleeps or disconnects | Let authorized work proceed. Reconcile the same run on reconnect. | Actions based on stale state. |
| Peer joins, leaves or runs out of capacity | Refresh eligible placements for unstarted work. State why the plan changes. | New destinations or providers outside the reviewed scope. |
| Worker becomes unreachable | Check the persisted execution ID. Reattach to a live attempt or accept a confirmed result. Continue unrelated authorized work. | Replacement while the previous attempt could still write or report an unresolved effect. |
| Worker is retired or independently isolated | Inspect the newest usable checkpoint and eligible destinations. Show the recovery gap and seek confirmation. | Missing data, proof, access, review or unresolved effects. |
| Lead session fails | Reconstruct a brief from the run and authorized evidence. Assign an approved replacement lead. Preserve existing workers and claims. | New lead actions outside the granted role. |
| Coordinator host disappears | Continue already authorized work within its limits. Restore the run record on an authorized survivor and verify exclusive succession before issuing new decisions. | New claims, approvals or reassignment in the affected scope while ownership is uncertain. |
| Old host returns | Reconcile outstanding claims. Preserve late output separately and show the current owner to the returning host. | Stale commands, duplicate completion, old permission replies and overwriting newer work. |

**Worker handoff.** Follow the existing operator-confirmed recovery contract. Verify durable retirement from the source or independent isolation that prevents further writes and resumption. Review the exact task, attempt, destination, checkpoint digest, scope and external effects. If a push or migration has an unknown outcome, obtain independent evidence first. No force-start action bypasses these checks.

Persist a single replacement claim against the current revision before dispatch. Restore into a fresh isolated worktree, verify the tree and handoff, then start the new attempt. A repeated request, crash or dropped acknowledgement reconciles that claim. Preserve the history if restoration fails. A provider change is visible and explicitly reviewed. External services without a supported restore contract remain **Status only**.

**Coordinator succession.** The target extends the current rule that the immediate assigning host alone can recover a task. A protected run must have a verified copy of its plan, decision history, claims, reservations, attempt references and effect records outside that host. An authorized successor must prove exclusive control for the affected scope, reconcile outstanding work and obtain current host permissions. Verify that the preceding coordinator cannot issue accepted commands, including after it rejoins. If the record is incomplete or exclusive authority cannot be established, show **Waiting for coordinator** and explain the missing proof. Never elect a new owner solely by reachability. Coordinator transfer does not establish worker isolation.

**Combined loss.** If one machine hosted the lead, the coordinator and a worker, apply all three checks. Restore authority first, reconcile surviving workers and their outputs, then decide which interrupted task can safely resume. A verified task checkpoint alone cannot reconstruct the team's outstanding commitments.

### Complete and report

Distinguish work in progress, waiting for input, recovery, blocked work, cancellation and verified completion. Show the next decision, its owner and which branches it affects. Pause prevents new dispatches. Cancellation must reconcile active attempts and preserve evidence. An unreachable worker cannot be called canceled until confirmed.

Produce one result with the accepted revision, criterion-by-criterion evidence, artifacts, decisions, handoff history, missing checks, recovery gaps and remaining risks. Apply [quality gates](sdlc-quality-gates.md) to the combined candidate. Return evidence to the caller. Publication and reuse as project knowledge belong outside Mesh.

## Testing Decisions

Use the existing two test seams. Observe task history, accepted commands, worktrees, evidence and what a user can see or approve. A graph screenshot alone cannot prove continuity.

- **Seam 1 — core and in-memory hosts.** Use real persisted stores and disposable repositories. Interrupt a worker after a verified capture, lose an acknowledgement, partition the coordinator and race two authorized successors. Compare restored trees, accepted claims, effect receipts and terminal notifications. Repeat with missing proof, stale revisions and revoked grants. Assert that prohibited actions have no effects.
- **Seam 2 — Paseo plugin and SDK host.** Drive plan review, admission, progress, recovery and result inspection through the real server and subscribed clients. Check compact and wide views, stale controls, filtered ownership history and redaction. A user must be able to identify the next action without reading a raw log.
- **Live acceptance.** Use three independently enrolled hosts with a disposable project. Record roles, peer identities, plan revision, capture acknowledgements, artifact digests and attempt IDs. First disconnect a live writer and verify refusal to duplicate it. Then isolate the worker using independent evidence, keep it offline and finish on another host. In a separate run lose the coordinator, establish one successor and reconnect the former owner. Verify the same run from another client. Record unsupported host capabilities as blocked. A test that first reconnects the failed host cannot establish offline recovery.

### Acceptance criteria

Apply [UI-01, UI-02 and UI-05–09](acceptance.md#pulse-mesh) to the final design. Review the following ten areas on both wide and compact layouts alongside AC1–AC10. Use the [discovery-only setup](../architecture/design.md#persistent-two-mac-discovery) and a separate authorized team scenario. Keep visual review, simulated behavior and live host evidence distinct.

| Area | What reviewers must be able to verify |
| --- | --- |
| Live team graph | Follow a blocked dependency to its owner, switch to the machine view and find the same selected task, actual provider and last verified milestone. |
| Machine management | Recognize a machine by name, inspect its verified identity and distinguish discovery from project access and execution. A discovery-only host offers access review without a pairing error or dispatch action. |
| Interruption recovery | See the last verified copy, possible lost work and missing stop evidence. Confirm a safe replacement and find both attempts under one task. |
| Agent conversations | Open authorized messages, questions and decisions for the selected attempt. Identify the participants and return to the same task. An inaccessible conversation stays private. |
| Task planning and allocation | Edit the proposed team, see placement reasons, data movement and dependencies, then review the changed plan before work starts. |
| Git changes and artifacts | Trace a deliverable to the relevant diff, base and candidate revisions, artifacts and check results. Identify evidence invalidated by later edits. |
| Approvals and security | See who requests which operation on which project and machine. Stale or revoked access prevents action. Pairing, recovery and release remain separate decisions. |
| Model routing and costs | Distinguish requested and observed provider, model and route when available. Show the scope of measured usage and cost. Label missing measurements as unknown. |
| Mobile experience | Inspect a blocker and review a handoff on a phone without horizontal graph navigation, lost selection or hidden approval conditions. |
| Visual polish | In both Paseo themes, keep name, state and next action legible with long labels and larger text. Use text with color, clear selection and focus, and place technical IDs in details. |

#### Continuity checks

- [ ] **AC1 — Goal to plan.** A user enters one objective and receives an editable, capability-based proposal with reasons, constraints, dependency order and recovery coverage before any work starts.
- [ ] **AC2 — Sovereign hosts.** Denied, stale or unverifiable access creates no worktree, transfer or alternate local execution. An approved independent branch can still proceed.
- [ ] **AC3 — Dynamic placement.** A host leaves before dispatch. The team recommends another eligible host, obtains any necessary approval and starts the task once. A late joiner gains no authority.
- [ ] **AC4 — Context survival.** With the source offline, a replacement can identify the goal, decision, verified edits, last check and next step without the original chat. The UI identifies any unsaved interval. A corrupt or local-only copy cannot be used for remote restore.
- [ ] **AC5 — Safe worker recovery.** A live partitioned writer gets no duplicate. With isolation proven and review confirmed, a different host resumes the same task from the verified tree. Late results remain historical. One completion reaches the lead.
- [ ] **AC6 — Lead continuity.** Replacing the lead preserves workers, pending questions, accepted results and task IDs. The new lead receives no inherited approvals.
- [ ] **AC7 — Coordinator continuity.** With the original coordinator offline, exactly one authorized successor can advance the run. A stale coordinator cannot commit new decisions after rejoining. Without proof, neither contender may claim new work.
- [ ] **AC8 — Effects and dependencies.** Unknown external outcomes block replay. Dependent work waits for the correct output. A changed revision reopens affected checks without losing independent results.
- [ ] **AC9 — One result.** A compact and a wide client show the same authorized owners, coverage gaps and criterion outcomes. Missing required evidence prevents a verified result. Release stays separately gated.
- [ ] **AC10 — Distributed team state.** With the originating host offline, two mesh machines independently record evidence and propose incompatible assignments for the same task. After exchanging updates in either order, both retain both evidence records and show the same unresolved conflict with its authors. Neither proposal authorizes execution. See the [team-state specification](distributed-team-state.md) and [ADR-0007](../adr/0007-distributed-team-state.md).

## Out of Scope

Live mirroring of every filesystem write, copying private model state, unlimited history replication, automatic replay of external effects, a new mesh transport, automatic native pairing and implicit permission to publish or deploy. The target does not guarantee progress when all eligible replicas are gone, the necessary hardware is unique, or ownership cannot be proven.

## Further Notes

### Delivery order and decision boundaries

| Increment | Exit condition |
| --- | --- |
| Goal, plan and live team | AC1–AC3 and the inspection part of AC9 work with explicit plan approval. Existing manual runs remain accessible. |
| Portable task handoff | AC4, AC5 and AC8 pass with a genuinely offline source. Keep operator confirmation for replacement attempts. |
| Lead and coordinator continuity | AC6 and AC7 pass independently and together. Include a returning old coordinator and loss of the host holding multiple roles. |
| End-to-end acceptance | All nine criteria pass across the supported host combinations, including live failure evidence and one consolidated result. |

The first implementation may automate detection, reconciliation, placement recommendations and approved first dispatches. It must retain explicit confirmation for a replacement. Unattended replacement would require a separate approval policy. Before enabling coordinator succession, document the independently enforceable ownership mechanism, acknowledged replication boundary and supported host configurations in an architecture decision. Until then the original assigning host remains the sole coordinator. Existing release gates continue to apply.
