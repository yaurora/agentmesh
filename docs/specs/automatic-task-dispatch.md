# Automatic Task Dispatch Specification (`0.5.1`)

- **Status:** Implemented · `0.5.1`
- **Scope:** `@agentmesh/core` (`dispatch.ts` auto-intent digest & receipt contracts) + `@agentmesh/paseo` (`mesh_dispatch_task` / `mesh.dispatch` accepting `targetServerId: "auto"`, serialized live load & eligibility re-check, `QuickDispatchModal` atomic auto-dispatch)
- **Builds On:** [ADR-0018 — Pure Paseo Full-Mesh](../adr/0018-pure-paseo-full-mesh.md) and [Deterministic Task Routing (`0.5.0`)](deterministic-task-routing.md)

---

## 1. Goal & Architectural Boundary

In `0.5.0`, routing is strictly read-only (`mesh_plan_task` / `mesh.plan-route`) and `mesh_dispatch_task` requires a concrete `serverId`. That creates a small TOCTOU window between planning and dispatching—especially when the coordinator LLM fans out multiple independent tasks or when external agents start on a worker between `mesh_plan_task` and `mesh_dispatch_task`.

`0.5.1` closes that gap by permitting **`targetServerId: "auto"`** in `mesh_dispatch_task` / `mesh.dispatch`:

1. **No TTL capacity-reservation ledger:** Reservations drift whenever agents are created directly in Paseo UI or from another daemon. Instead, `0.5.1` performs planning **and** a **single-handle live load + eligibility re-check** strictly inside `dispatch.ts`'s existing `serialized()` queue right before `workspaces.create()`.
2. **No silent fallback or hidden retries:** Every failure boundary—offline host, draining host, `stay_in_session`, `blocked`, corrupt `blocks.json`/`routing.json`, `agents.list()` error/timeout, `pageInfo.hasMore === true`, or identity mismatch—**stops fail-closed** with a structured error code and zero remote side effects.
3. **Strict idempotency for `"auto"` retries:** Retrying the same `idempotencyKey` with `targetServerId: "auto"` reuses the existing confirmed receipt (or holds `DISPATCH_OUTCOME_UNKNOWN`) without ever re-running `planRoute()` or dispatching a duplicate agent on another machine.

---

## 2. Explicit Scope, Compatibility & Non-Goals

| Item | Disposition | Rationale |
| --- | --- | --- |
| `targetServerId: "auto"` + optional routing constraints on `mesh_dispatch_task` / `mesh.dispatch` | **In scope (`0.5.1`)** | Atomically plans + revalidates load inside the serialized dispatch queue before workspace creation. |
| Serialized live `agents.list()` + policy/blocklist re-check on winner handle | **In scope (`0.5.1`)** | Closes TOCTOU gap accurately without introducing drift-prone local reservation ledgers. |
| Backward-compatible receipt schema (`dispatch-receipts-v3.json`) | **In scope (`0.5.1`)** | Adds optional `selectionMode` and `matchedRules` to receipts; existing `0.3.x–0.5.0` receipts remain valid without migration. |
| `QuickDispatchModal` sending `targetServerId: "auto"` in `✦ Recommend` mode | **In scope (`0.5.1`)** | Keeps the lean `✦ Recommend` + 1-line preview + collapsible `Why?` UI while making the final click atomic. |
| Explicit `targetServerId: "<serverId>"` manual dispatch | **Preserved (policy-aligned)** | Explicit host pins remain intentional user overrides while enforcing `blocks.json`, coordinator-local `drain` and `reserved` (`maxConcurrent === 0`) policy (aligned with `deterministic-task-routing.md` Stage 1.4), identity verification, live project resolution, and ready provider checks. |
| Separate TTL capacity-reservation ledger | **Non-goal** | Drifts against out-of-band Paseo sessions; serialized live re-check is the source of truth. |
| Automatic failover / re-dispatch on `failed` tasks | **Disabled (unchanged)** | Failed remote runs may have partial side effects; requires explicit confirmation and a new `attemptId` + `idempotencyKey`. |
| Multi-task parallel DAGs / dependency graphs | **Non-goal (ADR-0018)** | Coordinator LLM / Paseo / Verikeel owns task decomposition and dependencies. |

