# AGENTS.md — `agentmesh`

Zero-trust multi-machine agent orchestration plugin for Paseo (with a reusable mesh core for future Orca/CLI adapters), built on `google/agentmesh` with bidirectional A2A 1.0 + MCP and hybrid native Paseo host pairing.

**Current state:** Core and Paseo implementations cover #2 and #4–#16 locally. The [distributed delivery implementation](docs/architecture/design.md#43-distributed-software-delivery) covers parts of #18–#23 in local harnesses. The [first redesign increment](docs/architecture/design.md#first-redesign-increment) and [run continuity work](docs/architecture/design.md#planning-through-verified-results) cover #25–#39 locally with the host limits documented there. The [implementation gap analysis](docs/architecture/implementation-gaps.md) distinguishes local components for #42 and #43 / #44–#54 from end-to-end integrations. Saved-team dispatch, replica synchronization and bundle delivery are not fully wired into Paseo at `0d319bc`; live two-Mac acceptance (#55) and three-host acceptance (#40) remain open. Independent isolation and coordinator succession are harness evidence only. The [#41 coordination harness](docs/specs/cross-session-coordination.md#implementation-status) covers participating writers with an explicit authority. Keep host integration gaps separate from release evidence. [Two-Mac relay validation](docs/architecture/design.md#two-mac-relay-validation) confirmed caller identity, bearer forwarding and the Paseo MCP round trip on a shared LAN. See [#17 release evidence](docs/architecture/design.md#two-mac-release-checks-for-17) for live delegation and relay pairing. Separate-NAT testing (#3), live Windows ACLs, direct Tailscale pairing and human visual sign-off remain open. Keep execution and pairing unpublished until the deployment gate is satisfied. Update this map when adding packages or canonical docs.

## Repository map

