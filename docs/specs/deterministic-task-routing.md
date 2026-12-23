# Deterministic Task Routing Specification (`0.5.0`)

- **Status:** Implemented · `0.5.0`
- **Scope:** `@agentmesh/core` (`planRoute`) + `@agentmesh/paseo` (`mesh_plan_task`, `mesh.plan-route`, `mesh.routing-policy`, Machine Inspector `Config` UI)
- **Architecture Alignment:** [ADR-0018 — Pure Paseo Full-Mesh](../adr/0018-pure-paseo-full-mesh.md)

---

## 1. Problem & Boundary

In `0.4.0`, `@agentmesh/paseo` stores free-form host tags (`routing.json` `version: 1`) and injects a prose hint via `agent.open.before`, leaving the coordinator LLM to guess which Paseo host should execute a task.

`0.5.0` introduces a **pure, deterministic, read-only routing planner** that separates responsibilities cleanly:

| Layer | Responsibility |
| --- | --- |
| **Coordinator LLM** | Understands the user's request, decomposes work, and emits structured task constraints (project, local-state dependency, required platform/tags/provider, execution hint). |
| **AgentMesh (`@agentmesh/core`)** | Deterministically computes **whether to stay in the current session, which host to dispatch to, or why routing is blocked**, returning full per-host eligibility diagnostics. Identical inputs always yield identical outputs. |
| **Paseo Daemon** | Executes workspaces and agents via existing `mesh_dispatch_task` / `mesh_task_status` receipts and reconciliation. |
| **User** | Owns coordinator-local host policy (role, OS/arch, tags, concurrency limit, drain flag, project affinity) and explicit per-task overrides. |

### Trust & Sync Boundary (Coordinator-Local Policy)

Because Paseo SDK (`0.21.3` / daemon `0.22.2`) does not expose `invokePluginRpc`, `routing.json` — like `blocks.json` (`host-level-guardrail`) — is **stored locally on the active coordinator daemon** under `~/.paseo/plugins/agentmesh-v2/routing.json`.

- Policy configured on `My MacBook Pro` is **not** automatically replicated to `mac-a` or `X-TOOL-8966`.
- Legacy files under `~/.paseo/plugins/agentmesh/` and old `mesh.json` settings are never read, migrated, or deleted.
- The planner never exposes `targetDescription`, IP addresses, raw URLs, tokens, or raw remote error strings.

---

## 2. Explicit Scope, Deferrals & Non-Goals

To preserve ADR-0018 slimness and avoid silent requirement drift:

| Item | Disposition | Rationale |
| --- | --- | --- |
| Read-only deterministic router (`planRoute`, `mesh_plan_task`, `mesh.plan-route`) | **In scope (`0.5.0`)** | Validates routing recommendations against real fleet workloads before enabling automatic workspace/agent creation. |
| Per-host policy (`role`, `os`, `arch`, `maxConcurrent`, `drain`, `tags`) + Inspector `Config` UI | **In scope (`0.5.0`)** | Required because Paseo exposes `os`/`arch` only for `self`, and concurrency/role limits are user policy. |
| Per-project affinity (`projectAffinity`) | **Engine & `routing.json` / RPC in `0.5.0`; UI toggle deferred** | Keeps ranking contract complete without adding extra toggles to the Machine Inspector `Config` tab; can be configured via `routing.json` / `mesh.routing-policy` and surfaced in UI later if needed. |
| Lean `QuickDispatchModal` route preview (`✦ Recommend` + 1-line reason + collapsible `Why?`) | **In scope (`0.5.0`)** | Gives one-click recommendation visibility while omitting manual `executionHint` / `requiredOs` / `requiresLocalState` form controls from the modal (those remain structured inputs for the LLM via `mesh_plan_task`). |
| Automatic dispatch (`targetServerId: "auto"` in `mesh_dispatch_task`) | **Deferred to `0.5.1`** | Requires real-world observation of `0.5.0` recommendations first. When added, `0.5.1` will perform a **live `agents.list()` re-check inside the serialized `dispatch()` queue** before `workspaces.create()` rather than introducing a separate TTL capacity-reservation ledger (which drifts when agents start outside AgentMesh). |
| Automatic failover on `failed` tasks | **Disabled by default** | A `failed` remote run may have left partial commits, file edits, or external side effects; user confirmation is required before re-dispatching elsewhere. Re-dispatch on `reconciled not_started` remains permitted only with an explicit new `attemptId` + `idempotencyKey`. |
| Reusing an existing workspace ("workspace affinity") | **Non-goal (`0.5.x`)** | `dispatch.ts` always creates a fresh worktree/directory workspace per task. Reusing an existing worktree risks concurrent write collisions. |
| Multi-task parallel DAGs / dependency graphs ("0.6.0 task groups") | **Non-goal (ADR-0018)** | Multi-agent decomposition, dependencies, and result aggregation belong to the coordinator LLM, Paseo, or Verikeel — not `agentmesh`. |
| CPU / RAM / GPU utilization routing | **Non-goal** | Paseo does not expose hardware utilization metrics; AgentMesh never fabricates unavailable telemetry. |

