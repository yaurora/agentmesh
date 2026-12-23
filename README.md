# Agent Mesh (`agentmesh`)

Pure Paseo full-mesh topology verifier, live project/capability inspector, deterministic task router, and zero-friction guarded task dispatcher (`@agentmesh/paseo` `0.5.1`), defined in [ADR-0018](docs/adr/0018-pure-paseo-full-mesh.md), [Deterministic Task Routing Spec](docs/specs/deterministic-task-routing.md), and [Automatic Task Dispatch Spec](docs/specs/automatic-task-dispatch.md).

Earlier Google AgentMesh bridge, Delivery Anchor, Raft experiments, Agent Team orchestration, and SDLC Cockpit code were removed from active source and preserved in Git tag `archive/pre-rescue-0.1.7` (`c72851a`). Existing legacy files on disk under `~/.paseo/plugins/agentmesh/` are left untouched.

## What it does

- Reads the selected daemon's saved Connected Hosts (`hosts.list()`).
- Opens one scoped client per online daemon-linked peer, verifies `self.serverId` matches the expected peer, reads that peer's `hosts.list()`, and optionally inspects ready providers, selectable models, modes, and project counts within one 5-second timeout.
- Builds the real directed N x N link matrix (`from -> to`) with safe route classification (`tailscale`, `direct`, `relay`, `unknown`) — never returning raw URLs, IPs, or credentials.
- Flags single points of failure (cut vertices whose loss disconnects surviving peers), missing links, inactive links, asymmetric links, unverified directories, and App-only hosts that have no background daemon link.
- Exposes `mesh_plan_task` (read-only deterministic task router returning `stay_in_session` / `dispatch` / `blocked` with full per-host disqualification codes), `mesh_discover_peers` (`{}` or `{ includeCapabilities: true }`, with per-host role `tags`), `mesh_list_repos` (`{}`), `mesh_dispatch_task`, and `mesh_task_status` (`{ idempotencyKey }`) so coding agents see capabilities, guardrails, live load, live status, outcome excerpts, orphan reconciliation, and exact `safeToRedistribute` guidance.
- Auto-discovers live Paseo projects (`target.projects.list()`) across online hosts — zero manual repo registration, path typing, or opt-in allow clicks.
- Dispatches tasks with `mesh_dispatch_task({ targetServerId, project, prompt })` — accepting either a concrete `serverId` or `targetServerId: "auto"` (with optional `routing` constraints) for atomic deterministic selection + serialized live load re-check before workspace creation — and monitors live status/outcome/reconciliation via `mesh_task_status({ idempotencyKey })`.
- **Trust & sync boundaries:** Default-allow with an optional per-project/host **Block** denylist under `~/.paseo/plugins/agentmesh-v2/blocks.json` (`host-level-guardrail`, not hard isolation against Paseo `workspace.write`) and coordinator-local host routing policy (`role`, `os`, `arch`, `maxConcurrent`, `drain`, `tags`) under `~/.paseo/plugins/agentmesh-v2/routing.json` (`coordinator-local-policy`, not fleet-replicated).
- Provides a 2-tab Spatial Canvas UI (**Canvas** and **Projects** — retired the redundant `Matrix` view and static `Settings` tab): asymmetric constellation with curved routes and live work tickers, `+ Pair host` popover, slide-over `Live | Routes | Config` inspector with coordinator-local Host Routing Policy controls backed by `mesh.fleet-live` / `mesh.agent-stream` push subscriptions, fleet-wide live activity drawer, `Quick Dispatch` modal with lean `✦ Recommend` route preview + collapsible `Why?`, searchable **Projects × Hosts** dot-matrix, and copyable CLI **+ New project** (`paseo project create` / `paseo clone` — `PaseoApi.projects` exposes `list()` / `subscribe()` only).

## Full-mesh pairing (eliminating single points of failure)

Paseo plugins cannot export daemon credentials or auto-pair daemons. To ensure losing any single machine (including your laptop) keeps the remaining machines connected, link every pair once on the daemon layer — preferring Tailscale addresses over relay:

```sh
# 1. On the target machine
paseo pair

# 2. On the source machine
paseo host add <url-or-tailscale-address> --label "<name>"

# 3. Inspect saved links on the selected daemon
paseo host ls --json
```

For 4 machines, that is 6 unordered pairs (12 directed links). Open **Agent Mesh → Machines** to confirm the verdict reads **Full mesh** (or **Redundant (no SPOF)**) with zero single points of failure.

## Local development

Requires Node.js 22.18+ and npm:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run package:paseo -- /absolute/path/to/empty-candidate
```

Pushing to `main` triggers `.github/workflows/publish-paseo.yml`, which runs typecheck, tests, and isolated Git install/upgrade checks before updating `paseo-plugin`.

## Install in Paseo

In Paseo 0.21.3+, enable plugins and install `https://github.com/yaurora/agentmesh.git`, or run:

```sh
paseo plugin install https://github.com/yaurora/agentmesh.git
paseo plugin update agentmesh --check
paseo plugin update agentmesh
```