- `README.md` — Project overview and documentation index.
- `docs/product/prd.md` — Canonical product requirements, acceptance criteria, non-goals, and milestones.
- `docs/specs/` — [Product acceptance](docs/specs/acceptance.md) maps the PRD and numbered stories to the [BDD features](docs/specs/bdd/). Keep criterion IDs and scenario tags aligned; definitions are not live evidence. `npm run acceptance -- PL-02:core PL-02:paseo` runs the simulated discovery bindings in `test/acceptance/`. [Persistent agent teams](docs/specs/agent-teams.md) specifies teams, mesh machines, placement, repositories, file exchange and machine-native providers under ADR-0008 to ADR-0010. [Distributed team state](docs/specs/distributed-team-state.md) (#42) specifies independent writes and reconciliation under ADR-0007. The [Agent Mesh redesign](docs/specs/mesh-team-redesign.md) defines the post-release product target and continuity acceptance criteria. [Cross-session coordination](docs/specs/cross-session-coordination.md) covers ownership across independent runs and participating sessions. Existing specifications cover the [live agent team graph](docs/specs/live-agent-team-graph.md) (#18) and [interrupted task recovery](docs/specs/interrupted-task-recovery.md) (#19). The [distributed SDLC design](docs/architecture/design.md#43-distributed-software-delivery) links the subsequent specifications for planning, verification, delivery and engineering memory. Keep these in sync with their GitHub issues.
- `docs/architecture/design.md` — System architecture, wire contracts, Paseo/Orca boundaries, security & failure modes.
- `docs/architecture/agentmesh-capabilities.md` — Upstream capability map, current plugin coverage and exploratory integration priorities.
- `docs/adr/` — Architecture Decision Records (`0001`–`0011`). [ADR-0011](docs/adr/0011-hub-free-paseo-collaboration.md) proposes hub-free collaboration through an open Paseo app; live feasibility is unverified. [ADR-0008](docs/adr/0008-persistent-agent-teams.md) makes teams persistent across machines and projects. [ADR-0009](docs/adr/0009-app-introduced-machines.md) makes adding a host to the Paseo app the only trust decision. [ADR-0010](docs/adr/0010-machine-native-providers.md) runs agents on each machine's own providers without the LLM gateway. [ADR-0007](docs/adr/0007-distributed-team-state.md) separates distributed team writes from protected execution decisions. [ADR-0006](docs/adr/0006-consent-based-machine-connections.md) defines the legacy machine connections and per-machine project sharing, superseded by ADR-0009 during migration. [ADR-0005](docs/adr/0005-exclusive-coordinator-succession.md) defines exclusive coordinator succession and its deployment prerequisites. [ADR-0004](docs/adr/0004-cross-platform-discovery.md) governs cross-platform discovery and the #2, #4 and #6 boundaries.
- `docs/design/pulse-mesh.pen` — Editable 14-screen Pulse Mesh UI design system (`pen.dev` v2.21, Desktop + Mobile + Dark/Light tokens).
- `GLOSSARY.md` — Canonical domain terms for mesh machines, teams, team members, sessions, repositories, team state and execution authority.
- `docs/runbooks/m0.md` — Two-machine #3 validation and evidence collection using `scripts/m0.mjs` and its local contract tests in `test/m0.test.mjs`.
- `docs/agents/` — Engineering skill configuration (GitHub issue tracker, triage labels, domain doc rules).

## Workspace layout

- `packages/mesh-core/src/` — `@agentmesh/core` public exports in `index.ts`, discovery and transport in `client/`, host capability contract in `adapter/`. See `config/` for node configuration, `client/credentials.ts` for task credentials, `mcp/` (`machines.ts` for ADR-0009 app-introduced mesh machines, `links.ts` for legacy migration, `access.ts` for admission) and `a2a/` for protocol bridges, and `tasks/` for persistence, team runs, checkpoint recovery, coordination, durable Ed25519-signed team-state replication (`team-state.ts`), Git bundle & SHA-256 artifact transfer (`transfer.ts`) and audit. `tasks/outputs.ts` verifies component dependencies. `tasks/replica.ts` models an independent management service outside the plugin. `delivery/` owns capability manifests & repository binding (`manifest.ts`), persistent teams, project instructions & ranked placement (`teams.ts`), placement, admission, cross-session ownership (`coordination.ts` and `scope.ts`), quality, release, knowledge and outcomes.
- `packages/mesh-core/test/` — Seam 1 in-process node and in-memory host (`seam.ts`) plus discovery, task, pairing and protocol contract tests.
- `packages/paseo-plugin/` — Private `@agentmesh/paseo` workspace. `index.server.ts` registers the bridge, settings, hooks, tools, RPCs and subscriptions. `index.client.tsx` contributes the Mesh screen, sidebar, workspace panel, composer, settings and notification handling. The team views start in `client/teams.tsx`. The discovery map in `client/machine-map.tsx` opens the peer inspector in `client/machines.tsx`. Connect, Accept and sharing controls in `client/trust.tsx` call `server/trust.ts`, which uses the relationship protocol in `packages/mesh-core/src/mcp/links.ts`. Bridge admission per caller is in `packages/mesh-core/src/mcp/access.ts`. The worker adapter in `server/runtime.ts` enforces unattended launch consent. See `client/conversation.tsx` and `client/routing.tsx` for attempt inspection and `client/changes.tsx` for candidate diffs. `server/events.ts` publishes snapshots and handles plan review. Goal proposals start in `server/proposal.ts`, recovery and lead changes in `server/recovery.ts` and `server/lead.ts`, and acceptance in `server/quality.ts` and `client/result.tsx`. Keep platform code in `client/` or `server/` and RPC schemas in `shared/`.
- `test/paseo/` — Seam 2 SDK host, live settings, headless inspection, discovery and client rendering tests and negative import/DOM checks. Build the core before running individual test files. `test/paseo/hf01/` is the non-shipping two-installation challenge probe for #59; its simulated test is not the real two-Mac gate.
- `scripts/check-core-imports.mjs` and `scripts/check-paseo.mjs` — Build and typecheck enforce core isolation, plugin runtime boundaries and the client DOM audit. Only core tests can import `node-forge` for temporary TLS certificates.
- `patches/agentmesh-node-peer-binding.patch` — Companion change for the pinned Go node. See the [build and compatibility notes](docs/architecture/design.md#peer-bound-task-credentials). Never retry with a service-only credential.
- `patches/agentmesh-node-codex-routing.patch` — Required for wrapped Codex sessions. See [routing evidence](docs/architecture/design.md#codex-gateway-routing) and the pinned build steps above.
- `scripts/package-paseo.mjs` — `npm run package:paseo` stages the standalone plugin in `dist/paseo/` with a bundled server and npm shrinkwrap. Use an empty alternative output directory for testing and `scripts/verify-paseo.mjs` to check the running build.
- `packages/orca-plugin/` — *(planned v2+)* Orca `trusted-worker` + panel adapter over `mesh-core`.

From the root run `npm ci --ignore-scripts`, `npm run typecheck`, then `npm test` (includes build). No running daemon is required.

## Engineering rules

- **Harnesses:** Configured for Antigravity and Codex (both read `AGENTS.md` natively).
- **Spec & doc sync:** When requirements, protocol contracts, or architectural boundaries change, update `docs/product/prd.md`, `docs/architecture/design.md`, and relevant `docs/adr/` entries in the same change.
- **No silent fallbacks:** Auth, policy, peer-identity, and `agentmesh-node` connectivity failures must fail closed and surface actionable diagnostics. Never broadcast unauthenticated Paseo pairing URLs or tokens in mesh discovery metadata.
- **Keep `mesh-core` host-agnostic:** Never import `@getpaseo/plugin` or Orca APIs inside `packages/mesh-core/`.
- **Paseo UI portability:** When implementing `packages/paseo-plugin/client/`, use React Native primitives and Paseo theme tokens only (no DOM/HTML outside `client/web.ts`) so Desktop, Web, iOS, and Android all run cleanly.
- **Design within installed capabilities:** Do not request features from Paseo or Google AgentMesh. If the installed versions cannot support a design, change the design. Document any reliance on undocumented behavior together with its supported fallback.
- **Verify against upstream docs:** Confirm `google/agentmesh` (`agentmesh-node` HTTP/MCP/A2A routes) and Paseo plugin SDK (`requirements.paseo`) behavior against installed versions before changing integration code.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues (`yaurora/agentmesh`, via `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.
