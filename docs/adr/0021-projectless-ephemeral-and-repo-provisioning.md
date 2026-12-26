# ADR-0021 — Projectless Ephemeral Sessions and Explicit Cross-Host Repo Provisioning

**Accepted · Implemented in `0.7.0` (2026-12-26; live multi-host verification pending Paseo daemon deployment with commit `aba6f2ede`) · Extends [ADR-0018](0018-pure-paseo-full-mesh.md), [ADR-0019](0019-task-level-lease-failover.md), and [ADR-0020](0020-hybrid-e2ee-mesh-file-transfer.md)**

## Context

Live multi-host operation on `0.6.0` surfaced two structural friction points in cross-node task dispatch:

1. **Temporary / workspace-less tasks currently require a project:** `mesh_plan_task` and `mesh_dispatch_task` fail closed with `PROJECT_REQUIRED` when `project` is omitted. Operators running ad-hoc checks, web research, log analysis, or host diagnostics are forced to attach those sessions to an unrelated Paseo project, polluting project workspace lists and git worktrees.
2. **Project-bound tasks fail closed whenever the target host lacks a local checkout:** When the best compute/OS host (e.g., a Windows machine, backup Mac, or fresh worker) has capacity and ready providers but does not have the target Git repository registered yet, `planRoute` eliminates it with `PROJECT_NOT_FOUND`. Manually cloning repositories on every host—and maintaining GitHub/Azure DevOps SSH keys or PATs on every worker—breaks seamless offloading.

Inspection of the Paseo `0.22+` codebase reveals three authoritative runtime constraints that shape this design:

- **Native projectless workspaces exist in Paseo `0.22.0+`:** `workspaces.create({ source: { kind: "managed_directory" } })` allocates an isolated host-managed directory under `$PASEO_HOME/workspaces/<workspaceId>` with `projectId: null`, supports full Git `local_checkout` UX if a repository is later cloned into it, and deletes the directory automatically when the workspace is archived.
- **Paseo plugin & routed-host SDK clients do not yet advertise `projectless_workspaces`:** Paseo's plugin subprocess (`packages/server/src/server/plugins/plugin-process.ts`), routed-host client (`packages/client/src/hosts/index.ts`), and `createPaseoClient` default capabilities (`packages/client/src/index.ts`) currently advertise `workspaceArchiveWarnings: true` but omit `CLIENT_CAPS.projectlessWorkspaces: true`. Until enabled, Paseo's session layer filters out `projectId: null` workspaces and their agents from `agents.list()`, `workspaces.list()`, and `agents.ref(id).refresh()`.
- **Paseo auto-registers non-managed paths as Projects:** Calling `workspaces.create({ source: { kind: "worktree", cwd } })` or `workspaces.create({ source: { kind: "directory", path } })` on any path outside `$PASEO_HOME/workspaces/` automatically registers a `Project` in Paseo's `projectRegistry` (`projects.list()`). Only `managed_directory` keeps `projectId: null`.

## Decision

Introduce two opt-in, backward-compatible `0.7.0` capabilities while preserving all `0.5.1`/`0.6.0` fail-closed and zero-leakage invariants:

1. **Enable `CLIENT_CAPS.projectlessWorkspaces: true` in Paseo + fail-closed probe in Agent Mesh:**
   - Add `[CLIENT_CAPS.projectlessWorkspaces]: true` to Paseo's plugin subprocess client, `paseo.hosts.client(serverId)`, and `createPaseoClient` defaults (overridable by caller `config.capabilities`), with e2e verification that plugins can create, list, and refresh projectless agents locally and across hosts.
   - In Agent Mesh, **never** silently fall back to an unrelated project or create per-task directories that pollute `projects.list()`. If a target daemon or plugin bridge cannot create or read back a `managed_directory` agent, fail closed with `PROJECTLESS_UNSUPPORTED` (cleaning up any unreachable workspace handle best-effort).
2. **First-class ephemeral sessions (`workspaceMode: "ephemeral"`):**
   - Extend `mesh_plan_task`, `mesh_dispatch_task`, `mesh_failover_dispatch`, and `QuickDispatchModal` with optional `workspaceMode?: "project" | "ephemeral"` (default `"project"`).
   - When `workspaceMode === "ephemeral"`, forbid `project`, `cwd`, and `provisionRepo` (`DISPATCH_CONFIG_INVALID`), skip project matching and project blocklist checks, enforce all host capacity/policy/OS/arch/tag/provider/identity guards, and launch into `workspaces.create({ source: { kind: "managed_directory" } })`.