---

## 3. Data Model & `routing.json` Schema (`version: 2`)

Stored at `~/.paseo/plugins/agentmesh-v2/routing.json`.

### 3.1 Schema

```ts
export type HostRole = "coordinator" | "worker" | "reserved";
export type HostOs = "darwin" | "win32" | "linux";
export type HostArch = "arm64" | "x64";

export interface HostRoutingPolicy {
  role?: HostRole;              // default: "coordinator" for self, "worker" for remote
  os?: HostOs;                  // auto-filled for self from node:os; explicitly set for remote hosts
  arch?: HostArch;              // auto-filled for self from node:os; explicitly set for remote hosts
  maxConcurrent?: number;       // integer 0..32; 0 excludes host from auto-selection
  drain?: boolean;              // true excludes host from auto-selection (explicit pin still checked)
  tags?: string[];              // max 12 tags, regex /^[\w.:-]{1,32}$/
}

export interface RoutingPolicyDefaults {
  coordinatorMaxConcurrent: number; // default: 2
  workerMaxConcurrent: number;      // default: 3
  preferOffload: boolean;           // default: true (prefer remote workers for distributable tasks)
}

export interface RoutingPolicyStoreV2 {
  version: 2;
  defaults: RoutingPolicyDefaults;
  hostsByServerId: Record<string, HostRoutingPolicy>;
  /** Optional ordered preference list of serverIds per project reference (projectId or lowercased name). */
  projectAffinity: Record<string, string[]>;
}
```

### 3.2 Backward Compatibility with `0.4.0` (`version: 1`)

- On read, if `routing.json` parses as `version: 1` (`{ version: 1, tagsByServerId }`), lift it in memory to `version: 2` by mapping each `serverId -> { tags }` and applying default `defaults` and empty `projectAffinity`.
- Persist `version: 2` only on the next write (atomic write via existing `writeJsonStore`).
- Existing `mesh.node-tags` RPC remains backward-compatible and updates `hostsByServerId[serverId].tags` without clobbering `role`, `os`, `arch`, `maxConcurrent`, or `drain`.
- Add `mesh.routing-policy` RPC (`get` / `setHost` / `setDefaults` / `setProjectAffinity`) for the Machine Inspector `Config` tab.
- **Honest OS/arch handling:**
  - For `self`, effective `os`/`arch` falls back to live `capabilities.os` / `capabilities.arch` (from `node:os`).
  - For remote hosts, effective `os`/`arch` comes **only** from `hostsByServerId[serverId].os` / `arch`. Unconfigured remote hosts have `os: undefined`, `arch: undefined` — never silently inferred from filesystem paths.

### 3.3 Recommended Fleet Preset (Non-Binding Example)

| Host | Suggested `role` | `os` / `arch` | Suggested `maxConcurrent` |
| --- | --- | --- | --- |
| `My MacBook Pro` | `coordinator` | auto (`darwin` / `arm64`) | `2` |
| `mac-a` | `worker` | explicit (`darwin` / `arm64`) | `3` |
| `X-TOOL-8966` | `worker` | explicit (`win32` / `x64`) | `3` |
| `truenas` | `reserved` | explicit (`linux` / `x64`) | `0` (also auto-excluded by 0 ready providers) |

---

## 4. Planner Contract (`@agentmesh/core`)

### 4.1 Input (`RoutePlanRequest`)

