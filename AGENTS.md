# AGENTS.md — `agentmesh`

Pure Paseo full-mesh topology verifier, live project/capability inspector, deterministic task router, and zero-friction guarded task dispatcher (`@agentmesh/core` + `@agentmesh/paseo` `0.5.1`), following [ADR-0018](docs/adr/0018-pure-paseo-full-mesh.md), [Deterministic Task Routing Spec](docs/specs/deterministic-task-routing.md), and [Automatic Task Dispatch Spec](docs/specs/automatic-task-dispatch.md).

**Current state (branch `rescue/paseo-mesh-slim`):** Legacy Google AgentMesh, Delivery Anchor, Raft experiments, Teams, and SDLC Cockpit were removed from active source and preserved in Git tag `archive/pre-rescue-0.1.7` (`c72851a`). The plugin now focuses solely on reading each daemon's `hosts.list()`, verifying peer identities, computing the directed N x N link matrix and single points of failure (cut vertices), inspecting ready providers/models/modes/project counts, and exposing `mesh_discover_peers` (`{}`). Live multi-host verification across all four physical machines and refreshing `assets/` screenshots remain open.

## Repository map

- `README.md` — Project overview, full-mesh pairing steps, and local commands.
- `docs/adr/0018-pure-paseo-full-mesh.md` — Active Route A architecture decision (earlier ADRs `0001`–`0017` kept as history).
- `docs/specs/deterministic-task-routing.md` — Active `0.5.0` deterministic read-only task routing specification and acceptance criteria.
- `docs/specs/automatic-task-dispatch.md` — Active `0.5.1` automatic dispatch (`targetServerId: "auto"`) specification with serialized live load re-check and acceptance criteria.
- `docs/specs/paseo-native-mesh.md` — Historical Paseo Native spec (note: Route A supersedes optional Google/team sections).
- `packages/mesh-core/src/` — `@agentmesh/core` (`paseo-nodes.ts`, `topology.ts`, `dispatch.ts`, `routing.ts`, `index.ts`): host-agnostic node merge, leak-proof route classification (`tailscale`/`direct`/`relay`/`unknown`), directed N x N topology / SPOF analyzer, live project matching, idempotent dispatch planning/receipt resolution, and deterministic read-only task routing (`planRoute`).
- `packages/mesh-core/test/` — Unit tests (`topology.test.ts`, `dispatch.test.ts`, `routing.test.ts`).
- `packages/paseo-plugin/` — `@agentmesh/paseo` (`0.5.1`):
  - `index.server.ts` — Registers `mesh.paseo-nodes`, `mesh.inspect-host`, `mesh.fleet-live`, `mesh.agent-stream`, `mesh.node-tags`, `mesh.routing-policy`, `mesh.plan-route`, `mesh.status`, `mesh.peers`, `mesh.repos`, `mesh.project-block`, `mesh.dispatch`, `mesh.dispatch-receipts`, `mesh.task-status`, `mesh_discover_peers`, `mesh_list_repos`, `mesh_plan_task`, `mesh_dispatch_task`, `mesh_task_status`, and `agent.open.before`.
  - `index.client.tsx` — Registers `mesh` Spatial Canvas screen (`Canvas | Projects`, retired `Matrix` & static `Settings` tabs) and sidebar item.
  - `shared/` — Zod wire contracts (`paseo-nodes.ts`, `discovery.ts`, `paseo-capabilities.ts`, `repos.ts`, `routing.ts`) plus client-side merge/topology helpers.
  - `server/` — `paseo-nodes.ts` (single-handle remote `hosts.list()` identity check + link extraction + capability/project inspection + on-demand `inspectHost` with 5s timeout), `live.ts` (`mesh.fleet-live` and `mesh.agent-stream` push subscriptions with sanitized timeline summaries and abort cleanup), `routing.ts` (coordinator-local `v2` host policy store under `plugins/agentmesh-v2/routing.json` with `v1` tag lift, live load observer with `hasMore` fail-closed guard, `mesh.routing-policy`, and `mesh.plan-route`), `blocks.ts` (optional default-allow denylist under `plugins/agentmesh-v2/blocks.json`), `dispatch.ts` (serialized cross-host idempotent dispatcher supporting explicit `serverId` and `targetServerId: "auto"` with single-handle live load re-check + live `mesh_task_status` outcome/reconciliation).
  - `client/` — `mesh-screen.tsx` (2-tab Spatial Canvas shell + `+ Pair host`), `mesh-graph.tsx` (asymmetric constellation with curved pure-RN Bézier arcs, readiness rings, live tickers), `machine-inspector.tsx` (slide-over `Live | Routes | Config` with coordinator-local Host Routing Policy controls + link inspector), `fleet-drawer.tsx` (fleet-wide live activity), `modals.tsx` (`PairHostPopover`, `QuickDispatchModal` with lean `✦ Recommend` route preview + collapsible `Why?`, copyable CLI `NewProjectModal`), `repos.tsx` (searchable `Projects × Hosts` dot-matrix), `app-nodes.ts`, `names.tsx` (`paseo-machine-names`), `pulse.tsx`.
- `test/paseo/` — Seam 2 harnesses (`host.mjs`, `client-host.mjs`), `paseo-nodes.test.mjs`, `dispatch.test.mjs`, and `routing.test.mjs`.
- `scripts/` — Boundary checks (`check-core-imports.mjs`, `check-imports.mjs`, `check-paseo.mjs`) and standalone packager/release checks (`package-paseo.mjs`, `paseo-build.mjs`, `verify-paseo.mjs`, `check-paseo-release.sh`, `check-paseo-git.mjs`).

## Commands

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run package:paseo -- /absolute/path/to/empty-candidate
```

## Rules

- **No fake mesh claims:** Never treat App-only visibility as a daemon link or override daemon status with App status. Mark unreadable remote directories `unknown`, never `missing` or `online`.
- **No secret leakage:** Never expose `targetDescription`, IPs, raw URLs, tokens, or raw error messages over RPC or UI. Only emit coarse `routeKind` (`tailscale`, `direct`, `relay`, `unknown`).
- **Preserve legacy user data:** Never read, migrate, or delete old files under `~/.paseo/plugins/agentmesh/` or old `mesh.json` settings. Store new v0.2 registry/receipt state strictly under `~/.paseo/plugins/agentmesh-v2/`.
- **Be honest about the trust boundary:** Optional per-project/host `Block` entries are default-allow dispatch guardrails (`host-level-guardrail`), not hard isolation against peers holding Paseo `workspace.write`.
- **Core & UI isolation:** `packages/mesh-core` stays host-agnostic. `packages/paseo-plugin/client` uses React Native primitives and Paseo theme tokens only (no DOM outside `client/web.ts`).
- **Check before merging:** Pushing `main` triggers `.github/workflows/publish-paseo.yml`. Do not merge or publish without explicit approval.