3. **Explicit cross-host repo provisioning (`provisionRepo`):**
   - Default remains `provisionRepo: "never"` (no implicit repository transfers or clones).
   - Callers explicitly opt in via `provisionRepo: "bundle" | "clone" | "auto"` with optional `provisionOptions` (`ref`, `registerAsProject`, `sourceServerId`, `maxBundleBytes`).
   - **Preferred mechanism — commit-only `git bundle` over `0.6.0` Hybrid E2EE Transfer ([ADR-0020](0020-hybrid-e2ee-mesh-file-transfer.md)):**
     - Zero remote Git credentials required on target hosts (works for private repos on Windows/NAS/LAN workers without SSH keys or PATs).
     - Transfers committed local state (including unpushed commits on the requested ref/HEAD) as a single SHA-256-verified stream over Direct/Tailscale → ephemeral `cloudflared` Tunnel → Paseo Relay.
     - Strictly commit-only: never packages untracked files, `.env`, credentials, or dirty working-tree files. Enforces a size guard (`maxBundleBytes`, default `200 MiB`).
   - **Complementary mechanism — `"clone"` / `"auto"`:**
     - `"clone"` extracts a **credential-stripped** `remote.origin.url` from the source repo and runs `git clone` / `git fetch` on the target host.
     - `"auto"` tries `"bundle"` first and falls back to `"clone"` only when the bundle exceeds `maxBundleBytes` and a sanitized remote URL exists.
4. **Dual landing modes on the target host (zero project-list pollution by default):**
   - **Default (`registerAsProject: false`):** Unpack/incrementally update a bare cache under `~/.paseo/plugins/agentmesh-v2/repo-cache/<repoKey>.git` (never passed to Paseo `worktree`/`directory`, so `projects.list()` stays untouched). For each task, allocate a Paseo `managed_directory` workspace (`projectId: null`), execute a fast `git clone --local` (hardlinked objects) into it at the exact target commit, restore the sanitized `origin` URL, and start the agent. Archiving the workspace deletes the checkout cleanly while retaining the bare cache for fast incremental reuse.
   - **Opt-in (`registerAsProject: true`, per request or per-host `routing.json` `registerProvisionedRepos: true`):** Land into the host's configured `reposRoot/<repoName>` (failing closed with `REPO_PATH_CONFLICT` if an unrelated directory occupies that path), then open `workspaces.create({ source: { kind: "worktree", cwd } })` so Paseo registers it as a permanent project and cuts an isolated worktree.
5. **Provision-aware routing preference:**
   - When `provisionRepo !== "never"`, hosts missing the project stay eligible (annotated `requiresRepoProvision: true`) instead of being disqualified with `PROJECT_NOT_FOUND`.
   - Soft ranking strictly prefers online eligible hosts that **already have the project** ahead of hosts requiring provisioning, while still honoring hard constraints (`targetServerId`, `requiredOs`, `requiredArch`, `requiredTags`, `provider`/`model`/`modeId`, `drain`, `reserved`, `AT_CAPACITY`, `blocks.json`).
6. **Preserved non-goals & boundaries:**
   - No silent transfer of dirty/uncommitted working-tree edits (commit-only boundary).
   - No automatic bidirectional code sync-back after task completion in `0.7.0` (results remain inspectable on the target workspace, pushable via Git, or retrievable via `mesh_transfer_file`).
   - No credential forwarding or storage in `routing.json`, receipts, RPC responses, or worker CLI arguments.
   - Never read, migrate, or delete legacy `~/.paseo/plugins/agentmesh/` files; keep all new cache state strictly under `~/.paseo/plugins/agentmesh-v2/repo-cache/`.

## Consequences

- **Positive:** Ad-hoc tasks stop cluttering user projects; any healthy Paseo host (including newly added or cross-OS workers without Git credentials) can run project tasks on demand via encrypted bundle transfer without polluting `projects.list()` unless explicitly promoted.
- **Dependency:** Both `workspaceMode: "ephemeral"` and `registerAsProject: false` managed-cache checkouts depend on Paseo advertising `CLIENT_CAPS.projectlessWorkspaces: true` on plugin and routed-host connections. Older Paseo daemons fail closed cleanly with `PROJECTLESS_UNSUPPORTED` (and can still use `registerAsProject: true` + `worktree` when explicitly requested).
- **Operational cost:** Bare caches under `~/.paseo/plugins/agentmesh-v2/repo-cache/` consume disk on worker hosts; cache entries must be bounded/prunable and strictly validated against path traversal and symlink escapes.
