# Product Requirements Document — Agent Mesh Bridge (`agentmesh`)

- **Status:** M1–M3 features under local verification; Phase 1 Always-On Delivery Anchor (`#77`–`#79`, `#3` Anchor/Cloudflare separate-NAT, `#56` isolated package check, `16` Anchor tools) implemented and live two-Mac Step 1D verified at `44a2300` ([evidence](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17)). Cross-platform discovery is governed by [ADR-0004](../adr/0004-cross-platform-discovery.md); Phase 2 (`#82`–`#84`, D1–D4 confirmed design target with Step 2A `#82` in progress — not yet implemented or live-verified) and Phase 3 target delivery architecture are governed by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md).
- **Target v1 Platform:** Paseo (`>=0.21.3`, desktop/standalone/Docker daemon + Desktop/Web/Mobile clients)
- **Underlying Mesh Transport:** [google/agentmesh](https://github.com/google/agentmesh) (`v0.4.0+`, pinned at `2cd63a2` — `agentmesh-node`, `agentmesh-one` / control plane + router)
- **Future Platforms (v2+):** Orca (`trusted-worker` plugin), standalone headless CLI adapter
- **Last Updated:** 2026-12-18

---

## 1. Executive Summary & Problem Statement

**UI authority.** [Pulse Mesh](../design/README.md) is final for the target UI. See [FR-11](#fr-11--pulse-mesh). The local #86 implementation opens Overview and contributes Delivery to Explorer. See [implementation status](../specs/repository-delivery.md#local-implementation) for supported evidence and remaining live checks.

**Product-wide acceptance.** The [acceptance criteria and traceability index](../specs/acceptance.md) and [Given/When/Then specifications](../specs/bdd/) cover all functional requirements, non-functional requirements, user journeys, linked stories, non-goals and milestone gates. Assess current Google integrations, planned team capabilities, proposed app transport and deferred v2 interoperability separately. Scenario definitions are not execution evidence.

**Product promise.** Build a fault-tolerant, autonomous SDLC delivery network on `google/agentmesh` (`v0.4.0+`) with Three-Plane separation and an Always-On Delivery Anchor ([ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)). A human can drive any capable device (Paseo hosts, headless Linux/GPU `acp://` workers, and `a2a://` experts) from anywhere; any individual node or agent can go offline or lose power at any moment without losing or stopping goals or tasks; and human attention is reserved for business expectations, executable acceptance criteria, exceptions, and final Class B / result review.

An operator may have the source on a laptop, a Linux test environment, a Mac build host and an internal service reachable only from one network. Manually pairing every host, copying prompts and moving files leaves the operator responsible for placement, handoffs and recovery. A disconnected laptop should not strand the team or start a second writer.

The [Agent Mesh redesign](../specs/mesh-team-redesign.md) makes the run the unit of work. The user can start in a conversation, review a proposed team and follow the result from another authorized client. Every placement should explain what that machine contributes. Every handoff should show what survived, what remains uncertain and who can continue.

- **Discover and distribute.** Match work to verified capabilities, current availability, project access and data location. Independent branches can proceed in parallel.
- **Collaborate.** Give each role the relevant decisions, dependencies, artifact references and evidence. Return one result evaluated against the original criteria.
- **Preserve continuity.** Save portable context before failure. On `9237b84`, replacement waits for operator confirmation and source retirement; under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) (Phases 1–3 target), the Always-On Delivery Anchor manages heartbeat leases, monotonic fencing epochs, and off-device Git milestone refs so Class A work fails over automatically to an eligible worker without stop confirmation while Class B external mutations stay cryptographically fenced.
- **Keep hosts in control.** Each host independently authorizes execution, export, storage and restoration. Missing authority pauses the affected operation and leaves a clear next action.

**Product test.** Turn off a participating machine during real work. From a surviving host, can the operator see the same run, preserve verified work, continue eligible tasks and finish without reconstructing the brief? Repeat with the coordinating machine. On `9237b84`, stock coordination remains single-host and recovery requires operator confirmation; Phases 1–3 under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) move authoritative state and lease-fenced failover to the Always-On Delivery Anchor. A safe refusal when proof is missing is required, but does not count as successful failover.

**Platform foundation.** The host-agnostic core (`@agentmesh/core`) and Paseo plugin (`@agentmesh/paseo`) use `google/agentmesh` discovery and bidirectional A2A 1.0 and MCP. Optional Tailscale or Paseo relay pairing adds native IDE access. [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) builds Three-Plane separation and stock `google/agentmesh` `v0.4.0` compatibility on top of this foundation while preserving the current deployment gate.

---

## 2. Current Implementation Status vs. Target Scope

