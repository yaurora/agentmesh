# Ephemeral Projectless Task Dispatch Specification (`0.7.0`)

- **Status:** Implemented · `0.7.0` (Paseo capability prerequisite committed on branch `feat/plugin-projectless-workspaces` at `aba6f2ede`; live multi-host verification pending Paseo host deployment)
- **Scope:**
  - Upstream Paseo prerequisite (`packages/server/src/server/plugins/plugin-process.ts`, `packages/client/src/hosts/index.ts`, `packages/client/src/index.ts`)
  - `@agentmesh/core` (`routing.ts`, `dispatch.ts`, `failover.ts`)
  - `@agentmesh/paseo` (`shared/routing.ts`, `shared/repos.ts`, `shared/failover.ts`, `server/routing.ts`, `server/dispatch.ts`, `server/failover.ts`, `client/modals.tsx`, `index.server.ts`)
- **Builds On:** [ADR-0018](../adr/0018-pure-paseo-full-mesh.md), [ADR-0019](../adr/0019-task-level-lease-failover.md), [ADR-0021](../adr/0021-projectless-ephemeral-and-repo-provisioning.md), [Deterministic Task Routing (`0.5.0`)](deterministic-task-routing.md), [Automatic Task Dispatch (`0.5.1`)](automatic-task-dispatch.md), and [Task-Level Failover (`0.6.0`)](task-level-failover.md)

---

## 1. Goal & Boundaries

Enable temporary tasks that do not operate on a repository (e.g., research, host diagnostics, log inspection, quick calculations, cross-OS CLI checks) to run on any eligible Paseo host inside an **isolated, projectless Paseo workspace** (`projectId: null`), without creating or polluting any project in `projects.list()`.

### 1.1 Paseo `0.22+` Prerequisite

Paseo `0.22.0+` supports `workspaces.create({ source: { kind: "managed_directory" } })`, allocating `$PASEO_HOME/workspaces/<workspaceId>` with `projectId: null` and removing that directory automatically when archived.

However, Paseo's daemon gates visibility of `projectId: null` workspaces and their agents on `CLIENT_CAPS.projectlessWorkspaces`. Before live ephemeral dispatch can succeed, Paseo must advertise `[CLIENT_CAPS.projectlessWorkspaces]: true` on:

1. `packages/server/src/server/plugins/plugin-process.ts` (`createPluginDaemonClient`)
2. `packages/client/src/hosts/index.ts` (routed `paseo.hosts.client(serverId)`)
3. `packages/client/src/index.ts` (`createPaseoClient` defaults, overridable via `config.capabilities`)

### 1.2 Fail-Closed Compatibility Guard (`PROJECTLESS_UNSUPPORTED`)

When targeting an older Paseo daemon (`<0.22.0`) or a plugin/routed-host bridge that does not yet advertise `projectless_workspaces`:

- If `workspaces.create({ source: { kind: "managed_directory" } })` rejects with an unsupported-source / upgrade-required error, **stop immediately** with `PROJECTLESS_UNSUPPORTED` (zero receipt confirmed, zero fallback to business projects or `/tmp` directory workspaces).
- After creating the `managed_directory` workspace and launching the agent, if an immediate visibility sanity check (`target.agents.ref(agentId).refresh()` returns `null`) proves the host/bridge hides projectless agents from this plugin connection, archive the workspace best-effort and fail closed with `PROJECTLESS_UNSUPPORTED` rather than emitting an unmonitorable `confirmed` receipt.

---

## 2. Core & Wire Contracts

### 2.1 `workspaceMode` Field

```ts
export const workspaceModeSchema = z.enum(["project", "ephemeral"]);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;
```

Added as optional `workspaceMode?: "project" | "ephemeral"` (default `"project"`) to:
- `routePlanRequestSchema` (`mesh_plan_task` / `mesh.plan-route`)
- `dispatchIntentSchema` (`mesh_dispatch_task` / `mesh.dispatch`)
- `failoverTaskSpecSchema` (`mesh_failover_dispatch` / `mesh.failover-dispatch`)

### 2.2 Mutual-Exclusion Validation Rules

When `workspaceMode === "ephemeral"`:
- `project` MUST be omitted → providing `project` fails closed with `DISPATCH_CONFIG_INVALID` (or Zod rejection on `mesh_plan_task`).
- `cwd` MUST be omitted → providing `cwd` fails closed with `DISPATCH_CONFIG_INVALID`.
- `provisionRepo` (if supplied) MUST be omitted or `"never"` → providing `"bundle" | "clone" | "auto"` fails closed with `DISPATCH_CONFIG_INVALID`.
- `requiresLocalState: true` remains valid (Stage 0 keeps local-state tasks in session or blocks on `LOCAL_STATE_CONFLICT` if OS/arch/tags/provider conflict with local host).