---

## 3. Input, Receipt & Error Contract

### 3.1 `mesh_dispatch_task` / `mesh.dispatch` Input Extension

```ts
// targetServerId accepts either a concrete serverId OR literal "auto"
targetServerId: z.union([z.literal("auto"), serverIdSchema]),

// Optional routing constraints — ONLY permitted when targetServerId === "auto"
// (Passing routing constraints with a concrete serverId fails closed with DISPATCH_CONFIG_INVALID
// so callers never assume a concrete pin was filtered by OS/tags.)
routing?: z.strictObject({
  executionHint: routeExecutionHintSchema.optional(),
  requiresLocalState: z.boolean().optional(),
  requiredOs: hostOsSchema.optional(),
  requiredArch: hostArchSchema.optional(),
  requiredTags: z.array(nodeTagSchema).max(12).optional(),
  preferredTags: z.array(nodeTagSchema).max(12).optional(),
  allowSelfDispatch: z.boolean().optional(),
}).optional(),
```

> **Validation rule:**
> - If `targetServerId !== "auto"` and `routing` is provided → fail closed with `DISPATCH_CONFIG_INVALID` ("Routing constraints apply only when targetServerId is 'auto'.").
> - If `targetServerId === "auto"` and `cwd` is provided → fail closed with `DISPATCH_CONFIG_INVALID` ("Explicit cwd cannot be combined with targetServerId: 'auto'; let the router resolve the live project path per host.").

### 3.2 New Fail-Closed Error Codes (`dispatchErrorCodeSchema`)

Additive enum values alongside existing `0.3.0–0.5.0` codes:

| Error Code | Trigger | Side Effects |
| --- | --- | --- |
| `ROUTE_STAY_IN_SESSION` | `planRoute()` returned `action: "stay_in_session"` (`LOCAL_STATE_REQUIRED` or `LOCAL_EXECUTION_HINT`). | None (no receipt, no workspace). |
| `ROUTE_BLOCKED` | `planRoute()` returned `action: "blocked"` (`LOCAL_STATE_CONFLICT`, `NO_ELIGIBLE_HOST`, etc.). | None (no receipt, no workspace). |
| `ROUTE_LOAD_UNAVAILABLE` | Winner's live `agents.list({})` re-check failed, timed out, was unsupported, or returned `pageInfo.hasMore === true`. | None (no receipt, no workspace). |
| `ROUTE_CAPACITY_CHANGED` | Between `planRoute()` and the single-handle re-check, the winner hit `activeCount >= maxConcurrent`, entered `drain`, or became `reserved`. | None (no receipt, no workspace). |

When `ok: false` with any `ROUTE_*` code (or `ok: true` with `selectionMode: "auto"`), the response optionally includes a sanitized `routeSummary`:

```ts
routeSummary?: {
  selectionMode: "auto";
  matchedRules?: string[];
  reasonCode?: string;
  candidatesCount: number;
  eligibleCount: number;
}
```

### 3.3 Idempotency & Receipt Compatibility (`dispatch-receipts-v3.json`)

To guarantee that retrying `{ targetServerId: "auto", idempotencyKey: "k1", ... }` **never** re-routes to a second machine and **never** falsely triggers `DISPATCH_CONFLICT`:

1. **`DispatchReceipt` additive optional fields:**
   - `selectionMode?: "explicit" | "auto"` (omitted in `0.3.x–0.5.0` receipts, treated as `"explicit"`).
   - `targetServerId`: **always stores the concrete resolved `serverId`** (so `mesh_task_status` reconciliation and receipt UIs work unchanged).
