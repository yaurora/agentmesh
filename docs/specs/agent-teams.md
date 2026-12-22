# Persistent agent teams across your machines

**Scope amendment · 2026-12-22.** [ADR-0017](../adr/0017-mesh-only-plugin.md) retires team organization, replication and the Teams UI for the Paseo plugin. Keep the earlier design as historical context. Applicable task safeguards remain in force.

> **Paseo-Native & Team Collaboration Update (2026-12-20 · [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md), [spec](paseo-native-mesh.md)):** [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) and managed-etcd voter designs (`ADR-0015` on `spec/managed-raft`) are superseded, and mandatory `google/agentmesh` Hub/Router startup blocking is retired (no Hub, no `etcd`, and no fallback to terminals, prompts, or undocumented RPCs). Mesh reuses Paseo's authenticated host trust with no extra owner-verification or pairing ceremonies, keeping only AI-worker isolation (agents never receive admin/sync keys) and explicit per-repository `read` vs. `execute` receiver-authoritative authorization (revocation blocks retries and open sessions). Standalone single-task delegation requires no team or `team.json` ([ADR-0013](../adr/0013-mesh-product-boundary.md)), and non-Paseo `acp://`/`a2a://` peers remain separate scope. Within Paseo `0.21.3` SDK boundaries, plugins cannot export daemon credentials to auto-call `paseo.hosts.add()`, public `PaseoApi` lacks `invokePluginRpc`, `projects.list()` returns `projectDisplayName` without `remote.origin.url`, `workspaces.create()` supports `directory`/`worktree` only, and `PaseoAgentCreateOptions` uses top-level `cwd`, `config.provider` (`"provider/model"`), and `config.mcpServers` local config objects. **Phase 1 (`PN-01`):** fixed & locally verified at `637eaa1` (`42` focused pass, `676` full pass / `11` skipped; new `PN-01.2`/`.3` checks not at `e814b7c`; `@live` pending). **Phases 2–3 (`PN-02`–`PN-04`, target):** raw URL validation before Git-fingerprint `repoId`, [proposed remote Git design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) (`Unknown`, never `missing`), binding-only auto-clone, local-only remote promotion, global Member Library (`mcpServers` names only), `<repo>/.agentmesh/team.json` Git sync, runtime-enforced read-only Planner auto-tailoring, and unified idempotent dispatch (one worktree per attempt, zero silent downgrade).

> **Scope Reconciliation (2026-12-18):** This specification defines Plane 3 persistent team structure under [ADR-0008](../adr/0008-persistent-agent-teams.md). Hub-free app-only transport ([ADR-0011](../adr/0011-hub-free-paseo-collaboration.md)) was rejected and superseded by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and the modular target specs in [`docs/specs/mesh/README.md`](mesh/README.md). Under [ADR-0009](../adr/0009-app-introduced-machines.md) and [`03-pairing-access.md`](mesh/03-pairing-access.md), app introduction establishes only the machine relationship for already-enrolled hosts without replacing enrollment or explicit first-use project and execution consent, while Plane 2 also admits enrolled non-Paseo `acp://` and `a2a://` peers.

## Problem Statement

I work across several machines that are all in my Paseo app. I want one agent team that lives across them: a lead, a reviewer, implementers, each running wherever the right provider, hardware or repository is. Today a team exists only inside one run, each member is pinned to one machine and one provider, and nothing the team learns survives the goal. Connecting machines needs a separate request, acceptance and trust level even though I already added every host to my app. Repositories sit at different paths on each machine, and moving work between machines is limited to checkpoints.

## Solution

Machines in one Paseo app connect automatically; adding a host establishes a relationship only. Project access and execution require separate grants. Each machine declares what it can do. A team is a persistent entity in replicated team state with members, a lead and report lines, process, tools, skills and memory. It can be assigned to several projects. A team member is one identity that can run several sessions at once on different machines with different providers. Members either pin machines or are placed automatically by capability. Repositories are identified by their Git remote, not their path, and every session works in its own worktree. Code moves between machines as Git commits, artifacts as verified files and context as team state. Agents run on each machine's own providers without an LLM gateway.

## User Stories