When `workspaceMode === "project"` (or omitted):
- Existing `0.5.1`/`0.6.0` behavior is 100% preserved (`project` required, `PROJECT_REQUIRED` when missing).

### 2.3 Error Code Extension

Add `"PROJECTLESS_UNSUPPORTED"` to `dispatchErrorCodeSchema` and `routeDisqualificationCodeSchema` (when a host's known Paseo capability lacks projectless support).

### 2.4 Backward-Compatible Receipt & Digest Contract (`dispatch-receipts-v3.json`)

- `DispatchReceipt` adds optional `workspaceMode?: "project" | "ephemeral"` (omitted in `0.3.x–0.6.0` receipts, interpreted as `"project"`).
- `DispatchReceipt.project` remains a string in v3 storage for schema stability using the reserved display token `"__ephemeral__"` (or optional `project?: string` on wire views with `workspaceMode: "ephemeral"` — implementers MUST ensure existing `dispatch-receipts-v3.json` entries parse without migration and `resolveDispatchReceipt()` rejects switching `workspaceMode` on the same `idempotencyKey` with `DISPATCH_CONFLICT`).
- `computeDispatchDigest()` includes `workspaceMode` **only** when `workspaceMode === "ephemeral"`, keeping all existing `"project"` digests byte-identical.
- `mapPaseoAgentCreateOptions()` accepts `cwd?: string` when `workspaceMode === "ephemeral"` (because `workspace.agents.create(options)` binds the agent to the `managed_directory` workspace without a caller-supplied `cwd`), while continuing to require a valid non-control-char `cwd` when `workspaceMode === "project"`.

---

## 3. Routing & Serialized Dispatch Behavior

### 3.1 `planRoute()` (`workspaceMode: "ephemeral"`)

- **Stage 0:** Evaluates `requiresLocalState` and `executionHint: "local"` (when `!targetServerId`) identically to `"project"` mode. **Skips** the `!req.project -> PROJECT_REQUIRED` block.
- **Stage 1 (Hard Eligibility Filters):**
  - Enforces: explicit `targetServerId` pin, `excludeServerIds`, identity mismatch, daemon liveness, `allowSelfDispatch`, `HOST_RESERVED`, `HOST_DRAINING`, `CAPABILITY_UNAVAILABLE` (ready provider/model/mode), `OS_MISMATCH`, `ARCH_MISMATCH`, `TAG_MISMATCH`, `LOAD_UNAVAILABLE`, `AT_CAPACITY`.
  - Skips: project resolution (`PROJECT_NOT_FOUND` / `PROJECT_AMBIGUOUS`) and `blocks.json` project denylist checks.
- **Stage 2 (Soft Ranking):** Same deterministic tie-break order (with `projectAffinityRank` naturally `undefined` for all candidates: offload/local bias → preferred tag matches → utilization ratio → active count → route quality → lexical `serverId`).

### 3.2 `dispatch()` (`workspaceMode: "ephemeral"`)

Inside the existing `serializeDispatch` queue:
1. Validate constraints (`workspaceMode: "ephemeral"` rejects `project`/`cwd`/`provisionRepo`).
2. Resolve idempotency receipt first (`DISPATCH_CONFLICT` / `DISPATCH_OUTCOME_UNKNOWN` / `reused: true`).
3. Validate `routing.json` strictly (and `blocks.json` integrity fail-closed).
4. Resolve target host (`"auto"` via `routing.plan` or explicit `targetServerId` via `readLocalPaseoDirectory` + `checkTargetRoute` + `drain`/`reserved` guard).
5. Check `(targetServerId, taskId, attemptId)` collision (`DISPATCH_CONFLICT`).
6. Open scoped handle (`paseo` or `openRemoteClient`), verify `target.hosts.list().self.serverId === targetServerId`, perform single-handle policy + `readHostLoadFromHandle` re-check when `"auto"`, and read capabilities.
7. Map agent create options against target ready providers (`mapPaseoAgentCreateOptions`).
8. Persist `pending` receipt before remote writes.
9. Call `target.workspaces.create({ source: { kind: "managed_directory" }, idempotencyKey: intent.idempotencyKey, title: intent.title ?? agentLabel })`.
   - If unsupported → delete/mark failure without confirming and return `PROJECTLESS_UNSUPPORTED`.
   - Update `pending` receipt with `workspaceId`.
10. Call `workspace.agents.create(workspaceAgentOptions)` (stamping `agentmesh.task`, `agentmesh.attempt`, `agentmesh.idempotencyKey` labels).
11. Verify visibility via `target.agents.ref(agentId).refresh()` once if projectless capability wasn't already verified on this handle: if `null`, archive workspace best-effort and return `PROJECTLESS_UNSUPPORTED`.
12. Persist `confirmed` receipt and return `{ ok: true, reused: false, receipt, routeSummary? }`.

### 3.3 `mesh_task_status` & `mesh_failover_dispatch`

- `mesh_task_status` works unchanged once Paseo advertises `projectless_workspaces`: `agents.list({ includeBackground: true, filter: { includeArchived: true } })` reconciles `DISPATCH_OUTCOME_UNKNOWN` by `agentmesh.idempotencyKey`, and `agents.ref(agentId).refresh()` tracks `running` / `waiting_permission` / `completed` / `failed`.
- `mesh_failover_dispatch` with `workspaceMode: "ephemeral"` allows `class_a` failover to re-dispatch to any other eligible host in a fresh `managed_directory` workspace without requiring a project.

---

## 4. Quick Dispatch UI (`client/modals.tsx`)

- Add a compact pure-RN segmented toggle at the top of `QuickDispatchModal`: **Project task** (default) vs **Ephemeral (no project)**.
- In **Ephemeral** mode:
  - Hide the project chips picker (no project selection required).
  - Run `mesh.plan-route` with `{ workspaceMode: "ephemeral", ...(explicitHostId ? { targetServerId: explicitHostId } : {}) }`.
  - Keep submit disabled whenever `planBlocked` is true; submit `{ targetServerId: isRecommend ? "auto" : explicitHostId, workspaceMode: "ephemeral", prompt, idempotencyKey }`.
- Zero DOM APIs or HTML tags (passes `scripts/check-paseo.mjs`).

---

## 5. Failure Behavior Matrix

| Failure / Condition | Error Code / Outcome | Side Effects |
| --- | --- | --- |
| `workspaceMode: "ephemeral"` with `project`, `cwd`, or `provisionRepo !== "never"` | `DISPATCH_CONFIG_INVALID` | None |
| Target Paseo daemon `<0.22.0` or rejects `managed_directory` | `PROJECTLESS_UNSUPPORTED` | None |
| Plugin/routed client lacks `projectless_workspaces` (created agent invisible to `refresh()`) | `PROJECTLESS_UNSUPPORTED` | Best-effort `workspace.archive()`; no `confirmed` receipt |
| Target host is `drain`, `reserved`, `AT_CAPACITY`, or offline | `ROUTE_BLOCKED` / `ROUTE_CAPACITY_CHANGED` / `NODE_OFFLINE` | None |
| Retry same `idempotencyKey` flipping `workspaceMode` | `DISPATCH_CONFLICT` | None |

---

## 6. Acceptance Criteria

- **EP-1 (Paseo capability):** Paseo plugin subprocess and `paseo.hosts.client(serverId)` advertise `CLIENT_CAPS.projectlessWorkspaces: true`; creating a `managed_directory` workspace + agent is observable in both `agents.list()` and `agents.ref(id).refresh()` locally and across hosts.
- **EP-2 (Routing without project):** `mesh_plan_task({ workspaceMode: "ephemeral" })` selects an eligible host without requiring `project`, honors `drain`/`reserved`/`AT_CAPACITY`/OS/Arch/Tags/Provider/Model, and counts active ephemeral agents toward host load.
- **EP-3 (End-to-end ephemeral dispatch & zero project pollution):** `mesh_dispatch_task({ targetServerId: "auto", workspaceMode: "ephemeral", prompt })` creates a `managed_directory` workspace (`projectId: null`), returns `confirmed`, does not add any entry to `projects.list()`, and tracks `running` → `completed` via `mesh_task_status`.
- **EP-4 (Fail-closed on older Paseo):** Targets that reject `managed_directory` or hide created projectless agents fail closed with `PROJECTLESS_UNSUPPORTED` and never fall back to a project directory.
- **EP-5 (Idempotency & failover):** Replaying the same `idempotencyKey` returns `reused: true`; changing `workspaceMode` returns `DISPATCH_CONFLICT`; `mesh_failover_dispatch` with `workspaceMode: "ephemeral"` fails over cleanly to another eligible host on worker outage.
- **EP-6 (Quick Dispatch UI):** `QuickDispatchModal` switches cleanly between Project and Ephemeral mode, previews routes without a project, disables blocked submits, and passes `scripts/check-paseo.mjs` with zero DOM usage.