```ts
export interface RoutePlanRequest {
  project?: string;                       // name, projectId, or rootPath; required unless stay_in_session
  executionHint?: "local" | "offload" | "any"; // default: "any"
  requiresLocalState?: boolean;           // true when task depends on uncommitted/unpushed local files
  targetServerId?: string;                // strict explicit host pin — never silently substituted
  requiredOs?: HostOs;
  requiredArch?: HostArch;
  requiredTags?: string[];                // all must be present on target host
  preferredTags?: string[];               // soft preference during ranking
  provider?: string;
  model?: string;
  modeId?: string;
  allowSelfDispatch?: boolean;            // default: true (permits spawning a background worktree on self if remote workers unavailable)
}
```

### 4.2 Observed Host Load Input (`HostLoadObservation`)

Collected live by the server layer for `self` and each online daemon-linked host during planning (reusing one scoped `paseo.hosts.client(serverId)` handle with identity verification and a shared 5-second timeout):

```ts
export interface HostLoadObservation {
  serverId: string;
  /** status === "running" || status === "initializing" || attentionReason === "permission" */
  activeCount: number;
  runningCount: number;
  waitingPermissionCount: number;
  /** True if target.agents.list() returned pageInfo.hasMore === true (count is only a lower bound). */
  hasMore: boolean;
  /** True if agents.list() failed, timed out, or is unsupported. */
  unavailable: boolean;
}
```

> **Fail-Closed Load Rule:**
> - Active load = count of non-archived agents where `status === "running" || status === "initializing" || attentionReason === "permission"`.
> - If `unavailable === true`, OR `hasMore === true` (so true active count is unknown and may already equal or exceed `maxConcurrent`), the host is disqualified from automatic selection with `LOAD_UNAVAILABLE`.

### 4.3 Output (`RoutePlanResult`)

3-way discriminated verdict so the coordinator never confuses staying in the current interactive session with spawning a background `self` worktree:

```ts
export type RouteDisqualificationCode =
  | "EXPLICIT_TARGET_MISMATCH"   // another host was explicitly pinned via targetServerId
  | "NODE_OFFLINE"               // missing, disabled, offline, connecting, or error
  | "NODE_APP_ONLY_UNAVAILABLE"  // app-only or peer-observed without verified daemon link
  | "NODE_IDENTITY_MISMATCH"     // remote self.serverId failed verification
  | "HOST_RESERVED"              // role === "reserved" or effective maxConcurrent === 0
  | "HOST_DRAINING"              // drain === true
  | "PROJECT_NOT_FOUND"          // project absent from target live projects.list()
  | "PROJECT_AMBIGUOUS"          // multiple projects match on target host
  | "PROJECT_BLOCKED"            // matched in local blocks.json (host-level-guardrail)
  | "CAPABILITY_UNAVAILABLE"     // 0 ready providers, or requested provider/model/mode missing
  | "OS_MISMATCH"                // requiredOs set and host os is missing or different
  | "ARCH_MISMATCH"              // requiredArch set and host arch is missing or different
  | "TAG_MISMATCH"               // one or more requiredTags missing
  | "LOAD_UNAVAILABLE"           // agents.list() failed, timed out, or truncated (hasMore === true)
  | "AT_CAPACITY"                // activeCount >= maxConcurrent
  | "SELF_DISPATCH_DISABLED";    // allowSelfDispatch === false for self

export interface RouteCandidateEvaluation {
  serverId: string;
  hostName: string;
  eligible: boolean;
  disqualifications: RouteDisqualificationCode[]; // empty iff eligible === true
  effectiveRole: HostRole;
  effectiveOs?: HostOs;
  effectiveArch?: HostArch;
  routeKind?: "direct" | "tailscale" | "relay" | "unknown";
  activeCount?: number;
  maxConcurrent: number;
  utilizationRatio?: number;      // activeCount / maxConcurrent (only when eligible)
  projectAffinityRank?: number;   // 0-based index in projectAffinity list if matched
  preferredTagMatches: number;
  resolvedProject?: { projectId: string; name: string; rootPath: string; kind: "git" | "non_git" | "directory" };
}

export type RoutePlanResult =
  | {
      action: "stay_in_session";
      reasonCode: "LOCAL_STATE_REQUIRED" | "LOCAL_EXECUTION_HINT";
      reason: string;
      trustBoundary: "coordinator-local-policy";
      candidates: RouteCandidateEvaluation[];
    }
  | {
      action: "dispatch";
      selectedServerId: string;
      selectedHostName: string;
      isSelf: boolean;
      resolvedProject: { projectId: string; name: string; rootPath: string; kind: "git" | "non_git" | "directory" };
      matchedRules: string[];     // human-readable ordered explanation of why winner beat alternatives
      trustBoundary: "coordinator-local-policy";
      candidates: RouteCandidateEvaluation[]; // winner first, then remaining eligible in rank order, then disqualified
    }
  | {
      action: "blocked";
      reasonCode:
        | "LOCAL_STATE_CONFLICT"
        | "EXPLICIT_TARGET_UNAVAILABLE"
        | "PROJECT_REQUIRED"
        | "NO_ELIGIBLE_HOST";
      reason: string;
      trustBoundary: "coordinator-local-policy";
      candidates: RouteCandidateEvaluation[];
    };
```