1. As an owner, I want every host in my Paseo app to join my mesh automatically, so that I never repeat a trust decision I already made.
2. As an owner, I want discovery restricted to my introduced hosts and enrolled workers, so that it never offers anyone else’s nodes.
3. As an owner, I want to remove a machine from the mesh explicitly, so that losing access is deliberate and reaches every machine.
4. As an owner, I want each machine to declare its providers, models, tools, skills and hardware, so that I can see where work can run.
5. As a team lead, I want a dispatch to re-check the receiving machine, so that a stale declaration fails clearly instead of launching a broken session.
6. As an owner, I want a team to persist across goals, so that its members, memory and process accumulate instead of being recreated.
7. As an owner, I want to add, edit and remove members with their instructions, report line, tools, skills, memory and process, so that the team reflects how I work.
8. As an owner, I want unset member settings to come from the machine running the session, so that I configure only what matters.
9. As an owner, I want to assign one team to several projects, so that the same team works across my repositories.
10. As a team member, I want to run several sessions at once on different machines, so that parallel tasks do not need duplicate members.
11. As an owner, I want each task to run in exactly one session, so that two sessions never do the same work.
12. As an owner, I want to pin a member to specific machines or let it be placed by capability, so that I control placement only where it matters.
13. As an owner, I want a member's existing session for a task continued before a new one starts, so that context is not lost.
14. As an owner, I want a project recognized as the same repository on every machine whatever its path, so that placement and history line up.
15. As a worker, I want my own worktree for each task, so that parallel sessions never edit the same checkout.
16. As a reviewer, I want another machine's commits delivered as Git history, so that I can inspect and integrate them without a shared remote.
17. As a team member, I want build outputs, logs and screenshots exchanged as verified files, so that collaborators get exactly what was produced.
18. As an owner, I want repository-specific instructions and folder ownership kept in the repository, so that they travel with the code.
19. As an owner, I want agents to use each machine's own signed-in providers, so that no credentials or gateway sit between them.
20. As an owner, I want the requested and actual provider and model shown for each attempt, so that I can trust usage and cost figures.
21. As an owner, I want my `paseo-agent-team` teams imported, so that I do not rebuild them by hand.
22. As an owner, I want a team edit during a run to leave approved work unchanged, so that a change never silently alters what I approved.
23. As an owner, I want to rename any node and restore its reported name without changing its verified identity.
24. As an owner, I want to spot available nodes and manage connections and skills on the node, see which executors can run unattended and open a linked project to change access.
25. As a lead, I want reusable member profiles and an org chart so I can customize a team without rebuilding it for each project.
26. As a lead, I want a live graph of tasks, machines and recent exchanges so I can see who is working together and inspect an authorized conversation.

## Implementation Decisions

### Machines and capabilities

**Approved Machines view.** Follow the [Machines frames](../design/README.md) and [state rules](mesh-team-redesign.md#product-surfaces). The hub-free spike was retired by ADR-0012. Show local, connected, available and offline states distinctly. Discover within the eligible set. Select a node to inspect identity, connect or disconnect, inspect executors and linked projects, edit skills, or explicitly remove it. Discover nodes refreshes the map and focuses a newly available candidate once. Keep the current selection if no new candidate appears. Project links open the project access editor. Cancel discards the skill draft. Save skills validates the selected machine without changing any grants. Previously assigned skills that are no longer advertised remain visible for removal. Disconnect retains membership. Removal revokes future exchange and removes the node from the normal map.

Keep friendly names personal to the viewer and keyed by verified peer ID. Apply a saved name consistently across map, roster, live graph and task views. Cancel leaves the prior name intact. Restore uses the reported name. Keep the reported name and verified ID inspectable even for duplicate labels. No label changes the host, route or permissions.

**Hub-free target (Superseded by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) — see [`02-discovery-enrollment.md`](mesh/02-discovery-enrollment.md) and [`03-pairing-access.md`](mesh/03-pairing-access.md)).** Historical reference below proposed Paseo-app-only transport under rejected [ADR-0011](../adr/0011-hub-free-paseo-collaboration.md). The existing registry and notification flow below remains scoped to already-enrolled machines.