2. **`computeDispatchDigest()` rules:**
   - For `"explicit"` dispatches: digest input is unchanged from `0.5.0` (100% byte-identical for all existing receipts).
   - For `"auto"` dispatches: digest is computed over the normalized caller intent with `targetServerId: "auto"` and normalized `routing` constraints (excluding the dynamically chosen concrete `serverId`).
3. **`resolveDispatchReceipt()` rules (runs FIRST inside `serialized()`, BEFORE calling `planRoute()`):**
   - Look up `existing = store.receipts[idempotencyKey]`.
   - If `existing` exists:
     - Compare `existingMode = existing.selectionMode ?? "explicit"` vs `intentMode = intent.targetServerId === "auto" ? "auto" : "explicit"`.
     - If `existingMode !== intentMode`, OR `existing.normalizedConfigDigest !== digest`, OR `taskId`/`attemptId`/`project` differ, OR (`existingMode === "explicit"` and `existing.targetServerId !== intent.targetServerId`) → return **`DISPATCH_CONFLICT`**.
     - If `existing.status !== "confirmed"` (i.e., `pending`, `unknown`, `failed`) → return **`DISPATCH_OUTCOME_UNKNOWN`** (hold fail-closed; caller must reconcile via `mesh_task_status`, NEVER re-route!).
     - If `existing.status === "confirmed"` → check `blocks.isBlocked(existing.targetServerId, [existing.project])` (preserve existing blocklist guardrail), then return **`{ ok: true, reused: true, receipt: existing }`**.

---

## 4. Serialized Execution Flow (`targetServerId: "auto"`)

All steps execute sequentially inside `dispatch.ts`'s `serialized()` queue:

```
1. Validate input (strict Zod + reject routing with explicit host + reject cwd with "auto")
2. Load receipts store (fail closed on corrupt JSON — never swallow into empty store)
3. resolveDispatchReceipt(intent, existing):
   - "reject" -> DISPATCH_CONFLICT (stop)
   - "hold"   -> DISPATCH_OUTCOME_UNKNOWN (stop; never re-route)
   - "reuse"  -> verify blocks.isBlocked(existing.targetServerId) -> return reused receipt (stop)
4. Load routing.json + blocks.json strictly (fail closed DISPATCH_CONFIG_INVALID on corrupt store)
5. Run routing.plan(routeRequest, paseo):
   - "stay_in_session" -> return ROUTE_STAY_IN_SESSION (stop; zero side effects)
   - "blocked"         -> return ROUTE_BLOCKED (stop; zero side effects)
   - "dispatch"        -> winner = plan.selectedServerId
6. Open ONE scoped handle to winner (paseo if isSelf, else paseo.hosts.client(winner)):
   a. If !isSelf: call target.hosts.list() and verify remoteDir.self.serverId === winner
      -> mismatch => NODE_IDENTITY_MISMATCH (stop)
   b. Re-read live policy & blocks for winner:
      -> if drain || reserved || maxConcurrent === 0 => ROUTE_CAPACITY_CHANGED (stop)
      -> if blocked => PROJECT_BLOCKED (stop)
   c. Re-read live capabilities & resolve project on winner:
      -> resolveTargetProject() + blocks check + mapPaseoAgentCreateOptions()
      -> any failure => exact errorCode (PROJECT_NOT_FOUND / PROJECT_BLOCKED / CAPABILITY_UNAVAILABLE)
   d. Live load re-check on THIS SAME verified handle:
      -> call target.agents.list({}) within CAPABILITY_TIMEOUT_MS (5s)
      -> if missing method, error, timeout, or pageInfo.hasMore === true => ROUTE_LOAD_UNAVAILABLE (stop)
      -> activeCount = count(non-archived where status in ["running","initializing"] || attentionReason === "permission")
      -> if activeCount >= effectiveMaxConcurrent => ROUTE_CAPACITY_CHANGED (stop)
7. Persist receipt(status: "pending", selectionMode: "auto", targetServerId: winner, normalizedConfigDigest: autoDigest)
   BEFORE any remote write side effect.
8. Create workspace (fresh worktree for git, directory for non_git) + create agent on the verified handle:
   -> dropped reply / error / missing id => persist status: "unknown" (DISPATCH_OUTCOME_UNKNOWN) with concrete winner targetServerId
9. Persist receipt(status: "confirmed", workspaceId, agentId) and return { ok: true, reused: false, receipt, routeSummary }.
10. Always dispose scoped remote handle in finally.
```