---

## 5. Deterministic Decision Algorithm (`planRoute`)

Given `(request, nodes, blocks, policy, loadByServerId, selfServerId)`:

### Stage 0 — Local Session vs Remote Conflict Check

1. **Local-state conflict check (fail-closed):**
   If `request.requiresLocalState === true`:
   - If `request.targetServerId` is set and `request.targetServerId !== selfServerId` → return `action: "blocked"`, `reasonCode: "LOCAL_STATE_CONFLICT"` (explain that local unpushed changes must be committed/pushed before targeting a remote host).
   - If `request.requiredOs` is set and does not match `self`'s effective OS, OR `request.requiredArch` is set and does not match `self`'s effective arch, OR `request.provider`/`model`/`modeId` is unavailable on `self` → return `action: "blocked"`, `reasonCode: "LOCAL_STATE_CONFLICT"` (cannot satisfy remote environment constraints without syncing local changes).
   - Otherwise → return `action: "stay_in_session"`, `reasonCode: "LOCAL_STATE_REQUIRED"`.
2. **Explicit local hint:**
   If `request.executionHint === "local"` AND no `targetServerId` AND no platform/tag/provider requirement that excludes `self` → return `action: "stay_in_session"`, `reasonCode: "LOCAL_EXECUTION_HINT"`.
3. **Project requirement for dispatch:**
   If `request.project` is empty/omitted at this point → return `action: "blocked"`, `reasonCode: "PROJECT_REQUIRED"`.

### Stage 1 — Hard Eligibility Filters (Fail-Closed, All Hosts Evaluated)

Evaluate every known node with a non-null `serverId` and collect **all** applicable disqualification codes (do not stop at the first failure so diagnostics remain complete):

1. **Explicit target pin (`targetServerId`):**
   - Any node with `node.serverId !== request.targetServerId` gets `EXPLICIT_TARGET_MISMATCH`.
   - If `request.targetServerId` is not present in `nodes` at all, synthesize a disqualified candidate entry with `NODE_OFFLINE`.
   - **Never silently substitute another host when `targetServerId` is specified.**
2. **Link & liveness:**
   - Reuse `checkTargetRoute({ selfServerId, targetServerId: node.serverId, node })`: maps to `NODE_APP_ONLY_UNAVAILABLE` or `NODE_OFFLINE`.
   - Peer-observed nodes (no direct daemon link from coordinator) get `NODE_APP_ONLY_UNAVAILABLE`.
   - Failed identity verification gets `NODE_IDENTITY_MISMATCH`.
3. **Self-dispatch gate:**
   - If `node.serverId === selfServerId` and `request.allowSelfDispatch === false` and `request.targetServerId !== selfServerId` → `SELF_DISPATCH_DISABLED`.
4. **Role, drain & capacity ceiling:**
   - Effective `role`: `policy.role ?? (isSelf ? "coordinator" : "worker")`.
   - Effective `maxConcurrent`: `policy.maxConcurrent ?? (effectiveRole === "reserved" ? 0 : effectiveRole === "coordinator" ? defaults.coordinatorMaxConcurrent : defaults.workerMaxConcurrent)`.
   - If `effectiveRole === "reserved"` or `maxConcurrent === 0` → `HOST_RESERVED` (unless overridden? **No:** `maxConcurrent === 0` / `reserved` always blocks even on explicit pin unless user changes host config; clear error explains why).
   - If `policy.drain === true` → `HOST_DRAINING` (explicit `targetServerId` does **not** bypass `drain`; user un-drains or clears flag to resume).