- Follow [ADR-0009](../adr/0009-app-introduced-machines.md). Plugin installations in one app introduce their hosts to each other through the shared app registry and record mesh machines on each host. Fall back to the introduction notification when the registry is unavailable. Never copy daemon passwords, relay keys or pairing links.
- The bridge admits only authorized machines. Showing an eligible discovery candidate never admits it.
- Each machine publishes a capability manifest to other mesh machines over the authenticated mesh. It contains OS, architecture, hardware labels, providers with readiness, models and modes, named tools and skills, repository IDs it has bound, and current session load. It never contains local paths, credentials or project names that are not bound to a team assignment. Refresh it on change and on reconnect; show its age when stale.

### Teams and members

**Approved Teams target.** The [final design](../design/README.md) defines the experience. Start from a template or choose library members. Preview the roster and repository choices before explicitly creating the team. A member edit must use the revision observed when editing began. Reject a changed revision and keep the draft for inspection. Org chart is the default. Compact layouts preserve relationships with an expandable hierarchy and inline inspection.

- Build and inspect the org chart. Select a member to customize their role and reporting relationship within the team.
- Define reusable profiles in the member library with a name, avatar, role, optional technology focus, skills, tools, role prompt and memory instructions.
- Keep project memory scoped to the authorized project. Adding a profile to a second team does not transfer private history, bypass tool approval or mutate a pinned run.
- In the live graph, show each member’s current task and executing machine. Show who exchanged messages, in which direction and when. Keep communication distinct from reporting lines. Label the time window and distinguish stale, idle and active work. Only observed, authorized exchanges create arrows. Selecting a member shows recent exchanges and opens the corresponding native chat.

- Follow [ADR-0008](../adr/0008-persistent-agent-teams.md). A team record holds its name, members, the lead member, each member's report line, process stages, default tools and skills, team memory and project assignments.
- A member holds a name, instructions, an ordered list of allowed provider, model and effort choices, a launch mode policy, required tools and skills, member memory, the member it reports to, a placement rule and a concurrency limit.
- Settings a member leaves unset come from the executing machine's defaults at launch. Record the resolved settings and their source on each attempt.
- Team and member edits are team-state writes under [ADR-0007](../adr/0007-distributed-team-state.md). Edits to different fields merge. Concurrent edits to the same field are shown as a conflict for the owner to resolve; arrival order never picks a winner.
- Memory is team-state records attributed to a member or the team. Memory tagged with a project is offered only to sessions for that project.
- A run pins the team revision it was approved with. Later team edits apply to new runs, or require re-review of the run's plan.

### Placement and sessions

- A pinned member runs only on its listed machines, in order. An automatically placed member runs on any mesh machine that meets its hard requirements: an allowed provider and model ready, required tools and skills present, OS and hardware labels matched, and the repository bound or clonable there.
- Rank eligible machines by an existing session of that member for the task, then an existing clone, then lower session load, then the owner's machine order.
- The receiving machine re-checks the requirements at dispatch. A failure tries the next eligible machine for automatic placement or waits with the reason for pinned placement. Never fall back to the local machine unless it is eligible.
- Each task runs in exactly one session. Before starting a session, continue the member's existing session for the same task on that machine. Label sessions with team, member and task identities.

### Projects and repositories

- A repository ID is the normalized URL of the `origin` remote: host and path, lowercase, without credentials or a `.git` suffix. Forks are different repositories. Projects without a Git remote cannot be assigned to a team.
- Each machine binds a repository ID to its local Paseo project automatically when exactly one matches, asks the owner when several match, and treats the repository as missing when none does. A machine with a missing repository is eligible only if cloning is enabled in its settings; clones use that machine's own Git credentials.
- Tasks carry the repository ID, base commit and repository-relative paths. Local paths never leave the machine.
- Each session works in its own worktree on a task branch created from the task's base commit.
- Project instructions live in the repository at `.agentmesh/teams/<team-slug>.json`. Per member they list owned folders, repository-specific instructions and checks. Owned folders become the member's default write scope for [#41](cross-session-coordination.md) reservations. Project instructions add to team instructions and can narrow but never widen tools, providers or write scope. Unknown member names are reported.

### File exchange

