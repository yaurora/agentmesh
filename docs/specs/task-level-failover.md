# Task-Level Lease & Epoch Failover Specification (`0.6.0`)

- **Status:** Implemented · `0.6.0`
- **Scope:** `@agentmesh/core` (`failover.ts` + `excludeServerIds` in `routing.ts`) + `@agentmesh/paseo` (`shared/failover.ts`, `server/failover.ts`, `mesh_failover_*` MCP tools & `mesh.failover-*` RPCs)
- **Builds On:** [ADR-0018](adr/0018-pure-paseo-full-mesh.md), [ADR-0019](adr/0019-task-level-lease-failover.md), [Deterministic Task Routing (`0.5.0`)](deterministic-task-routing.md), and [Automatic Task Dispatch (`0.5.1`)](automatic-task-dispatch.md)

---

## 1. Goal & Boundaries

Provide opt-in, automatic **task-level** failover when any worker host shuts down, sleeps, or disconnects mid-task:

- **Re-runs from base commit** in a fresh isolated worktree/directory on another eligible Paseo host (mid-run uncommitted code checkpoints are out of scope).
- **Zero new infrastructure** by default: uses coordinator-local atomic JSON CAS (`~/.paseo/plugins/agentmesh-v2/failover.json`).
- **Pluggable `FailoverStore` CAS contract** (`read()` / `cas(expectedVersion, next)`) so a shared backend (HTTP+SQLite on TrueNAS/VPS or Durable Object) can be dropped in later for coordinator-loss survivability without rewriting core state transitions.
- **No silent downgrade or duplicate running work:** live `running`/`waiting_permission` tasks renew their lease; `unreachable` tasks wait out `leaseTtlMs + gracePeriodMs`; `class_b` tasks never auto-re-dispatch.

---

## 2. Core Data Model (`@agentmesh/core/src/failover.ts`)

### 2.1 Policy & Effect Class

```ts
export type FailoverEffectClass = "class_a" | "class_b";

export interface FailoverPolicy {
  effectClass: FailoverEffectClass; // default: "class_a"
  leaseTtlMs: number;               // default: 60_000 (range: 1_000 .. 3_600_000)
  gracePeriodMs: number;            // default: 30_000 (range: 0 .. 3_600_000)
  maxAttempts: number;              // default: 3      (range: 1 .. 10)
}
```

### 2.2 Task & Attempt States

- **Task states:** `queued | leased | waiting_for_host | completed | failed | needs_review | exhausted | cancelled`
- **Attempt states:** `active | completed | failed | not_started | unreachable | fenced`
- **Stale cleanup states:** `pending | archived | not_running | cleanup_failed | skipped`
- **Deterministic attempt IDs:** `attemptId = "${taskId}-e${epoch}"`, `idempotencyKey = "fo-${taskId}-e${epoch}"` (guaranteed unique per fencing epoch and compatible with `dispatch.ts` idempotency rules).

### 2.3 `FailoverStore` CAS Contract

```ts
export interface FailoverStoreSnapshot {
  version: number;
  tasks: Record<string, FailoverTask>;
}

export interface FailoverStore {
  readonly mode: "coordinator-local-cas" | "shared-cas";
  read(): Promise<FailoverStoreSnapshot>;
  cas(expectedVersion: number, next: FailoverStoreSnapshot): Promise<
    | { ok: true; version: number }
    | { ok: false; reason: "VERSION_CONFLICT" }
  >;
}
```

Corrupt/oversized/unreadable files (non-`ENOENT`) **fail closed** by throwing — never silently swallowed into an empty store.

---

## 3. State Machine & Watchdog Algorithm

### 3.1 `evaluateLeaseTick(task, probe, now)` (Pure, Deterministic)

Given an active `leased` task with `currentAttempt` and live `probe` (`running | waiting_permission | completed | failed | not_started | unreachable`):

| Task State | Probe | Condition | Decision |
| --- | --- | --- | --- |
| Terminal (`completed`/`failed`/`needs_review`/`exhausted`/`cancelled`) | any | — | `noop` |
| `waiting_for_host` | — | `attemptsUsed < maxAttempts` | `retry_waiting` (re-attempt dispatch with `excludeServerIds`) |
| `leased` | `completed` | — | `complete` (record sanitized `outcomeExcerpt`) |
| `leased` | `running` / `waiting_permission` | — | `renew` (extend `leaseExpiresAt = now + leaseTtlMs`, clear `graceStartedAt`) |
| `leased` | `unreachable` | `now < leaseExpiresAt + gracePeriodMs` | `wait_grace` (record `graceStartedAt`, NEVER re-dispatch) |
| `leased` | `unreachable` | `now >= leaseExpiresAt + gracePeriodMs` and `effectClass === "class_b"` | `needs_review` (`CLASS_B_NO_AUTO_FAILOVER`) |
| `leased` | `unreachable` | `now >= leaseExpiresAt + gracePeriodMs` and `attemptsUsed >= maxAttempts` | `exhausted` (`MAX_ATTEMPTS_EXCEEDED`) |
| `leased` | `unreachable` | `now >= leaseExpiresAt + gracePeriodMs` and `class_a` and budget left | `failover` (fence `epoch`, increment `epoch + 1`, exclude failed/unreachable host) |
| `leased` | `not_started` / `failed` | `effectClass === "class_b"` | `needs_review` (`CLASS_B_NO_AUTO_FAILOVER`) |
| `leased` | `not_started` / `failed` | `attemptsUsed >= maxAttempts` | `exhausted` (`MAX_ATTEMPTS_EXCEEDED`) |
| `leased` | `not_started` / `failed` | `class_a` and budget left | `failover` (fence `epoch`, increment `epoch + 1`, exclude failed host) |