5. **Live project & blocklist:**
   - Resolve `request.project` against `node.capabilities?.projects ?? []` via existing `resolveTargetProject()`:
     - `PROJECT_NOT_FOUND` or `PROJECT_AMBIGUOUS` on failure.
   - Check `blocks` against `[request.project, resolved.projectId, resolved.name, resolved.rootPath]` → `PROJECT_BLOCKED`.
6. **Provider / model / mode capability:**
   - Validate via existing provider matching semantics (`ready === true`, requested `provider`, `model`, `modeId` supported) → `CAPABILITY_UNAVAILABLE`. (Automatically disqualifies 0-provider hosts like `truenas`.)
7. **Platform & tags:**
   - Effective `os` = `isSelf ? (policy.os ?? capabilities?.os) : policy.os`.
   - Effective `arch` = `isSelf ? (policy.arch ?? capabilities?.arch) : policy.arch`.
   - If `request.requiredOs` is set and `effectiveOs !== request.requiredOs` → `OS_MISMATCH`.
   - If `request.requiredArch` is set and `effectiveArch !== request.requiredArch` → `ARCH_MISMATCH`.
   - If any tag in `request.requiredTags` is absent from `policy.tags` → `TAG_MISMATCH`.
8. **Live load & capacity:**
   - Look up `load = loadByServerId.get(node.serverId)`.
   - If `!load || load.unavailable || load.hasMore` → `LOAD_UNAVAILABLE`.
   - Else if `load.activeCount >= maxConcurrent` → `AT_CAPACITY`.

If **zero** hosts are eligible:
- If `request.targetServerId` was set → return `action: "blocked"`, `reasonCode: "EXPLICIT_TARGET_UNAVAILABLE"`, with that host's exact `disqualifications`.
- Otherwise → return `action: "blocked"`, `reasonCode: "NO_ELIGIBLE_HOST"`, with all evaluated `candidates`.

### Stage 2 — Deterministic Soft Ranking (Strict Lexicographic Comparator)

Sort all eligible hosts using a fixed, explainable 7-step comparator (no arbitrary numeric weights, no randomness):