- **Code** returns as commits. By default the worker sends a Git bundle from the base commit to the task head over the mesh. The receiver verifies the head commit ID and fetches it under `refs/agentmesh/<run>/<task>`, never touching user branches or working trees. Pushing to a shared remote is an optional setting per project.
- **Artifacts** are outputs a task declares, such as builds, logs and screenshots. They are identified by SHA-256, transferred in resumable chunks, verified on receipt and stored per run in the plugin data directory. Peers request artifacts by digest; senders serve only declared outputs of tasks the requester takes part in. Arbitrary paths are never readable.
- **Context** such as briefs, decisions and memory travels as team state.
- Before relying on large transfers, verify chunked payload support over the pinned AgentMesh peer streams. Until verified, cap sizes at the existing checkpoint limits and report oversize outputs instead of truncating them.

### Providers and launch modes

- Follow [ADR-0010](../adr/0010-machine-native-providers.md). Sessions run on the executing machine's Paseo providers with its own credentials. No launch wrap, trust zone or gateway setting exists.
- Members may express an executor preference. Automatic placement considers only eligible, authorized, unattended executors. If the required executor needs interaction, block the task with the reason and links to the machine and project. Never request a one-off approval or silently broaden privileges.
- Usage and cost come from the executing machine for each attempt. Unreported values are unknown.

### Authority

- Team edits, memory and project assignments are team state. Run approval, execution grants, reservations and ownership stay under [ADR-0005](../adr/0005-exclusive-coordinator-succession.md), #41 and the run's assigning host. A report line routes work and review but grants nothing.
- Mesh machine membership removes per-task connection prompts. Run approval and provider permissions still apply.

### Migration

- Accepted [ADR-0006](../adr/0006-consent-based-machine-connections.md) relationships keep working until both hosts are introduced by an app, then become mesh machines. Trust levels and per-pair shares are discarded.
- Each existing run gets a team created implicitly from its members.
- A settings migration drops saved gateway settings; they never fail a launch.
- `paseo-agent-team` files under `.agents/teams/` can be imported once: roles become members with their provider, model, effort and instructions, the orchestrator becomes the lead, and folders become project instructions. Imported teams are not kept in sync with those files.

## Testing Decisions

See [TM-01–TM-07](acceptance.md#persistent-teams) for the team acceptance criteria and [team scenarios](bdd/teams.feature). The [hub-free scenarios](bdd/hub-free.feature) are a separate proposed path, not a replacement for node-backed evidence.

Use both existing seams and test through public team, placement, dispatch and transfer interfaces, not storage layouts.

- **Core seam.** Capability matching and ranking with pinned, automatic and ineligible members. Resolution of unset settings with recorded sources. Repository ID normalization and binding with one, several and no matching clones, forks and missing remotes. Concurrent team edits from two machines merging or surfacing a conflict. A run keeping its pinned team revision. A dispatch refused after the receiving machine's provider signs out, with no substitution or local fallback. Bundle transfer interrupted, duplicated and corrupted, landing only under the reserved ref namespace. Artifact requests for undeclared outputs or another run's outputs denied.
- **Paseo seam.** Two plugin client installations in one simulated app runtime introduce their hosts: both record each other, and no password, relay key or pairing link appears in RPCs, logs or stored state. With the registry absent, the notification fallback completes; a peer that only claims a server ID gets nothing. A non-mesh caller is denied with a diagnostic, and the Machines view never lists it. Team editing in compact and wide layouts covers members, report lines, placement, inheritance and project assignment. A session launches with no wrap and with the expected mode. A `paseo-agent-team` file imports correctly.
- **Live.** Two Macs in one desktop app, freshly installed: they connect within one sync cycle with no trust screen. A team with one member pinned to the second Mac and one placed automatically completes a task across both, and code returns as a bundle without a shared remote. Repeat the introduction from the phone app. Record results separately from harness evidence; the three-host gate (#40) stays separate.

## Out of Scope

Meshes spanning several owners; discovery outside the owner’s enrolled network; projects without Git; several roles sharing one checkout; keeping `paseo-agent-team` files in sync; a consensus service; recalling data from removed machines; changes to native host pairing; and Orca adapters.

## Further Notes

This is a target specification. It builds on [distributed team state](distributed-team-state.md) and keeps the continuity criteria of [the redesign](mesh-team-redesign.md). Prior art: [`paseo-mesh`](https://github.com/jtsang4/paseo-mesh) for introducing hosts within one app, and [`paseo-agent-team`](https://github.com/gyuha/paseo-agent-team) for role definitions, session reuse by role label, machine-independent references and launch mode ordering.