---

## 5. Failure Behavior Matrix (Zero Silent Degradation)

| Boundary / Fault | Required Behavior | Prohibited Behavior |
| --- | --- | --- |
| `routing.json` or `blocks.json` malformed / oversized / unreadable (non-ENOENT) | Return `ok: false`, `DISPATCH_CONFIG_INVALID` | Catching and falling back to empty policy/allow-all |
| `paseo.hosts.list()` fails | Return `ok: false`, `NODE_OFFLINE` | Guessing a cached host |
| `planRoute()` returns `stay_in_session` | Return `ok: false`, `ROUTE_STAY_IN_SESSION` | Auto-dispatching to `self` worktree |
| `planRoute()` returns `blocked` | Return `ok: false`, `ROUTE_BLOCKED` | Falling back to `self` or first online host |
| Winner `agents.list()` throws, times out, or `hasMore: true` on re-check | Return `ok: false`, `ROUTE_LOAD_UNAVAILABLE` | Treating load as `0` and proceeding |
| Winner hits `activeCount >= maxConcurrent` or `drain: true` on re-check | Return `ok: false`, `ROUTE_CAPACITY_CHANGED` | Proceeding over capacity or silently hopping hosts without re-validating |
| Winner `hosts.list()` reports wrong `serverId` | Return `ok: false`, `NODE_IDENTITY_MISMATCH` | Proceeding with unverified handle |
| `workspaces.create()` or `agents.create()` fails or drops reply | Persist `unknown` receipt bound to concrete `winner`, return `DISPATCH_OUTCOME_UNKNOWN` | Retrying automatically on another host |
| Explicit `targetServerId` points to a host with `drain: true` or `role: "reserved"` / `maxConcurrent: 0` | Return `ok: false`, `ROUTE_BLOCKED` | Bypassing host drain/reserve guardrails without updating coordinator-local policy |
| Duplicate retry of `"auto"` `idempotencyKey` while `pending`/`unknown` | Return `DISPATCH_OUTCOME_UNKNOWN` hold | Re-running `planRoute()` and launching a second agent |

---

## 6. Agent Prompt & Lean UI Updates

1. **`agent.open.before` workflow prompt:**
   - Keep `mesh_plan_task` available for explicit dry-run inspection, and document that `mesh_dispatch_task({ targetServerId: "auto", project, prompt, routing })` performs deterministic routing + serialized live load re-check atomically (and still stops fail-closed on `ROUTE_STAY_IN_SESSION`, `ROUTE_BLOCKED`, `ROUTE_LOAD_UNAVAILABLE`, and `ROUTE_CAPACITY_CHANGED`).
2. **`QuickDispatchModal`:**
   - No new inputs or modal bloat.
   - When `✦ Recommend` is selected, `mesh.plan-route` continues powering the 1-line preview + collapsible `Why?`.
   - Clicking **Dispatch to `<host>`** sends `dispatch({ targetServerId: "auto", project, prompt })` so the server performs the atomic serialized live load re-check, then shows the actual confirmed host from `res.receipt.targetServerId` (e.g., `Dispatched to mac-a (disp-…) · confirmed`).

---

## 7. Acceptance Criteria (`0.5.1`)

Every criterion below must be verified by automated unit tests (`packages/mesh-core/test/dispatch.test.ts`) and Seam 2 tests (`test/paseo/dispatch.test.mjs` / `test/paseo/routing.test.mjs`).

