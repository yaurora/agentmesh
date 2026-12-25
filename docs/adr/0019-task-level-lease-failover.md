# ADR-0019 — Task-level lease and epoch failover with pluggable CAS store

**Accepted · 2026-12-25 · Implemented in `0.6.0` (coordinator-local default store; external shared CAS store reserved as drop-in adapter)**

Supersedes the "no automatic failover" constraint of [ADR-0018](0018-pure-paseo-full-mesh.md) **solely for opt-in `class_a` tasks dispatched via `mesh_failover_dispatch`**, without reviving `google/agentmesh`, `cloudflared`, `etcd`, Raft, Teams, or Cockpit.

## Context

In `0.5.1`, `mesh_dispatch_task` provides idempotent dispatch and live `mesh_task_status` reconciliation, but requires manual intervention whenever a worker host disconnects or shuts down mid-task. Owners need automatic task-level failover across their Paseo-connected machines while keeping the plugin slim and free of heavy transport/quorum infrastructure.

Re-introducing `google/agentmesh` or `cloudflared` was explicitly considered and rejected: both solve NAT traversal/tunneling (already handled by Paseo Connected Hosts + Tailscale), not state durability, lease fencing, or split-brain prevention. Deploying a 3-node `etcd`/Raft quorum on personal laptops/desktops was previously retired by [ADR-0016](0016-paseo-native-mesh-and-agent-teams.md).

## Decision

1. **Task-level re-dispatch from base commit (no mid-run code checkpointing):** On confirmed outage beyond `leaseTtlMs + gracePeriodMs`, eligible tasks re-run from the project's base commit on a healthy host in a fresh workspace. Uncommitted edits on the dead host are not mirrored.
2. **Pluggable `FailoverStore` CAS contract (`@agentmesh/core`):** Separate the pure state machine and watchdog from storage behind a minimal 2-method compare-and-swap interface (`read()` / `cas(expectedVersion, next)`).
   - **Default adapter (`0.6.0`):** Coordinator-local atomic JSON store under `~/.paseo/plugins/agentmesh-v2/failover.json` (`storeMode: "coordinator-local-cas"`). Zero extra servers or credentials required.
   - **Future upgrade path:** An external HTTP+SQLite CAS service (e.g., on TrueNAS/VPS over Tailscale) or Cloudflare Durable Object can satisfy the exact same `FailoverStore` interface later to survive loss of the coordinator host itself without modifying core failover logic.
3. **Explicit `class_a` vs. `class_b` effect boundary:**
   - `class_a` (default for opt-in failover; isolated fresh worktree/branch): eligible for automatic lease-expiry re-dispatch up to `maxAttempts`.
   - `class_b` (irreversible/external mutation such as merge, deploy, or external writes): **never** auto-re-dispatched on expiry, disconnect, or failure — transitions fail-closed to `needs_review`.
4. **Monotonic epoch fencing & stale-attempt cleanup:**
   - Before dispatching any replacement attempt, the engine atomically increments `epoch += 1` and moves the prior attempt into `fencedAttempts[]` with `cleanupStatus: "pending"`.
   - Late results from any `attempt.epoch < task.epoch` are strictly ignored.
   - When a previously unreachable host returns online, the watchdog probes fenced attempts by `idempotencyKey`, flags `staleDetected: true` if still active, and invokes `handle.archive()` best-effort, recording `"archived"` or `"cleanup_failed"` honestly (never claiming stop if cleanup failed).
5. **Re-route with `excludeServerIds` (fail-closed):** Re-dispatch uses `mesh_dispatch_task({ targetServerId: "auto", routing: { ...task.routing, excludeServerIds } })` so the planner + serialized live load re-check pick a healthy alternative host. If no alternative host is eligible, the task moves to `waiting_for_host` without burning an attempt budget and retries automatically once a host becomes eligible.
6. **Preserved non-goals:** No `google/agentmesh`, no `cloudflared`, no `etcd`/Raft daemon, no multi-task DAG orchestration, no legacy `~/.paseo/plugins/agentmesh/` access, and no fake claims of surviving coordinator loss on the default local store.

## Consequences

- **Any worker host** shutting down or disconnecting during an opt-in `class_a` task is automatically fenced and re-dispatched to another healthy Paseo host with zero manual steps.
- **Honest coordinator boundary:** With the default `coordinator-local-cas` store, if the single coordinator daemon itself powers off, watchdog progression pauses until that daemon returns (or a shared `FailoverStore` adapter is configured).
- **Backward compatibility:** Existing `mesh_dispatch_task` / `mesh_task_status` behavior remains unchanged for standard non-failover dispatches.