| Area | Current Status | Target Milestone |
| :--- | :--- | :--- |
| PRD, Architecture Design, ADRs | Authored (`docs/`) | Complete (current) |
| Two-machine spike (#3) | [Two-Mac relay checks](../architecture/design.md#two-mac-relay-validation) passed for bearer injection, authenticated peer ID, card rewriting and a live Paseo prompt; [Step 1D live two-Mac chaos](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17) passed Anchor/Cloudflare Tunnel separate-NAT (`44a2300`). Legacy [M0 separate-NAT Paseo/A2A run](../runbooks/m0.md) remains open. | M0 / Phase 1 |
| `@agentmesh/core` discovery (#2) | Unix socket and loopback mTLS implemented and tested with Seam 1 on macOS. Live Windows node and ACL checks pending. | M1 |
| Authenticated MCP inspection (#5) | Read-only node, project and workspace tools, live host settings, and lazy local Paseo access covered by both seams. Caller forwarding confirmed on two Macs via relay. | M1 |
| Paseo discovery and setup (#4, #6) | Discovery hook, tool, screen, host settings, Doctor and static service generator. Defaults are `mcp://paseo` and `a2a://paseo-a2a`. | M1 |
| Delegation and wakeups (#7–#10) | Atomic JSON task storage, MCP orchestration, permission forwarding, callbacks and A2A 1.0. Inbound A2A uses JSON-RPC. Outbound supports JSON-RPC and HTTP+JSON. | M1–M3 |
| Paseo integration (#11–#13) | Mesh tasks and notifications, native host pairing with explicit peer approval or trusted Tailscale roles. Web layouts checked at two widths. Relay pairing passed. The gateway wrap was removed under ADR-0010. Direct Tailscale pairing remains open. | M2 |
| Streaming, artifacts and security (#14–#15) | SSE and polling, bounded tracked-file patches, per-operation task credentials and structured audit events. Credential expiry limits access. Credential expiry does not stop an already running agent. | M3 |
| Distribution (#16) and acceptance (#17) | Standalone npm packaging, live delegation, permission denial, queued wakeups and external A2A passed. [Release checks](../architecture/design.md#two-mac-release-checks-for-17) remain incomplete. | Release |
| `@agentmesh/orca` (`trusted-worker` adapter) | Deferred to v2 | M4 |
| Delivery Anchor & autonomous failover ([ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)) | Phase 1 Delivery Anchor (`16` MCP tools), stock `v0.4.0` compat, Class A failover, and Class B guardrails live two-Mac verified across S1–S7 at `44a2300` ([evidence](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17)). | Phase 1 |
| Autonomous verification, bounded repair & Paseo Cockpit UI (`#82`–`#84`) | Confirmed design target (`ADR-0012` D1–D4, target `19` Anchor MCP tools); Step 2A (`#82`) in progress (`#83`, `#84` blocked); not yet implemented or live-verified. | Phase 2 |

### Post-release priorities

**Target and evidence.** The [redesign](../specs/mesh-team-redesign.md) brings the following workstreams into one product experience. The current plugin supports manual team creation and live inspection. The approved planning path and operator-confirmed recovery are separate. Stock Paseo still needs the source host to confirm retirement. Durable off-host coordination, automatic redistribution of active work and full handoffs across providers are not established by the existing checks.

**First increment (#25–#29).** Local builds expose host eligibility, recovery grants, the next team decision and affected tasks. Authorized operators can inspect a verified brief and saved Git tree with the worker offline. Uncaptured changes stay at risk. The [continuity checks](../architecture/design.md#first-redesign-increment) exercise independent worker isolation and exclusive coordinator ownership in host harnesses. The stock plugin retains operator confirmation and single-host coordination. [ADR-0005](../adr/0005-exclusive-coordinator-succession.md) records the prerequisites for future transfer. Live three-host failure testing and human visual review remain outstanding.

**Planning through results (#30–#39).** Local operator flows cover editable proposals, first-attempt approval, reviewed reassignment of unstarted work, worker recovery, lead change and a shared result in Teams and Overview. The [implementation notes](../architecture/design.md#planning-through-verified-results) describe the scope of manual checks, the operator identity boundary and recovery evidence. The three-host test (#40) remains blocked. No new execution, transfer or publication grants are implied.

These goals follow [release sign-off #17](https://github.com/yaurora/agentmesh/issues/17). The [live agent team graph](../specs/live-agent-team-graph.md) ([#18](https://github.com/yaurora/agentmesh/issues/18)) establishes shared task and attempt identities for [interrupted task recovery](../specs/interrupted-task-recovery.md) ([#19](https://github.com/yaurora/agentmesh/issues/19)). Two Macs verified approved dispatch, live progress events and operator-confirmed MCP recovery on the [original machine](../architecture/design.md#two-mac-team-and-recovery-checks) and a [replacement machine](../architecture/design.md#installed-plugin-and-live-portable-recovery) with real Codex processes and scripted model replies. The replacement waited for the source to reconnect and confirm retirement. [Paseo Web checks](../architecture/design.md#portable-recovery-and-team-display-checks) used a fixture subscription. Live mixed-provider execution, native visual sign-off and full acceptance remain open.

- **Recover interrupted work.** Continue a stopped task from its last verified checkpoint on the original machine or an authorized replacement. Show which work was saved and which steps still need verification. A disconnected worker may still be running. Prevent duplicate execution and preserve the original task history across recovery attempts.
- **Live agent team graph.** Show every participating machine and agent the viewer is authorized to see, including each agent's role, actual provider, delegated tasks and current progress. Show who delegated each task, where work is waiting and when progress was last confirmed. Keep interrupted tasks visible during recovery, including changes of worker.

### Distributed software delivery

After the team graph and recovery, a lead should be able to take an objective from planning through independent verification, human-approved release and learning. Local Paseo builds support approved dispatch, manual evidence, release previews and curated project lessons. Full independent verification, publication, deployment, incident and cost workflows still require host integrations. These post-release requirements leave the current release gate unchanged. See the [architecture and data flow](../architecture/design.md#43-distributed-software-delivery).

- **[Plan and staff a change](../specs/sdlc-planning-and-staffing.md).** Review requirements, affected repositories, ownership, placement constraints and budget before parallel execution. Block conflicting writes and unsupported assignments. Changes to scope require renewed approval.
- **[Verify acceptance](../specs/sdlc-quality-gates.md).** Trace every criterion to current evidence from authorized reviewers and test environments. Missing required evidence blocks delivery. Allow bounded repairs without weakening gates.
- **[Deliver and investigate](../specs/sdlc-delivery-and-incidents.md).** Integrate isolated changes in dependency order, verify the combined candidate and require distinct approvals for external writes. Track observed releases, pause promotion on regressions and reproduce incidents safely.
- **[Reuse knowledge and measure results](../specs/sdlc-engineering-memory.md).** Reuse approved, attributable project knowledge. Report delivery time, waits, acceptance, escaped defects, interventions, recovery, cost, rework and requirements coverage with explicit populations and gaps.

**End-to-end acceptance.** A lead can trace a requirement through two repositories, independent review, a failed and repaired check, the actual deployed artifact and a verified lesson. A missing mobile check prevents delivery. A changed candidate invalidates approval. Restarting after an uncertain write cannot repeat it. Operators with less access see only their authorized evidence and metrics.

---

## 3. Target Personas & Core User Journeys

### Personas

1. **Multi-Machine Solo Engineer:** Works on a MacBook, a Linux GPU/build workstation, and a cloud dev VM. Wants an agent on the laptop to discover which machine has the right repo/GPU/OS, delegate heavy builds or isolated feature work there, get woken up on completion, and optionally open the remote workspace natively in Paseo to inspect diffs.
**Target scope.** [Persistent agent teams](../specs/agent-teams.md) serve as the Plane 3 organization strategy across one owner's delivery network ([ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)). Paseo app introduction ([ADR-0009](../adr/0009-app-introduced-machines.md)) is retained as fast-path onboarding UX for Paseo hosts, while Plane 2 also admits the owner's non-Paseo headless, Linux, and GPU `acp://` workers and `a2a://` experts on `google/agentmesh`. Discovering or connecting other people's machines remains out of scope for that single-owner target.

2. **Platform / DevOps Team:** Splits developer laptops (no production credentials) from ops/staging boxes (read-only telemetry, staging deploy access, or isolated repos). Needs deny-by-default Datalog policies, OIDC identity, and bidirectional A2A 1.0 interop with external `a2a-serve` expert agents.
3. **Cross-IDE Builder (v2+):** Runs Paseo on some machines and Orca (or headless CLIs) on others, expecting them to participate in the same A2A 1.0 + MCP mesh.

### Core User Journeys

- **J5 — Monitor an existing project.** Open a project from Overview, inspect its milestones in Explorer and link existing evidence. Select only genuine gaps for team drafting. Review the diff and use Paseo chat for discussion.
- **J6 — Organize and observe a team.** Reuse a member profile, configure reporting relationships and inspect the current task and actual exchanges of a selected member.
- **J7 — Manage machines.** Discover and identify a node, give it a familiar name, connect it and assign approved resources. Inspect access before disconnecting or removing it.

**Target journey — from goal to verified result.** Describe a project outcome and constraints in Paseo chat or select missing deliverables in Explorer. Review the proposed team, machine choices, prerequisites and recovery gaps. Approve the scope once for eligible first attempts, then follow the work by role, machine or dependency. Intervene where authorization or judgment is required. Inspect one combined result with evidence and unresolved risks.

**Target journey — lose a machine.** The operator sees which tasks can continue, which work was saved elsewhere and which prerequisites are blocked. An authorized replacement can pick up verified work after safe transfer and confirmation. Losing the lead session requires a new brief. Losing the coordinating host additionally requires proof of exclusive succession. The operator never has to infer ownership from an offline icon.

The following platform journeys support those outcomes.

- **J1 — Zero-config peer discovery:** User installs the plugin on two Paseo daemons enrolled in the same `google/agentmesh` network. Without exchanging IPs or SSH keys, each Paseo daemon discovers the other peer, its labels (`os`, `arch`, `gpu`, `team`, `repos`), and its exposed `a2a://` and `mcp://` services.
  - **Acceptance on macOS, Linux and Windows:** A ready discovery result includes the local peer ID, discovered services and verified peer labels. The same label filters must work on every platform. When identity or label evidence cannot be verified, report an actionable setup or access error. A verified peer with no labels is a valid result.
- **J2 — Async cross-machine coding delegation with wakeup:** User tells a Claude Code or Codex agent on MacBook: *"Find a Linux peer with the `billing` repo, spin up a worktree off `origin/main`, run the integration suite, and fix any failures."* The local agent calls `mesh_discover_peers` → `mesh_spawn_task` → ends its turn. When the remote agent finishes (or hits a permission prompt), the remote plugin pushes an event back over the mesh and wakes the MacBook agent via Paseo's non-interrupting `queue` delivery.
- **J3 — External A2A 1.0 interoperability (bidirectional):**
  - *Outbound:* A Paseo agent discovers and delegates an incident query to a non-Paseo A2A 1.0 peer (such as an `a2a-serve` observability agent) using the exact same mesh tools.
  - *Inbound:* An external A2A client (`a2a` CLI, another Paseo node, or a future Orca node) fetches this Paseo node's rewritten A2A 1.0 Agent Card (`/mesh/<peer-id>/a2a/<name>/.well-known/agent-card.json`), submits a task, streams status/artifacts (Git branch, commit SHA, diff summary), and resolves `input-required` escalations.
- **J4 — Hybrid upgrade to native Paseo Connected Host:** While viewing a discovered Paseo peer in the Paseo Mesh UI, the user clicks **Pair Native Host**. The local plugin invokes a policy-gated pairing handshake over the mesh (requesting the remote peer's Tailscale endpoint or a fresh Paseo E2EE relay offer), registers it with `context.paseo.hosts.add(...)`, and immediately unlocks Paseo's native diff viewer, `<AgentChat>`, and terminal panes for that machine.
- **J5 — Retired by [ADR-0010](../adr/0010-machine-native-providers.md).** Trust-zone modes and LLM gateway wrapping were removed. Sessions run on each machine's own signed-in providers (FR-10.6).

---

## 4. Functional Requirements

### FR-1: Reusable Mesh Core (`@agentmesh/core`) & `HostRuntimeAdapter`
- **FR-1.1:** All `google/agentmesh` transport, discovery, A2A 1.0 protocol handling, MCP bridge logic, durable task correlation, and callback delivery MUST live in a host-agnostic TypeScript package (`packages/mesh-core`) with zero imports from `@getpaseo/plugin` or Orca APIs.
- **FR-1.2:** Host runtimes integrate exclusively through a minimal, strictly typed `HostRuntimeAdapter` contract covering: node metadata/projects, workspace/worktree creation, agent lifecycle (`spawn`, `send`, `status`, `activity`, `cancel`), event observation (turn settled, permission requested/resolved, agent closed), and optional native-host pairing capability.
- **FR-1.3:** Discovery follows [ADR-0004](../adr/0004-cross-platform-discovery.md) on every daemon platform. A query combines exact matches for all requested labels with an optional service type (`mcp`, `a2a`, `acp`, `inference` or `egress`). Egress discovery exposes a destination hostname and the provider's verified peer metadata. It grants no permission to call the destination. A successful empty result, an initial refresh in progress and a failed refresh must be distinguishable. A failed refresh clears all previously published peers.
- **Acceptance criteria:** `@agentmesh/core` passes unit and integration tests using an in-memory mock `HostRuntimeAdapter` with no Paseo daemon installed.

### FR-2: Bidirectional MCP Mesh Bridge (`mcp://<service>`)
- **FR-2.1 (Inbound):** Expose a loopback Streamable HTTP MCP server (declared statically in `agentmesh-node.yaml` with `target_auth_path`) offering mesh-safe tools for peer orchestration:
  - `mesh_node_info` (labels, supported providers/profiles, repo slugs, capabilities)
  - `mesh_list_projects`, `mesh_list_workspaces`, `mesh_create_workspace`
  - `mesh_spawn_agent`, `mesh_send_prompt`, `mesh_cancel_agent`
  - `mesh_get_task_status`, `mesh_get_task_activity`, `mesh_respond_permission`
  - `mesh_deliver_callback` (receives async completion/permission events from peers)
  - `mesh_request_host_pairing` (opt-in, policy-gated native host descriptor exchange)
- **FR-2.2 (Outbound):** Local agents can invoke both high-level orchestration tools (targeting other Paseo/Orca peers) and arbitrary third-party remote MCP servers published on `google/agentmesh` (via injected `agentmesh-node mcp-stdio` or `/mcp`).
- **Acceptance criteria:** Two enrolled nodes behind NATs can list each other's projects, create a remote git worktree, spawn an agent, and fetch its activity purely through `agentmesh-node`'s `/mesh/{peer-id}/mcp/{name}` proxy.

### FR-3: Bidirectional A2A 1.0 Interoperability (`a2a://<service>`)
- **FR-3.1 (Inbound):** Expose a spec-compliant **A2A 1.0** loopback HTTP server (declared as `type: a2a` in `agentmesh-node.yaml`) serving `/.well-known/agent-card.json` (with A2A 1.0 skills/modes compatible with `agentmesh-node`'s card rewriter), task submission, status polling, SSE streaming, cancellation, and structured artifacts (summary text, Git repo/branch/commit refs, diff stats).
- **FR-3.2 (State mapping):** Map coding-agent lifecycle states cleanly onto A2A 1.0 task states (`submitted`, `working`, `input-required` for pending tool permissions or agent questions, `completed`, `failed`, `canceled`).
- **FR-3.3 (Outbound):** Provide an A2A 1.0 client in `@agentmesh/core` so local Paseo agents can discover any peer advertising `type: a2a`, inspect its Agent Card, send tasks, stream or poll progress, and receive completion wakeups — whether the peer is another Paseo node, an `a2a-serve` expert, or a third-party A2A 1.0 agent.
- **Acceptance criteria:** `agentmesh-node` probes and advertises the Paseo node's A2A 1.0 Agent Card without validation errors; an external A2A 1.0 client can submit a task and receive a completed result + artifact; a Paseo agent can call an external A2A 1.0 peer end-to-end.

### FR-4: Async Delegation, Durable Task Correlation & Caller Wakeups
- **FR-4.1:** Delegating a task across the mesh MUST return immediately with a correlation handle (`{ meshTaskId, peerId, protocol: "mcp" | "a2a", remoteTaskId, remoteAgentId? }`), never blocking an MCP tool call for the duration of a multi-minute coding run.
- **FR-4.2:** Both caller and callee persist task correlations in a durable local store (surviving plugin reload or daemon restart). A confirmed refusal to start an agent leaves no active task. A retry with the same idempotency key reuses any workspace already created.
- **FR-4.3:** When a remote agent finishes, errors, closes unexpectedly, or blocks on a permission request, the callee sends a signed/authenticated callback to the caller's mesh endpoint (with exponential retry and fallback polling if the caller was temporarily offline).
- **FR-4.4:** Upon receiving a terminal or `input-required` update, the caller plugin wakes the originating Paseo agent via `paseo.agents.ref(callerAgentId).send(summary, { activeTurnBehavior: "queue" })` and optionally fires a Paseo user notification (`server.notifications.send(...)`, handling `sent`, `suppressed`, `deduplicated`, and `rate_limited` outcomes while staying within 1,024-byte `open`/`data` limits).
- **Acceptance criteria:** A delegated task that runs for 3+ minutes completes cleanly after the caller finishes its turn, wakes the caller without interrupting an active turn, and reconciles accurately if either daemon restarts mid-run. An A2A task awaiting input must reflect a decision made on the peer during disconnection without repeating the original prompt or permission wakeup.

### FR-5: Paseo Plugin Integration & Cross-Platform UI
- **FR-5.1 (`agent.open.before` injection):** On interactive opens attach mesh tools through Paseo when supported, including Pi's built-in Paseo MCP transport. Respect provider policy, disabled names and collisions. When prompt additions are supported, identify the Paseo tools and code-mode namespace; do not direct agents to the shell. Optional raw MCP requires an unwrapped launch, MCP server support and the plugin node's owner-only Unix socket. Never await writes to the opening agent inside the hook. Skip tool/MCP/prompt injection on history opens.
- **FR-5.2 (Retired by [ADR-0010](../adr/0010-machine-native-providers.md)):** The plugin returns no launch wrap and has no gateway or trust-zone settings. A settings migration drops the saved wrap toggle.
- **FR-5.3 (Cross-platform UI & Paseo UI kit):** Provide React Native UI compatible with Paseo Desktop, Web, iOS, and Android (no raw DOM outside `client/web.ts`, importing only host-provided client runtime modules, using `theme.colors.*` and `theme.fontSize` with numeric fallbacks, and using `@getpaseo/plugin/client/ui` primitives such as `SidebarRow`, `ComposerPill`, `Toggle`, `Settings*`, `Modal`, `ScrollView`, `FlatList`, `TextInput`, `copyText`, `useToast`, and feature-checked `AgentChat`):
  - **Machine discovery and trust (current; superseded by [ADR-0009](../adr/0009-app-introduced-machines.md) once delivered, where hosts in one app connect automatically with no trust step).** Show discovery candidates with a gently pulsing light that changes color and no connecting line. Use a dotted line for a reachable machine without an accepted connection and a solid line only for a connected pair with acceptance proven both ways. Label the state in text. Connecting needs no terminal or configuration after both machines join the mesh: one owner selects a machine, chooses **Connect** and a trust level (**Ask before each task** or **Run tasks without asking**), and the other owner accepts or declines from a notification. One level applies in both directions. Each owner shares projects per machine, so different pairs can share different projects. Projects with matching Git remotes are preselected on accept. Unaccepted callers reach nothing. At the unattended level, tasks in shared projects launch Codex Full Access without per-task prompts after fresh bilateral verification. Lowering the level, unsharing or disconnecting prevents new privileged launches. Native pairing stays separate ([ADR-0006](../adr/0006-consent-based-machine-connections.md)).
  - **Mesh navigation.** Overview surfaces connection health, approvals and blocked or interrupted assignments. Machines pulses discovered nodes awaiting connection, guides enrollment and discovery checks, lets users edit each node’s friendly name and shows its verified peer ID alongside the label, and offers optional native pairing once per machine. Teams remains reachable when discovery fails and supports an editable roster before saving, a live delegation tree with status filters, and separate task dispatch. Users can trace blocked work and inspect the same task by machine or prerequisite. Settings groups host access, agent defaults and advanced connection overrides.
  - **Sidebar item + Mesh Screen:** Live peer list (online/offline, peer ID, labels, advertised `mcp://` / `a2a://` / `acp://` / `inference://` / `egress://` services), active cross-machine tasks (inbound & outbound), and one-click **Pair Native Host** action.
  - **Workspace Panel / Composer Pill:** Shows active remote mesh tasks linked to the current workspace/agent and surfaces pending remote permission approvals across all Paseo permission kinds (`tool`, `plan`, `question`, `mode`, `other`).
  - **Settings interaction.** Use host-backed choices for providers, models and projects. Show discovered peers and verified roles, preserve previously saved entries, and edit recovery permissions as individual rules. Allow explicit tool names alongside suggestions from pending requests. Keep access opt-in and surface validation before saving.
  - **Settings Screen (`defineSettings` host scope):** Configure non-secret settings (`agentmesh.sock` / TCP endpoint, resolved `agentmesh-node` absolute path override, published service names, allowed repos/workspaces for inbound tasks, default provider/profile for inbound A2A tasks, and hybrid pairing policy: `off` | `manual-approval` | `tailscale-trusted-roles`). Keep secrets such as `bridge.token` strictly in `0600` daemon-local files outside `defineSettings`.
- **FR-5.4 (Headless daemon readiness & agent cancellation):** Support unattended headless Paseo daemons where no UI or lifecycle hook has fired yet by lazily connecting to the local Paseo daemon via `@getpaseo/client` until a host-injected `PaseoApi` is captured. Implement remote task cancellation cleanly via `paseo agent stop <agentId>` (with explicit optional archival via `agent.archive()`), since `PaseoAgentHandle` in `@getpaseo/client@0.21.3` does not expose `cancel()`.
- **FR-5.5 (Packaging & registry readiness):** Conform strictly to Paseo plugin layout (`paseo-plugin.json` with `requirements.paseo >=0.21.3`, `index.server.ts`, `index.client.tsx`, `client/`, `server/`, `shared/`, no root code modules, `OVERVIEW.md` free of install commands/marketing, English `media` screenshots) and ensure `@agentmesh/core` is packaged as a locked dependency (`npm-shrinkwrap.json` / `package-lock.json` + manifest `build`) or release-bundled into `server/` for standalone Git/npm/registry installation. For installation and reload evidence, compare the running build's source revision, package version and artifact digest with the intended candidate and record the daemon version. A running status or path alone cannot establish a match.
- **Acceptance criteria:** UI renders cleanly on desktop wide layout and compact mobile layout with zero React Native / DOM audit violations; `tsc --noEmit` (without DOM lib) passes; `paseo plugin install` reaches `running` on Paseo `>=0.21.3`.

### FR-6: Hybrid Native Paseo Host Pairing (Tailscale & Paseo Relay)
- **FR-6.1:** Native pairing MUST be opt-in and disabled by default (`pairing.mode: "off"`).
- **FR-6.2:** Unauthenticated Paseo relay offer URLs, daemon passwords, or tokens MUST NEVER be placed in `google/agentmesh` node labels or public service discovery descriptions.
- **FR-6.3:** When an operator triggers native pairing for a discovered Paseo peer (or policy allows it for specific verified mesh roles/claims), the local plugin calls the peer's policy-gated `mesh_request_host_pairing` endpoint. The remote plugin verifies caller identity/attenuation, obtains either:
  - its configured **Tailscale** direct address (e.g., `ws://100.x.y.z:6767` or SSH URI) when both peers share a tailnet, or
  - a fresh **Paseo E2EE relay pairing offer** (`paseo daemon pair --relay --json`) when Tailscale is unavailable and relay pairing is explicitly enabled.
- **FR-6.4:** The local plugin registers the host via `context.paseo.hosts.add({ connection, label, metadata: { "agentmesh.peerId": peerId }, sourceKey: "agentmesh:" + peerId })` and preserves identity pinning (`replaceIdentity` requires explicit approval of the exact pending offer and registration). Reject stale or replayed confirmations and disable a registration reporting an unexpected identity or an unverified replacement.
- **FR-6.5:** Once paired, agents and UI can inspect the remote peer natively (diffs, `<AgentChat>`, terminals, `paseo.hosts.client(serverId)`) while still using `google/agentmesh` for zero-trust discovery, non-Paseo A2A/MCP peers, and policy-scoped delegation.
- **Acceptance criteria:** Operator can promote a mesh-discovered Paseo peer to a native Connected Host in one click, verify pinned server identity, and revoke/disable native pairing independently of mesh membership.

### FR-7: Security, Policy & Trust Boundaries
- **FR-7.1 (Fail closed):** If `agentmesh-node` is unreachable, unready (`/readyz != 200`), or returns `401`/`403`, mesh tools MUST return structured errors and stop — never silently fall back to local execution or unauthenticated TCP.
- **FR-7.2 (Inbound scope containment):** Inbound mesh requests may only access explicitly allowlisted Paseo projects/directories and permitted providers/modes configured in plugin settings. Arbitrary filesystem `cwd` paths outside allowlisted projects MUST be rejected.
- **FR-7.3 (Permission governance):** Inbound tasks default to explicit human approval or configured Paseo `toolPolicy` allowlists — never auto-escalating to unrestricted execution unless explicitly configured for a specific mesh role/task policy.
- **FR-7.4 (Task-scoped Biscuits, M3):** Bind each delegated credential to the exact provider peer ID. A second provider offering the same service must reject it. Refuse dispatch if the issuer cannot confirm that binding. Support minting and validating short-lived task-attenuated Biscuits (`POST /oauth/token`, `require_task_scope`, `max_task_ttl`) so a delegated task cannot outlive its TTL or invoke unrelated mesh services.
  - The current implementation requests sealed credentials for each MCP task operation or A2A exchange, validates the returned TTL (1–300 seconds), and requests revocation on completion. A later operation can obtain a new credential. A task-wide lifetime limit remains a separate target.
- **FR-7.5 (Static service config alignment):** Generate and check the static MCP and A2A bridge declarations in `agentmesh-node.yaml`. Egress assignments belong to control-plane policy and must stay out of generated node configuration.

### FR-8: Setup, Config Generation & Diagnostics
- **FR-8.1:** Provide a guided setup/doctor command and Paseo Settings diagnostics panel that checks:
  - `agentmesh-node` binary presence and version
  - Local socket ownership or loopback mutual TLS and API token setup, including file permissions and certificate validity
  - `/healthz`, `/readyz`, `/mesh/identity` and evidence for discovered peers. An empty catalog is valid.
  - `agentmesh-node.yaml` validation (verifying `mcp://` and `a2a://` stanzas match the plugin's loopback listener and `target_auth_path`)
  - Paseo plugin version & `requirements.paseo` compatibility
  - Optional Tailscale / Paseo relay readiness for hybrid pairing.
- **FR-8.2:** Guide operators through installing and rotating node and client credentials. Keep keys and tokens outside Paseo settings, generated snippets, RPC responses and logs. Report the failed setup step and how to correct it.

### FR-9 — Teams and continuity across machines (post-release)

The [redesign acceptance criteria](../specs/mesh-team-redesign.md#acceptance-criteria) govern these requirements. The earlier specifications continue to govern their individual releases. Under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) (Phases 1–3 target; not yet implemented on `9237b84`), Plane 2's Always-On Delivery Anchor holds authoritative Goal/Run/Task/Attempt/Lease state and automates Class A failover without human stop confirmation (leaving `FR-9.2` operator-confirmed retirement as current `9237b84` behavior), while `FR-9.7` multi-writer team state scopes to optional Plane 3 team configuration and memory.

- **FR-9.1 — Plan and placement (AC1–AC3).** Support goal-driven planning through Paseo chat and retain manual assignment. Monitoring an existing project requires no goal. Explain eligible placements and missing capabilities. Re-evaluate unstarted work when membership changes. Verify current host admission and require review of changes outside approved scope.
- **FR-9.2 — Portable work (AC4–AC5).** Capture approved context and edits at safe milestones. Show the last independently verified copy, uncovered progress and transfer constraints. Never start another writer solely because contact was lost. Require explicit operator confirmation for each replacement.
- **FR-9.3 — Team continuity (AC6–AC7).** Preserve run and task identities through worker, lead and coordinator changes. A successor may direct work only with proven exclusive authority and reconciled outstanding claims. Keep unrelated authorized work moving within its existing limits.
- **FR-9.4 — Verified outcome (AC8–AC9).** Keep effects, dependencies, checks and decisions traceable across attempts. Surface blockers and recovery gaps on desktop and compact clients. Report evidence against the delivered revision. Keep external release approval independent.
- **FR-9.5 — Approved experience.** Follow the [interaction design](../specs/mesh-team-redesign.md#approved-interaction-design) across Overview, Teams, Machines and Settings. Follow FR-11 for surface placement. Keep planning, live inspection, recovery and results anchored to the same run. Apply the [ten review criteria](../specs/mesh-team-redesign.md#acceptance-criteria) to desktop and mobile, including authorized conversations, Git evidence, model routing and measured costs.
- **FR-9.6 — Cross-session coordination.** [Coordinate overlapping work](../specs/cross-session-coordination.md) across participating sessions, runs and machines. Require exclusive admission for incompatible writes and shared resources while allowing independent work. Preserve unresolved ownership across interruption, review changed scope and verify the combined revision. Identify unmanaged activity as observation only. [Implementation status](../specs/cross-session-coordination.md#implementation-status) distinguishes the opt-in plugin workflow from live host acceptance.
- **FR-9.7 — Distributed team state ([#42](https://github.com/yaurora/agentmesh/issues/42), AC10, target).** Let mesh machines record [team state](../specs/distributed-team-state.md) independently while the originating machine is offline. Sign each change by its author and verify it at every replica. Synchronize only between mesh machines within the scopes they hold. Preserve independent evidence and show competing assignment proposals as conflicts. Execution grants, reservations and run decisions stay with their authority ([ADR-0007](../adr/0007-distributed-team-state.md)). Removing a machine stops future exchange and quarantines its concurrent changes.
  - **Acceptance criteria:** The in-process harness passes the specification's partition, restart, duplicate, reordering, clock-skew, forged-author, partial-scope and removal scenarios with zero dispatches or ownership changes. Live three-host evidence remains part of #40.

### FR-10 — Persistent agent teams across one owner's machines (target; Plane 3 strategy)

The [agent teams specification](../specs/agent-teams.md) governs these requirements as the first **Plane 3 pluggable autonomous organization strategy** over Plane 2's delivery network ([ADR-0008](../adr/0008-persistent-agent-teams.md), [ADR-0009](../adr/0009-app-introduced-machines.md), [ADR-0010](../adr/0010-machine-native-providers.md), and [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)). Until delivered, the FR-5.3 machine trust flow describes current behavior on `9237b84`.

- **FR-10.1 — Mesh machines.** Hosts in one Paseo app that run Agent Mesh introduce each other automatically as a fast-path onboarding UX, exchanging identities but never daemon credentials. Under [ADR-0009](../adr/0009-app-introduced-machines.md) as amended by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) (Phases 1–3 target), app introduction is not an exclusive discovery wall: Plane 2 also admits non-Paseo `acp://` headless workers and `a2a://` experts on the owner's `google/agentmesh`. Removal is explicit.
  - **Hub-free collaboration (Superseded by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)).** [ADR-0011](../adr/0011-hub-free-paseo-collaboration.md) was rejected because closing the Paseo app halts delivery and app-only transport excludes non-Paseo headless/Linux/GPU machines. Plane 2 instead routes through the Always-On Delivery Anchor co-located with `agentmesh-one`.
- **FR-10.2 — Capabilities.** Each mesh machine declares providers, models, modes, tools, skills, hardware and bound repositories to the others, without local paths or credentials. Every dispatch re-checks the receiving machine.
- **FR-10.3 — Persistent teams.** A team outlives runs, can be assigned to several projects and holds members, the lead, report lines, process, tools, skills and memory as team state. A run pins the team revision it was approved with. Unset member settings come from the executing machine and are recorded per attempt.
  - Teams shows the reporting hierarchy, provides a reusable member library and shows live assignments and communication between members. See [Teams and members](../specs/agent-teams.md#teams-and-members) for the design target.
- **FR-10.4 — Members and placement.** A team member is one identity with many concurrent sessions across machines and providers. Each task runs in one session in its own worktree. Members pin machines or are placed by capability, never falling back to an ineligible machine.
- **FR-10.5 — Repositories and file exchange.** Identify projects by normalized Git remote, bind them per machine and send only repository-relative paths. Return code as verified Git bundles under a reserved ref namespace, exchange declared artifacts by digest and carry context as team state. Keep project instructions in the repository.
- **FR-10.6 — Machine-native providers.** Run sessions on each machine's own signed-in providers with no gateway wrap. Never send provider credentials across the mesh or substitute providers outside a member's allowed choices. Prefer reviewed automatic launch modes and use unattended modes only when a member allows them.
  - **Acceptance criteria:** Both test seams pass the specification's introduction, admission, placement, repository, transfer and launch scenarios. Two Macs in one app connect with no trust screen and complete a task across both with code returned as a bundle. Phone introduction and the three-host gate (#40) are recorded separately.

---

### FR-11 — Pulse Mesh

**Mandatory design alignment.** The [final design](../design/README.md) supersedes earlier navigation, first-goal and full-tab concepts. The implementation must match the approved layout, navigation, controls, visual states and interactions on wide and compact screens. Any unresolved mismatch blocks acceptance of the affected UI. [UI-01–09](../specs/acceptance.md#pulse-mesh) are required alongside existing safety and release gates.

- **FR-11.1 — Global navigation.** Open Overview first, followed by Teams, Machines and Settings. Reuse Paseo's host context. Show pending decisions and authorized project summaries, teams, activity and verified outcomes. Link directly to the affected project, task or decision. Hide irrelevant empty metrics. A project with no evidence cannot show complete backup or delivery.
- **FR-11.2 — Repository Delivery.** Use [Explorer](../specs/repository-delivery.md) to monitor the project standard, reconcile existing files and sections, trace requirements into implementation and tests, and flag affected dependencies. Let the owner select specialists to draft gaps or propose revisions. Separate reviewed documents, reported test outcomes and verified run evidence at the inspected revision. Use native files, changes and agent chat. Do not add a separate goal form, chat surface or main workspace Delivery tab.
- **FR-11.3 — Teams.** Provide team templates, the default org chart, reusable member profiles, live work and communication, and a task inspector. Keep reporting relationships, message traffic and access rights distinct.
- **FR-11.4 — Machines.** Centralize discovery, connection, disconnection, removal, friendly names, approved project and skill assignment in the mesh map. Pulse available unconnected nodes only. Preserve verified identity, existing admission policy and motion accessibility.
- **FR-11.5 — Settings and presentation.** Show only agent defaults, tool request policy and notifications initially. Keep advanced configuration collapsed and dangerous actions opt-in. Preserve selection and access boundaries across wide and compact layouts, themes, keyboard, touch and larger text.

## 5. Non-Functional Requirements

- **Disconnect & restart resilience:** Long-running coding agents on remote nodes must continue executing even if the caller laptop sleeps or drops off the mesh; task status and outputs reconcile on reconnect.
- **Latency budgets:** `agent.open.before` hooks MUST complete well under Paseo's 30 s waiting-hook timeout (target `< 250 ms` p95 by caching node readiness/peer snapshots in memory rather than blocking launch on network discovery).
- **Observability:** Structured logs (redacting all bearer tokens, Biscuits, and Paseo pairing offers) plus clear per-task audit trail recording caller `peerId`, OIDC/role identity claims, target workspace, and outcome.
- **Portability:** Daemon server code provides the same discovery capabilities on macOS, Linux and Windows. The core owns platform-specific transport and authentication. Client UI runs on Paseo Desktop, Web, iOS, and Android.

---

## 6. Explicit Non-Goals (v1)

- **Not replacing `google/agentmesh`:** We do not implement a custom WireGuard/libp2p transport, router, or control plane.
- **Not real-time filesystem synchronization:** Uncommitted local working trees are not live-synced across machines; cross-machine code exchange uses Git branches/PRs, off-device milestone refs (`refs/agentmesh/<run>/<task>/<attempt>`), or diff/patch/chunked artifacts.
- **Not patching Paseo or Orca core:** v1 ships strictly as an installable plugin using documented public SDKs and hooks. The only planned exception is the shared app registry for [introducing machines](../adr/0009-app-introduced-machines.md), which depends on undocumented app behavior and has a fallback that uses supported APIs. We change our design rather than request upstream Paseo features; native UI streaming over `agentmesh` (without Tailscale/relay) is out of scope unless Paseo/Orca expose pluggable host transports upstream.
- **Not connecting other people's machines:** Single-owner agent delivery networks span the owner's machines on `google/agentmesh` (both Paseo app-introduced hosts and the owner's non-Paseo `acp://` workers and `a2a://` experts per [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)). Discovering or connecting cross-owner/public machines is out of scope for v1.
- **Not shipping Orca plugin in v1:** `@agentmesh/core` designs for Orca's `HostRuntimeAdapter` seam upfront, but `@agentmesh/orca` implementation is deferred to M4.

---

## 7. Phased Delivery Milestones

The [redesign delivery order](../specs/mesh-team-redesign.md#delivery-order-and-decision-boundaries) is a post-release track. It leaves M0–M4 and #17 intact. Track first-dispatch approval, verified off-machine recovery, lead replacement and coordinator succession as distinct acceptance results.

| Milestone | Scope | Exit Criteria |
| :--- | :--- | :--- |
| **M0 — Zero-Code Validation** | Install `agentmesh-node` + `agentmesh-one` across 2 machines; expose Paseo's authenticated built-in MCP route (`/mcp/agents` on 0.21.3) in `agentmesh-node.yaml`; connect `agentmesh-node mcp-stdio`. | Agent on Machine A lists workspaces and runs a prompt on Machine B over `google/agentmesh`; exact latency/auth constraints recorded. |
| **M1 — Mesh Core + Paseo Async Bridge** | Build `packages/mesh-core` (`AgentMeshClient`, `HostRuntimeAdapter`, loopback MCP + A2A 1.0 server, durable task store, callback engine) and `packages/paseo-plugin` server hooks (`agent.open.before`, lifecycle hooks, `defineAgentTool`). | Two Paseo nodes discover each other, spawn remote worktree agents asynchronously, wake caller on completion, and pass external A2A 1.0 smoke test. |
| **M2 — Paseo Mesh UI & Hybrid Pairing** | Build React Native Mesh screen, sidebar row, workspace panel, settings/doctor screen; implement policy-gated `mesh_request_host_pairing` + `paseo.hosts.add`. | Full Desktop + compact/mobile UI passes audit; 1-click native host promotion works over Tailscale and Paseo E2EE relay. |
| **M3 — Security Hardening & Streaming** | Task-attenuated Biscuit minting/revocation (`POST /oauth/token`, `POST /oauth/revoke`), A2A 1.0 SSE streaming + Git diff artifacts, permission-prompt round-trip forwarding, crash/reconnect chaos tests. | Penetration/failure checklist passes; remote permission approvals round-trip cleanly; reconnect reconciles orphaned tasks. |
| **M4 — Orca Adapter (v2)** | Implement `packages/orca-plugin` (`trusted-worker` + TSX panel) on top of `@agentmesh/core`, documenting any CLI fallback for Orca orchestration features absent from Host API v1.10. | Paseo node and Orca node delegate A2A 1.0 / MCP tasks bidirectionally over the same `google/agentmesh`. |

### Target Delivery Phases (Phase 0–3 under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md))

*Phase 1 (`16` Anchor tools) is implemented and live two-Mac Step 1D verified across S1–S7 at `44a2300` ([evidence](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17)). Phase 2 (`#82`–`#84`, D1–D4) is a confirmed design target with Step 2A (`#82`) in progress (not yet implemented or live-verified); Phase 3 remains target scope. Historical `M0`–`M4` and `#17` release criteria remain intact above.*

| Phase | Scope | Target Exit Criteria |
| :--- | :--- | :--- |
| **Phase 0 — Architecture Calibration** | Canonical docs, ADRs (`0005`, `0007`–`0009`, `0011`, `0012`), PRD, design, and acceptance gates aligned to Three-Plane Delivery Anchor architecture on clean `9237b84`. | Docs synced cleanly; `PL-02` acceptance harness passes; zero unverified Phase 1–3 code claims. |
| **Phase 1 — Delivery Anchor Kernel & Stock `v0.4.0` Compat** | Always-On Delivery Anchor (`16` MCP tools) co-located with `agentmesh-one`, authoritative Goal/Run/Task/Attempt state, monotonic fencing epochs, heartbeat leases, off-device `refs/agentmesh/<run>/<task>/<attempt>`, `<512 KiB` SHA-256 chunks, durable `(sender, requestId)` dedup, and stock `v0.4.0` (`X-Peer-Id` + Anchor-signed tokens) compatibility. | **Live-verified (`44a2300`, Step 1D S1–S7):** Stock `google/agentmesh` `v0.4.0` nodes execute anchored tasks without custom Go patches; chunked transfers, Class A failover, and Class B guardrails pass across separate NATs. |
| **Phase 2 — Autonomous Verification, Bounded Repair & Cockpit UI (`#82`–`#84`, Step 2A in progress)** | **Step 2A (`#82`):** `19`-tool Anchor state machine (`+anchor_claim_verification`, `+anchor_submit_verdict`, `+anchor_list_workers`), `LeaseToken.role` (`execution \| verification`), `verifying` lease watchdog, D2 `prefer_different_peer` (`same_peer_fresh_worktree` / `strict_different_peer`), D3 `maxRepairRounds = 2` (`(maxRepairRounds + 1) * maxAttempts` + `maxWallClockMs`), and 5-kind `anchor_resolve_escalation`. **Step 2B (`#83`, blocked by `#82`):** Paseo Bridge `hybrid` isolated-worktree `argv` verifier (`shell: false`, hooks disabled, optional agent review; `command_only`/`agent_only`) + Cockpit evidence/worker RPCs. **Step 2C (`#84`, blocked by `#83`):** Paseo Overview as default with project delivery in Explorer (FR-11), `{ goalId, escalationId }` deep links, 5-kind exception inbox, and `settings.tsx` Anchor config/identity card. | Independent verifier favors a different peer (`same_peer_fresh_worktree` marked when sole worker), runs clean isolated checks without shell injection/hooks, drives bounded repair (`<= 2` rounds), resolves all 5 escalation kinds, and passes Seam 1/2 + live multi-Mac Cockpit verification. *(Target; not yet implemented or live-verified.)* |
| **Phase 3 — Pluggable Plane 3 Teams & Multi-Node Admission** | Pluggable Persistent Agent Teams ([ADR-0008](../adr/0008-persistent-agent-teams.md)) over Plane 2 kernel, non-Paseo `acp://`/`a2a://` worker admission, Class B `egress://` policy hardening, and live multi-machine power-loss/partition acceptance. | Multi-machine live failover passes across Paseo, headless Linux/GPU `acp://`, and `a2a://` peers; partitioned workers cannot mutate Class B `egress://` targets. *(Target; not yet implemented.)* |

---

## 8. Open Questions & Key Risks

1. **A2A 1.0 callback vs. SSE + polling trade-off:** `agentmesh-node`'s `/mesh/{peer-id}/a2a/{name}/` proxies HTTP requests cleanly, but caller laptops behind sleep/NAT can miss push callbacks. *Planned mitigation:* Dual strategy — best-effort push callback for instant wakeup + bounded backoff reconciliation polling on reconnect.
2. **Paseo MCP Server vs. Plugin Loopback Server:** Paseo 0.21.3 exposes an authenticated `/mcp/agents` route, which lacks custom callback tools (`mesh_deliver_callback`) and A2A 1.0 endpoints. *Decision recorded in ADR-0002:* Run a dedicated plugin-owned loopback server for both `mcp://` and `a2a://` backed by `context.paseo`, while documenting the built-in route for M0.
3. **Caller identity forwarding in `agentmesh-node`:** The [M0 run](../architecture/design.md#two-mac-relay-validation) confirmed authenticated peer ID forwarding under bootstrap enrollment. OIDC subject and label header semantics remain unverified.
