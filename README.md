# Agent Mesh (`agentmesh`)

Pure Paseo full-mesh topology verifier, live project/capability inspector, deterministic task router, zero-friction guarded task dispatcher (project-bound, projectless ephemeral, and explicit cross-host repo provisioning), opt-in task-level lease/epoch failover, and hybrid E2EE mesh file transfer (`@agentmesh/paseo` `0.7.0`), defined in [ADR-0018](docs/adr/0018-pure-paseo-full-mesh.md), [ADR-0019](docs/adr/0019-task-level-lease-failover.md), [ADR-0020](docs/adr/0020-hybrid-e2ee-mesh-file-transfer.md), [ADR-0021](docs/adr/0021-projectless-ephemeral-and-repo-provisioning.md), [Deterministic Task Routing Spec](docs/specs/deterministic-task-routing.md), [Automatic Task Dispatch Spec](docs/specs/automatic-task-dispatch.md), [Task-Level Failover Spec](docs/specs/task-level-failover.md), [Mesh File Transfer Spec](docs/specs/mesh-file-transfer.md), [Ephemeral Projectless Dispatch Spec](docs/specs/ephemeral-projectless-dispatch.md), and [Cross-Host Repo Provisioning Spec](docs/specs/cross-host-repo-provisioning.md).

Earlier Google AgentMesh bridge, Delivery Anchor, Raft experiments, Agent Team orchestration, and SDLC Cockpit code were removed from active source and preserved in Git tag `archive/pre-rescue-0.1.7` (`c72851a`). Existing legacy files on disk under `~/.paseo/plugins/agentmesh/` are left untouched.

## What it does

- Reads the selected daemon's saved Connected Hosts (`hosts.list()`).
- Opens one scoped client per online daemon-linked peer, verifies `self.serverId` matches the expected peer, reads that peer's `hosts.list()`, and optionally inspects ready providers, selectable models, modes, and project counts within one 5-second timeout.
- Builds the real directed N x N link matrix (`from -> to`) with safe route classification (`tailscale`, `direct`, `relay`, `unknown`) — never returning raw URLs, IPs, or credentials.
- Flags single points of failure (cut vertices whose loss disconnects surviving peers), missing links, inactive links, asymmetric links, unverified directories, and App-only hosts that have no background daemon link.
- Exposes `mesh_plan_task` (read-only deterministic task router returning `stay_in_session` / `dispatch` / `blocked` with full per-host disqualification codes), `mesh_discover_peers` (`{}` or `{ includeCapabilities: true }`, with per-host role `tags`), `mesh_list_repos` (`{}`), `mesh_dispatch_task`, and `mesh_task_status` (`{ idempotencyKey }`) so coding agents see capabilities, guardrails, live load, live status, outcome excerpts, orphan reconciliation, and exact `safeToRedistribute` guidance.
- Auto-discovers live Paseo projects (`target.projects.list()`) across online hosts — zero manual repo registration, path typing, or opt-in allow clicks.
- Dispatches tasks with `mesh_dispatch_task({ targetServerId, project, prompt })` — accepting either a concrete `serverId` or `targetServerId: "auto"` (with optional `routing` constraints) for atomic deterministic selection + serialized live load re-check before workspace creation — and monitors live status/outcome/reconciliation via `mesh_task_status({ idempotencyKey })`. Supports `workspaceMode: "ephemeral"` (omitting `project`) to launch isolated projectless Paseo `managed_directory` workspaces without polluting `projects.list()` (requires Paseo with `projectless_workspaces`, failing closed with `PROJECTLESS_UNSUPPORTED` otherwise), plus explicit opt-in `provisionRepo: "bundle" | "clone" | "auto"` (default `"never"`) to provision missing Git repositories via commit-only E2EE `git bundle` (with incremental reuse, bare cache under `~/.paseo/plugins/agentmesh-v2/repo-cache/` + `managed_directory` by default, or opt-in `registerAsProject: true` into `reposRoot/<name>` with `REPO_PATH_CONFLICT` protection).
- Offers opt-in task-level lease & epoch failover via `mesh_failover_dispatch` / `mesh_failover_status` / `mesh_failover_cancel`: on worker disconnect/outage beyond `leaseTtlMs + gracePeriodMs`, `class_a` tasks bump `epoch`, fence the stale attempt (best-effort archiving on return), and automatically re-dispatch from base commit onto another healthy Paseo host (`class_b` tasks fail closed to `needs_review`). Default `coordinator-local-cas` store lives at `~/.paseo/plugins/agentmesh-v2/failover.json` (covers worker loss with zero new infra; swap in a shared `FailoverStore` CAS adapter later to survive coordinator host loss).
- Provides hybrid E2EE mesh file transfer (`push`, `pull`, and `peer_to_peer` `A -> B`) via `mesh_transfer_file` / `mesh_transfer_status` / `mesh_transfer_cancel`, the **Transfers** drawer / **Transfer file** modal, and **Settings → Plugins → Agent Mesh** (with opt-in plugin-managed `cloudflared` binary under `agentmesh-v2/bin/`, isolated Cloudflare browser auth & one-click Named Tunnel provisioning under `agentmesh-v2/cf-home/`, and `Test tunnel` self-check). Uses lazy 3-tier fallback (`Tailscale/Direct TCP` → ephemeral `cloudflared --protocol http2` E2EE WS Tunnel → Paseo E2EE Relay `wss://relay.paseo.sh/ws` or self-hosted `relayUrl`), enforces X25519 + HMAC + AES-256-GCM streaming with SHA-256 verification and atomic `.part` rename, supports `project` (honoring `blocks.json`) and `inbox` scopes (`~/.paseo/plugins/agentmesh-v2/inbox`), and never leaks IPs, `trycloudflare.com` hostnames, relay URLs, `pathToken`, or secrets.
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