### AC-1 · Input & Config Validation (Fail-Closed)
- **AC-1.1:** `targetServerId: "auto"` with `cwd` supplied returns `DISPATCH_CONFIG_INVALID` with zero remote calls.
- **AC-1.2:** Concrete `targetServerId` combined with `routing` constraints returns `DISPATCH_CONFIG_INVALID` with zero remote calls.
- **AC-1.3:** Corrupt `blocks.json` or corrupt `routing.json` fails closed with `DISPATCH_CONFIG_INVALID` (never silently defaults to allow-all or empty policy).

### AC-2 · Atomic Auto-Dispatch & Serialized Live Load Re-Check
- **AC-2.1 (Happy path):** `mesh_dispatch_task({ targetServerId: "auto", project: "agentmesh", prompt })` selects the deterministic `planRoute()` winner, re-verifies identity and live `agents.list({})` on the winner handle, persists `pending` → `confirmed` with `selectionMode: "auto"` and the concrete `targetServerId`, and creates exactly one workspace + agent.
- **AC-2.2 (Sequential fan-out saturation):** Firing two concurrent `targetServerId: "auto"` dispatches when `mac-a` has `maxConcurrent: 1` (and `0` active) serializes through the queue so Dispatch 1 lands on `mac-a` and Dispatch 2 observes `mac-a` at `1/1` and routes to the next eligible host (or returns `ROUTE_BLOCKED` if none remain) — never over-committing `mac-a` to `2/1`.
- **AC-2.3 (External load TOCTOU catch):** If an external agent starts on the winner between Step 5 (`planRoute`) and Step 6d (single-handle `agents.list` re-check), bringing `activeCount >= maxConcurrent` (including an `idle` agent with `attentionReason: "permission"`), dispatch stops with `ROUTE_CAPACITY_CHANGED` and creates **zero** workspaces, agents, or receipts.
- **AC-2.4 (Re-check load failure / pagination fail-closed):** If the winner's Step 6d `agents.list()` throws, times out, or returns `pageInfo.hasMore === true`, dispatch stops with `ROUTE_LOAD_UNAVAILABLE` with zero remote side effects.
- **AC-2.5 (Planner verdict enforcement):** When `routing: { requiresLocalState: true }` yields `stay_in_session`, dispatch stops with `ROUTE_STAY_IN_SESSION`; when no host is eligible or local state conflicts with `requiredOs`, dispatch stops with `ROUTE_BLOCKED` — zero side effects.

### AC-3 · Idempotency, Hold & Backward Compatibility
- **AC-3.1 (`"auto"` retry reuse):** Retrying the exact same `idempotencyKey` with `targetServerId: "auto"` reuses the `confirmed` receipt even if the original winner is now at capacity or another host has lower load — never re-routing or creating a duplicate agent.
- **AC-3.2 (`"auto"` retry hold on unknown):** If `workspaces.create()` or `agents.create()` drops on `"auto"` dispatch, the stored `unknown` receipt records the concrete `targetServerId`; retrying the same `idempotencyKey` holds with `DISPATCH_OUTCOME_UNKNOWN`, and `mesh_task_status({ idempotencyKey })` reconciles on that concrete host.
- **AC-3.3 (`"auto"` conflict detection):** Reusing an `"auto"` `idempotencyKey` with changed `routing` constraints, changed `prompt`, or switched to an explicit `targetServerId` returns `DISPATCH_CONFLICT`.
- **AC-3.4 (Legacy receipt parity):** Pre-existing `0.3.x–0.5.0` receipts in `dispatch-receipts-v3.json` (lacking `selectionMode`) parse cleanly and continue to reuse/conflict/reconcile identically.

### AC-4 · UI & Verification Gates
- **AC-4.1:** `QuickDispatchModal` in `✦ Recommend` mode dispatches with `targetServerId: "auto"` and displays the confirmed host name from the receipt.
- **AC-4.2:** `npm run typecheck`, `npm test`, and `npm run package:paseo -- <empty-dir>` all pass cleanly with zero secret leakage.