> **Epoch Fencing Invariant:** `isStaleEpoch(task, attemptEpoch)` returns `attemptEpoch < task.epoch`. Any late observation or completion from an older epoch is ignored and cannot overwrite the active winner.

> **Waiting-for-host budget rule:** When `failover` bumps `epoch` and fences the dead attempt, if `dispatch({ targetServerId: "auto", excludeServerIds })` fails with `ROUTE_BLOCKED`, `ROUTE_LOAD_UNAVAILABLE`, or `ROUTE_CAPACITY_CHANGED`, the task transitions to `waiting_for_host` **without** incrementing `attemptsUsed`. It retries on subsequent watchdog ticks once an eligible host returns. If **all** known hosts were excluded because of transient unavailability during `waiting_for_host`, retries may re-include previously unreachable hosts once their cooldown passes (actually: keep excluding explicitly `failed` hosts unless all hosts are excluded — wait: keep `excludeServerIds` simple and deterministic: exclude the immediately failed/unreachable host(s) for the failover hop; on `waiting_for_host`, probe with the same exclusions first, and only clear `unreachable` exclusions after no other host exists and a full cooldown elapsed so a recovered worker can serve again without getting permanently blacklisted!). That's super clean and honest.

### 3.2 Stale Attempt Cleanup on Returning Hosts

For any entry in `task.fencedAttempts[]` where `cleanupStatus === "pending"`:
- Watchdog probes `dispatcher.status({ idempotencyKey: fenced.idempotencyKey }, paseo)`.
- If `unreachable`: keep `pending` (retry on later tick).
- If `not_started` / `completed` / `failed`: set `cleanupStatus: "not_running"`.
- If `running` / `waiting_permission`: set `staleDetected: true`, attempt best-effort `target.agents.ref(agentId).archive()` on a verified handle:
  - Success → `cleanupStatus: "archived"`.
  - Missing method or error → `cleanupStatus: "cleanup_failed"` (never silently claim stopped).

---

## 4. Routing Extension (`excludeServerIds`)

Add optional `excludeServerIds?: string[]` (max 32) to:
- `routePlanRequestSchema` (`@agentmesh/core/src/routing.ts`)
- `dispatchRoutingConstraintsSchema` (`@agentmesh/core/src/dispatch.ts` and `shared/repos.ts`)
- `routeDisqualificationCodeSchema`: add `"HOST_EXCLUDED"` so candidate diagnostics explicitly show why a previously failed/unreachable host was skipped.

---

## 5. RPCs & MCP Tools (`@agentmesh/paseo`)

- `mesh.failover-dispatch` / `mesh_failover_dispatch`: Opt-in submit with `{ project, prompt, taskId?, provider?, model?, modeId?, effort?, role?, title?, routing?, policy? }`.
  - Fails closed immediately on `ROUTE_STAY_IN_SESSION`, `DISPATCH_CONFIG_INVALID`, or `PROJECT_BLOCKED` (zero retries, zero store mutation).
  - Returns task snapshot including `storeMode: "coordinator-local-cas"`, `epoch`, `state`, `currentAttempt`, `attemptsUsed`, and `fencedAttempts`.
- `mesh.failover-status` / `mesh_failover_status`: Returns task state, active attempt, fenced attempts (with `staleDetected` and `cleanupStatus`), and `lastErrorCode` / `outcomeExcerpt`.
- `mesh.failover-list`: Returns up to 200 recent failover tasks.
- `mesh.failover-cancel` / `mesh_failover_cancel`: Fences any active attempt (`cleanupStatus: "pending"`), stops future watchdog retries, and marks task `cancelled`.

---

## 6. Watchdog Lifecycle & Cleanup

- Single-flight guard (`if (ticking) return`) prevents overlapping probe/failover sweeps.
- Starts lazily on the first RPC/tool call carrying a live `paseo` handle (default poll interval `10_000 ms`, timer `.unref()`).
- Stops cleanly in `contribute()` dispose callback (`clearInterval` + abort).
- Exposes `tick(paseo)` directly for deterministic unit/Seam 2 testing without real sleeps.

---

## 7. Acceptance Criteria

1. **Worker outage auto-failover (`class_a`):** Unreachable worker holds during `leaseTtlMs + gracePeriodMs`, then bumps `epoch`, fences old attempt, excludes unreachable host, and auto-dispatches epoch 2 on another healthy host.
2. **Stale worker return fencing:** Returning epoch 1 attempt is detected, never overwrites epoch 2, and is archived best-effort (`cleanupStatus: "archived"` or `"cleanup_failed"`).
3. **`class_b` fail-closed:** Expired or failed `class_b` task transitions to `needs_review` with zero re-dispatch.
4. **No eligible alternative host:** Transitions to `waiting_for_host` without consuming `maxAttempts`, and automatically resumes once another eligible host appears (or recovers after cooldown).
5. **Budget exhaustion:** After `maxAttempts` actual dispatch attempts fail/expire, transitions to `exhausted`.
6. **Non-retryable submit failures:** `ROUTE_STAY_IN_SESSION`, `DISPATCH_CONFIG_INVALID`, and `PROJECT_BLOCKED` fail closed immediately with zero task creation.
7. **Corrupt store fail-closed:** Malformed `failover.json` throws / returns error without silently resetting to empty.
8. **Cancel safety:** `mesh_failover_cancel` fences the active attempt and stops all future re-dispatches.
9. **Zero secret leakage:** No URLs, IPs, tokens, `targetDescription`, or raw remote error messages in any output.
10. **Checks:** `npm run typecheck`, `npm test`, and `npm run package:paseo -- <empty-dir>` pass cleanly.
