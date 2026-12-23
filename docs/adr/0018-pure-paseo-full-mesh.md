# ADR-0018 — Pure Paseo full-mesh topology and slimmed plugin

**Accepted · 2026-12-23 · Amended for 0.3.0 zero-friction project discovery**

## Decision

Route A rescues `agentmesh` around a single honest responsibility: verify real peer-to-peer connectivity across Paseo Connected Hosts, flag single points of failure, inspect ready agent capabilities and live Paseo projects, and dispatch idempotent single tasks without manual setup forms. Remove the unshipped Google AgentMesh bridge, Delivery Anchor, Raft experiments, Agent Team orchestration, SDLC Cockpit, and `packages/mesh-anchor` from active source (all preserved in Git tag `archive/pre-rescue-0.1.7` at `c72851a`).

## Rationale

- Installed Paseo SDK (`0.21.3` / daemon `0.22.2`) does not allow plugins to export daemon credentials or call another host's plugin RPC (`invokePluginRpc` is absent). A pure Paseo plugin cannot auto-discover or auto-pair daemons.
- Earlier 0.1.7 only read `self.hosts.list()`, creating a host dashboard that masked star topologies centered on one laptop.
- Two weeks of pivoting across seven architectures grew active code to ~28,426 lines across `mesh-core` and `paseo-plugin` while only ~1,408 lines powered Paseo Native.
- Linking the owner's machines once pairwise with `paseo pair` and `paseo host add` eliminates any coordinator single point of failure directly on Paseo's own daemon layer.

## Consequences

- `@agentmesh/core` retains only host-agnostic Paseo node merging, leak-proof route classification (`tailscale` / `direct` / `relay` / `unknown`), directed N x N graph topology / cut-vertex (SPOF) analysis (`analyzeMeshTopology`), live project matching (`resolveTargetProject`), and idempotent dispatch planning/receipt resolution (`dispatch.ts`).
- `@agentmesh/paseo` (`0.3.0`) exposes `Machines` (verdict, interactive equal-peer Mesh graph with Matrix toggle, capabilities, role tags, device-local rename, and live auto-discovered projects with optional `Block` toggles) and `Settings` (pairing steps and boundaries) only.
- **Zero-friction default-allow denylist (`0.3.0`):** Because default-deny manual `Allow read`/`Allow execute` allowlists and manual path registration delivered zero real isolation against Paseo's host-level `workspace.write` while creating heavy setup friction, `0.3.0` auto-discovers live projects directly from `target.projects.list()` and defaults to allow across the owner's Paseo-connected hosts, keeping only an optional per-project/host blocklist under `~/.paseo/plugins/agentmesh-v2/blocks.json` (`host-level-guardrail`). Legacy `~/.paseo/plugins/agentmesh/` files and old `mesh.json` settings are neither read, migrated, nor deleted.
- **Host-level trust boundary:** Because Paseo lacks `invokePluginRpc` and enforces permissions at host level (`workspace.write`, `daemon.manage`, etc.), blocklist entries only guard dispatches initiated through this plugin. Any peer holding Paseo host-level `workspace.write` permission can still access projects directly through Paseo. If hard per-repository isolation against untrusted peers is required, a separate gated transport ADR is needed.
- On every online daemon-linked peer, the server opens one scoped `paseo.hosts.client(serverId)` handle, verifies `self.serverId === serverId`, reads `hosts.list()` (leaving outgoing edges `unknown` if unreadable), and optionally inspects capabilities and live projects within one shared 5-second timeout.
- `mesh_discover_peers` (`{}` or `{ includeCapabilities: true }`) returns verified `nodes` (with optional local role `tags` from `plugins/agentmesh-v2/routing.json` and optional live capabilities + projects), `edges`, `topology`, and stale `issues`.
- `mesh_list_repos` (`{}`) auto-discovers live Paseo projects across connected online hosts and lists active blocklist entries (`default-allow-denylist`, `host-level-guardrail`).
- `mesh_dispatch_task` requires only `targetServerId`, `project` (name, `projectId`, or path), and `prompt` — resolving `rootPath` live from `target.projects.list()`, defaulting to the target's first ready provider/model, auto-generating `idempotencyKey`/`taskId`/`attemptId` when omitted, checking `blocks.json`, verifying remote identity, and persisting a `pending` receipt before side effects (holding `DISPATCH_OUTCOME_UNKNOWN` fail-closed on dropped replies).
- `mesh_task_status` (`{ idempotencyKey }`) checks live target state via `agents.ref(id).refresh()` and `timeline.refetch()` (returning `running` / `waiting_permission` / `completed` / `failed` / `not_started` / `unreachable`, capped `outcomeExcerpt`, numeric `usage`, and `safeToRedistribute`), auto-reconciling `DISPATCH_OUTCOME_UNKNOWN` by `(agentmesh.task, agentmesh.attempt)` labels only when the target agent list is complete (`hasMore !== true`). It never marks `unreachable`, `running`, or `waiting_permission` safe to redistribute.
- Never return target URLs, IP addresses, or credentials. Daemon observations always override App observations for the same source host. App-only hosts never count as daemon links.
- Existing legacy files on disk (`~/.paseo/plugins/agentmesh/*`, old `mesh.json` settings) are neither read, migrated, nor deleted.
- Adding the Nth machine requires manual O(N^2) daemon linking, and non-Paseo workers remain out of scope. If automatic zero-manual-pairing discovery or non-Paseo peers are ever required, revisit a separate P2P transport ADR (e.g., Tailscale/mTLS daemon).

Supersedes active implementation scope of [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) and the optional Google bridge sections of [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md) and [ADR-0017](0017-mesh-only-plugin.md).