1. **Project affinity:** If `policy.projectAffinity` matches `request.project` (by exact `projectId` or lowercased project `name`), lower index in the configured preference list wins; hosts not in the list sort after listed hosts.
2. **Offload / coordinator bias:**
   - Determine effective offload preference:
     - `request.executionHint === "offload"` → prefer remote workers over `self`.
     - `request.executionHint === "local"` → prefer `self` over remote workers (only reached if Stage 0 didn't stay in session).
     - `request.executionHint === "any"` (default) → use `policy.defaults.preferOffload` (`true` prefers remote `worker` hosts over `coordinator`/`self`).
3. **Preferred tag matches:** Higher count of matched `request.preferredTags` wins.
4. **Lowest utilization ratio:** Compare `activeCount / maxConcurrent` using exact integer cross-multiplication (`a.activeCount * b.maxConcurrent - b.activeCount * a.maxConcurrent`) to avoid floating-point drift.
5. **Lowest absolute active count:** Fewer `activeCount` wins when ratios are equal (e.g., `1/2` vs `2/4` prefers `1/2`).
6. **Route quality:** `self` (`0`) / `direct` (`1`) / `tailscale` (`2`) ahead of `relay` (`3`) ahead of `unknown` (`4`).
7. **Stable tie-breaker:** Lexicographic ascending `serverId` (`a.serverId.localeCompare(b.serverId)` using code-unit comparison `a < b ? -1 : a > b ? 1 : 0`).

The first host in sorted order is `selectedServerId`. `matchedRules` records which comparator step(s) separated the winner from the runner-up (or `"Only eligible host"` if 1 candidate survived).

---

## 6. Agent Tool, RPCs & Prompt Integration (`@agentmesh/paseo`)

### 6.1 New Agent Tool: `mesh_plan_task`

- **Read-only:** Creates no workspaces, starts no agents, writes no receipts.
- **Input:** Zod `z.strictObject` matching `RoutePlanRequest` (bounded strings, max 12 tags, validated `serverIdSchema`).
- **Behavior:** Reads live fleet nodes + capabilities, local `blocks.json`, local `routing.json` (`v2`), and live per-host `agents.list({})` load observations (single identity-verified handle per online host, 5-second shared timeout), calls `planRoute()`, and returns `RoutePlanResult`.
- **Hint update in `agent.open.before`:** Guide the coordinator LLM to call `mesh_plan_task` before `mesh_dispatch_task` whenever selecting a host, respect `stay_in_session` and `blocked` verdicts, and never override `blocked` by guessing another host.

### 6.2 New / Updated RPCs

- `mesh.plan-route`: Same input/output contract as `mesh_plan_task` for the Spatial Canvas UI dry-run preview.
- `mesh.routing-policy`: Get/update coordinator-local `routing.json` (`v2`) — `role`, `os`, `arch`, `maxConcurrent`, `drain`, `tags`, `defaults`, and `projectAffinity`.
- `mesh.node-tags`: Retained unchanged for compatibility; mutates `hostsByServerId[serverId].tags`.

### 6.3 Spatial Canvas UI Updates (`MachineInspector` `Config` Tab & `QuickDispatchModal`)

Within the existing 2-tab Spatial Canvas (`Canvas | Projects`), keep the UI intentionally lean (no new top-level tabs):

- **Machine Inspector → `Config` tab · Host Routing Policy card** (with concise `"Coordinator-local policy"` caption):
  - **Role** selector (`Coordinator` | `Worker` | `Reserved`)
  - **OS** selector (`Unset` | `macOS (darwin)` | `Windows (win32)` | `Linux (linux)`) — read-only auto-detected default for `self`; explicit for remote hosts
  - **Arch** selector (`Unset` | `arm64` | `x64`) — read-only auto-detected default for `self`; explicit for remote hosts
  - **Max concurrent** stepper (`0`–`16`, counting running + initializing + waiting permission)
  - **Drain** toggle (pauses new dispatches without disconnecting the daemon)
  - **Role tags** chip editor (existing `0.4.0` editor preserved)
  - *Omitted from `0.5.0` UI:* Per-project affinity toggle (retained in `routing.json` / `mesh.routing-policy` / `planRoute()`).
- **`QuickDispatchModal` · Lean Route Preview:**
  - Add a **`✦ Recommend`** chip alongside the existing explicit target host chips.
  - When **`✦ Recommend`** is selected (or while previewing the selected project), call read-only `mesh.plan-route({ project })` and render a **compact 1-line verdict + reason** (e.g., `Recommended: mac-a · offload bias · load 1/3`) plus a **collapsible `Why?` toggle** that expands the per-host candidate breakdown (active load + exact disqualification codes).
  - Clicking **Dispatch** still sends an explicit `mesh_dispatch_task({ targetServerId: selectedServerId, project, prompt })` in `0.5.0`.
  - *Omitted from `0.5.0` modal UI:* Manual `Execution hint`, `Required OS`, and `Requires unpushed local state` inputs (those stay on `mesh_plan_task` / `mesh.plan-route` for the coordinator LLM).

---

## 7. Acceptance Criteria (`0.5.0`)

Every criterion below maps directly to automated tests in `packages/mesh-core/test/routing.test.ts` (pure unit) and `test/paseo/routing.test.mjs` (Seam 2 server/RPC/tool harness).

### AC-1 · Local-State & Session Verdict (Stage 0)
- **AC-1.1:** `requiresLocalState: true` with no conflicting remote constraints returns `action: "stay_in_session"` (`reasonCode: "LOCAL_STATE_REQUIRED"`), never recommending `mesh_dispatch_task`.
- **AC-1.2:** `requiresLocalState: true` combined with an explicit remote `targetServerId` OR a `requiredOs` that differs from `self` returns `action: "blocked"` (`reasonCode: "LOCAL_STATE_CONFLICT"`), never silently dropping local state or substituting another host.
- **AC-1.3:** `executionHint: "local"` with no remote-only constraints returns `action: "stay_in_session"` (`reasonCode: "LOCAL_EXECUTION_HINT"`).

### AC-2 · Hard Eligibility & Fail-Closed Disqualification (Stage 1)
- **AC-2.1 (Explicit pin strictness):** When `targetServerId` points to an offline, draining, blocked, or missing-project host, `planRoute()` returns `action: "blocked"` (`reasonCode: "EXPLICIT_TARGET_UNAVAILABLE"`) even if other hosts are online and eligible.
- **AC-2.2 (Remote OS/arch honesty):** When `requiredOs: "win32"` is requested, a remote host with no configured `os` in `routing.json` is disqualified with `OS_MISMATCH` (never guessed from paths); a remote host explicitly configured with `os: "win32"` is eligible.
- **AC-2.3 (Load & `waiting_permission`):** A host with `maxConcurrent: 2`, `1` running agent, and `1` idle agent with `attentionReason: "permission"` has `activeCount: 2` and is disqualified with `AT_CAPACITY`.
- **AC-2.4 (Pagination & load failure fail-closed):** A host whose `agents.list()` fails/times out (`unavailable: true`) OR returns `pageInfo.hasMore === true` is disqualified with `LOAD_UNAVAILABLE` — never treated as `0` active agents.
- **AC-2.5 (Zero-provider & reserved hosts):** Hosts with `0` ready providers (e.g., `truenas`) receive `CAPABILITY_UNAVAILABLE`; hosts with `role: "reserved"` or `maxConcurrent: 0` receive `HOST_RESERVED`; hosts with `drain: true` receive `HOST_DRAINING`.
- **AC-2.6 (Blocklist & project matching):** Hosts where the project is absent receive `PROJECT_NOT_FOUND`; multiple name matches receive `PROJECT_AMBIGUOUS`; entries in `blocks.json` receive `PROJECT_BLOCKED`.
- **AC-2.7 (Complete diagnostics):** A host failing multiple gates (e.g., `HOST_DRAINING` + `OS_MISMATCH` + `PROJECT_BLOCKED`) reports **all** applicable codes in `disqualifications`.

### AC-3 · Deterministic Ranking & Tie-Breaking (Stage 2)
- **AC-3.1 (Determinism):** Shuffling input `nodes` order produces byte-identical `RoutePlanResult` (`selectedServerId`, `candidates` order, `matchedRules`).
- **AC-3.2 (Offload bias):** With `preferOffload: true`, when both `self` (`coordinator`, `0/2`) and `mac-a` (`worker`, `1/3`) are eligible and have no project affinity difference, `mac-a` wins to keep the coordinator laptop free.
- **AC-3.3 (Coordinator fallback):** When all remote workers are offline or at capacity and `allowSelfDispatch: true`, `self` is selected with `action: "dispatch"`, `isSelf: true`. When `allowSelfDispatch: false`, `self` receives `SELF_DISPATCH_DISABLED` and result is `blocked`.
- **AC-3.4 (Utilization ratio):** Between eligible workers `A` (`1/2 = 0.50`) and `B` (`1/4 = 0.25`), `B` wins; between `C` (`1/2 = 0.50`) and `D` (`2/4 = 0.50`), `C` wins on lower absolute active count.
- **AC-3.5 (Project affinity & preferred tags):** Configured `projectAffinity` outranks offload bias and load among eligible hosts; `preferredTags` breaks ties ahead of utilization ratio; `direct` > `tailscale` > `relay` > `unknown` breaks equal-load ties; lexicographic `serverId` is final tie-breaker.

### AC-4 · Storage Compatibility, Security & Privacy
- **AC-4.1 (`v1` → `v2` upgrade):** An existing `0.4.0` `routing.json` (`version: 1`, `tagsByServerId`) loads seamlessly with all tags preserved; `mesh.node-tags` continues working without wiping `role`/`os`/`arch`/`maxConcurrent`/`drain`.
- **AC-4.2 (Legacy isolation):** Files under `~/.paseo/plugins/agentmesh/` are untouched.
- **AC-4.3 (Zero secret leakage):** `mesh_plan_task` and `mesh.plan-route` never emit `targetDescription`, IPs, raw URLs, tokens, or raw error strings; identity verification fails closed on `serverId` mismatch.
- **AC-4.4 (Read-only guarantee):** Calling `mesh_plan_task` / `mesh.plan-route` never invokes `workspaces.create`, `agents.create`, or writes to `dispatch-receipts-v3.json`.

### AC-5 · Verification Gates
- `npm run typecheck` passes with exit code `0`.
- `npm test` passes including new `packages/mesh-core/test/routing.test.ts` and `test/paseo/routing.test.mjs` suites.
- `npm run package:paseo -- <empty-dir>` passes all boundary, bundle, and React Native import checks (`packages/mesh-core` stays host-agnostic; `client/` uses RN + Paseo theme tokens only).
