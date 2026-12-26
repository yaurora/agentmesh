import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  EPHEMERAL_PROJECT_SENTINEL,
  SERVER_ID_RE,
  applyFailoverDispatch,
  areFailoverSubmitInputsEqual,
  buildAttemptIds,
  cancelFailoverTask,
  checkTargetRoute,
  createFailoverTask,
  emptyFailoverStoreSnapshot,
  evaluateLeaseTick,
  failoverStoreSnapshotSchema,
  failoverTaskSpecSchema,
  isTerminalFailoverState,
  recordLateFencedAttempt,
  resolveWaitingExclusions,
  updateFencedAttemptCleanup,
  type FailoverCleanupStatus,
  type FailoverStore,
  type FailoverStoreSnapshot,
  type FailoverTask,
  type FailoverTaskSpec,
} from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { CAPABILITY_TIMEOUT_MS } from "../shared/paseo-capabilities";
import {
  failoverCancelRpc,
  failoverDispatchRpc,
  failoverListRpc,
  failoverStatusRpc,
  type FailoverTaskView,
} from "../shared/failover";
import { STORE_PRUNE_TARGET_BYTES, agentMeshV2Dir, readJsonStore, writeJsonStore } from "./blocks";
import type { Dispatcher } from "./dispatch";
import { readLocalPaseoDirectory } from "./paseo-nodes";

function disposeRemoteSafe(target: PaseoApi | undefined) {
  if (!target || typeof target.dispose !== "function") return;
  try {
    void Promise.resolve(target.dispose()).catch(() => {});
  } catch {
    // Ignore disposal errors.
  }
}

async function withTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Remote operation timed out.")), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openRemoteClient(paseo: PaseoApi, serverId: string, timeoutMs: number): Promise<PaseoApi> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clientPromise = Promise.resolve().then(() => paseo.hosts.client(serverId));
  void clientPromise.then(handle => {
    if (timedOut) disposeRemoteSafe(handle);
    return undefined;
  }, () => undefined);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("Remote client open timed out."));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([clientPromise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const DEFAULT_WATCHDOG_INTERVAL_MS = 10_000;
const DEFAULT_EXCLUSION_COOLDOWN_MS = 30_000;
const MAX_STORED_FAILOVER_TASKS = 500;
const MAX_CLEANUP_RETRIES = 5;

const NON_RETRYABLE_DISPATCH_ERRORS = new Set([
  "ROUTE_STAY_IN_SESSION",
  "DISPATCH_CONFIG_INVALID",
  "PROJECT_BLOCKED",
  "DISPATCH_CONFLICT",
  "REPO_SOURCE_NOT_FOUND",
  "REPO_BUNDLE_TOO_LARGE",
]);

function isDeterministicSourceProvisionFailure(reason: string): boolean {
  return /no usable remote origin URL|transfer service unavailable|create git bundle on source host/i.test(reason);
}

function isNonRetryableDispatchFailure(
  res: Extract<Awaited<ReturnType<Dispatcher["dispatch"]>>, { ok: false }>,
): boolean {
  if (NON_RETRYABLE_DISPATCH_ERRORS.has(res.errorCode)) return true;
  if (res.errorCode === "REPO_PROVISION_FAILED" && isDeterministicSourceProvisionFailure(res.reason)) return true;
  if (
    res.errorCode === "ROUTE_BLOCKED" &&
    (res.routeSummary?.reasonCode === "LOCAL_STATE_CONFLICT" || res.routeSummary?.reasonCode === "PROJECT_REQUIRED")
  ) {
    return true;
  }
  return false;
}

function addMismatchedExclusion(
  task: FailoverTask,
  res: Extract<Awaited<ReturnType<Dispatcher["dispatch"]>>, { ok: false }>,
): FailoverTask {
  const shouldExclude =
    res.errorCode === "NODE_IDENTITY_MISMATCH" ||
    res.errorCode === "PROJECTLESS_UNSUPPORTED" ||
    res.errorCode === "REPO_PATH_CONFLICT" ||
    res.errorCode === "REPO_PROVISION_FAILED";
  const badId = shouldExclude ? (res.routeSummary?.selectedServerId ?? res.receipt?.targetServerId) : undefined;
  if (!badId) return task;
  const excludedServerIds = task.excludedServerIds.includes(badId)
    ? task.excludedServerIds
    : [...task.excludedServerIds, badId].slice(-32);
  const prevFailed = task.failedServerIds ?? [];
  const failedServerIds = prevFailed.includes(badId)
    ? prevFailed
    : [...prevFailed, badId].slice(-32);
  return { ...task, excludedServerIds, failedServerIds };
}

function isPrunableFailoverTask(task: FailoverTask): boolean {
  return isTerminalFailoverState(task.state) &&
    !task.fencedAttempts.some(a => a.cleanupStatus === "pending");
}

function pruneFailoverTasks(
  tasks: Record<string, FailoverTask>,
  protectedIds: ReadonlySet<string>,
  nextVersion: number,
): Record<string, FailoverTask> {
  const out: Record<string, FailoverTask> = { ...tasks };
  const fits = () =>
    Object.keys(out).length <= MAX_STORED_FAILOVER_TASKS &&
    Buffer.byteLength(JSON.stringify({ version: nextVersion, tasks: out }) + "\n", "utf8") <= STORE_PRUNE_TARGET_BYTES;
  if (fits()) return out;

  const evictable = Object.keys(out)
    .filter(id => !protectedIds.has(id) && isPrunableFailoverTask(out[id]!))
    .sort((a, b) => out[a]!.updatedAt - out[b]!.updatedAt || (a < b ? -1 : a > b ? 1 : 0));
  for (const id of evictable) {
    delete out[id];
    if (fits()) break;
  }
  return out;
}

function toTaskView(task: FailoverTask): FailoverTaskView {
  return {
    taskId: task.taskId,
    ...(task.spec.workspaceMode ? { workspaceMode: task.spec.workspaceMode } : {}),
    project: task.spec.project ?? EPHEMERAL_PROJECT_SENTINEL,
    policy: { ...task.policy },
    state: task.state,
    epoch: task.epoch,
    attemptsUsed: task.attemptsUsed,
    ...(task.leaseExpiresAt !== undefined ? { leaseExpiresAt: task.leaseExpiresAt } : {}),
    ...(task.graceStartedAt !== undefined ? { graceStartedAt: task.graceStartedAt } : {}),
    ...(task.waitingSince !== undefined ? { waitingSince: task.waitingSince } : {}),
    excludedServerIds: [...task.excludedServerIds],
    ...(task.failedServerIds && task.failedServerIds.length > 0 ? { failedServerIds: [...task.failedServerIds] } : {}),
    ...(task.currentAttempt ? { currentAttempt: { ...task.currentAttempt } } : {}),
    fencedAttempts: task.fencedAttempts.map(a => ({ ...a })),
    ...(task.lastReasonCode ? { lastReasonCode: task.lastReasonCode } : {}),
    ...(task.lastReason ? { lastReason: task.lastReason } : {}),
    ...(task.outcomeExcerpt ? { outcomeExcerpt: task.outcomeExcerpt } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/**
 * Default coordinator-local atomic JSON CAS store.
 * Swap this implementation for a shared HTTP/SQLite/DO backend to survive coordinator host loss.
 */
export function createLocalJsonFailoverStore(storePath: string): FailoverStore {
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function readUnlocked(): Promise<FailoverStoreSnapshot> {
    const parsed = await readJsonStore(storePath, failoverStoreSnapshotSchema);
    return parsed ?? emptyFailoverStoreSnapshot();
  }

  return {
    mode: "coordinator-local-cas",
    read: () => serialized(() => readUnlocked()),
    cas: (expectedVersion, next) => serialized(async () => {
      const current = await readUnlocked();
      if (current.version !== expectedVersion) {
        return { ok: false as const, reason: "VERSION_CONFLICT" as const };
      }
      const protectedIds = new Set<string>();
      for (const [id, task] of Object.entries(next.tasks)) {
        const prev = Object.hasOwn(current.tasks, id) ? current.tasks[id] : undefined;
        if (!prev || prev.updatedAt !== task.updatedAt || prev.state !== task.state) {
          protectedIds.add(id);
        }
      }
      const nextVersion = current.version + 1;
      const prunedTasks = pruneFailoverTasks(next.tasks, protectedIds, nextVersion);
      const bumped: FailoverStoreSnapshot = failoverStoreSnapshotSchema.parse({
        version: nextVersion,
        tasks: prunedTasks,
      });
      await writeJsonStore(storePath, bumped, { compact: true });
      return { ok: true as const, version: bumped.version };
    }),
  };
}

async function mutateTaskCas(
  store: FailoverStore,
  taskId: string,
  mutator: (existing: FailoverTask | undefined, snap: FailoverStoreSnapshot) => FailoverTask | undefined,
): Promise<FailoverTask | undefined> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const snap = await store.read();
    const existing = Object.hasOwn(snap.tasks, taskId) ? snap.tasks[taskId] : undefined;
    const nextTask = mutator(existing, snap);
    if (nextTask === existing) return existing;
    const nextTasks = { ...snap.tasks };
    if (nextTask === undefined) delete nextTasks[taskId];
    else nextTasks[taskId] = nextTask;
    const res = await store.cas(snap.version, { version: snap.version, tasks: nextTasks });
    if (res.ok) return nextTask;
  }
  throw new Error("CAS conflict limit exceeded while updating failover task.");
}

async function tryArchiveStaleAgent(
  paseo: PaseoApi,
  serverId: string,
  agentId: string,
  timeoutMs = CAPABILITY_TIMEOUT_MS,
): Promise<FailoverCleanupStatus> {
  let directory;
  try {
    directory = await withTimeout(() => readLocalPaseoDirectory(paseo), timeoutMs);
  } catch {
    return "pending";
  }
  const node = directory.nodes.find(n => n.serverId === serverId);
  const route = checkTargetRoute({
    selfServerId: directory.self.serverId,
    targetServerId: serverId,
    node,
  });
  if (!route.ok) return "pending";

  let remote: PaseoApi | undefined;
  try {
    const target = route.isSelf ? paseo : (remote = await openRemoteClient(paseo, serverId, timeoutMs));
    if (!route.isSelf) {
      const remoteDir = await withTimeout(() => target.hosts.list(), timeoutMs);
      const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
        ? remoteDir.self.serverId
        : null;
      if (verifiedId !== serverId) return "cleanup_failed";
    }
    const handle = target.agents.ref(agentId);
    if (typeof handle?.archive !== "function") return "cleanup_failed";
    await withTimeout(() => handle.archive(), timeoutMs);
    return "archived";
  } catch {
    return "pending";
  } finally {
    disposeRemoteSafe(remote);
  }
}

export interface FailoverController {
  submit(
    input: z.output<typeof failoverDispatchRpc.input>,
    paseo: PaseoApi,
  ): Promise<z.output<typeof failoverDispatchRpc.output>>;
  status(
    input: z.output<typeof failoverStatusRpc.input>,
    paseo?: PaseoApi,
  ): Promise<z.output<typeof failoverStatusRpc.output>>;
  list(paseo?: PaseoApi): Promise<z.output<typeof failoverListRpc.output>>;
  cancel(
    input: z.output<typeof failoverCancelRpc.input>,
    paseo?: PaseoApi,
  ): Promise<z.output<typeof failoverCancelRpc.output>>;
  tick(paseo: PaseoApi): Promise<{ checked: number; actions: number }>;
  dispose(): void;
}

export function registerFailover(
  server: PluginServerContext,
  dispatcher: Dispatcher,
  options?: {
    store?: FailoverStore;
    storePath?: string;
    now?: () => number;
    watchdogIntervalMs?: number;
    exclusionCooldownMs?: number;
    remoteTimeoutMs?: number;
    autoStartWatchdog?: boolean;
  },
): FailoverController {
  const store = options?.store ?? createLocalJsonFailoverStore(
    options?.storePath ?? join(agentMeshV2Dir(), "failover.json"),
  );
  const now = options?.now ?? Date.now;
  const watchdogIntervalMs = options?.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
  const exclusionCooldownMs = options?.exclusionCooldownMs ?? DEFAULT_EXCLUSION_COOLDOWN_MS;
  const remoteTimeoutMs = options?.remoteTimeoutMs ?? CAPABILITY_TIMEOUT_MS;
  const autoStartWatchdog = options?.autoStartWatchdog ?? true;

  let disposed = false;
  let ticking = false;
  let submitQueue: Promise<unknown> = Promise.resolve();
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  let lastPaseo: PaseoApi | undefined;

  function serializeSubmit<T>(fn: () => Promise<T>): Promise<T> {
    const next = submitQueue.then(fn, fn);
    submitQueue = next.catch(() => {});
    return next;
  }

  function ensureWatchdog(paseo: PaseoApi) {
    lastPaseo = paseo;
    if (!autoStartWatchdog || disposed || watchdogTimer || watchdogIntervalMs <= 0) return;
    watchdogTimer = setInterval(() => {
      if (disposed || !lastPaseo) return;
      void tick(lastPaseo).catch(() => {});
    }, watchdogIntervalMs);
    watchdogTimer.unref?.();
  }

  function dispose() {
    disposed = true;
    lastPaseo = undefined;
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = undefined;
    }
  }

  async function runAttemptDispatch(
    task: FailoverTask,
    epoch: number,
    excludeServerIds: string[],
    paseo: PaseoApi,
  ) {
    const { attemptId, idempotencyKey } = buildAttemptIds(task.taskId, epoch);
    const mergedRouting = {
      ...(task.spec.routing ?? {}),
      ...(excludeServerIds.length > 0 ? { excludeServerIds: [...new Set(excludeServerIds)].slice(0, 32) } : {}),
    };
    const hasRouting = Object.keys(mergedRouting).length > 0;
    return dispatcher.dispatch({
      targetServerId: "auto",
      ...(task.spec.workspaceMode ? { workspaceMode: task.spec.workspaceMode } : {}),
      ...(task.spec.project ? { project: task.spec.project } : {}),
      prompt: task.spec.prompt,
      taskId: task.taskId,
      attemptId,
      idempotencyKey,
      ...(task.spec.provider ? { provider: task.spec.provider } : {}),
      ...(task.spec.model ? { model: task.spec.model } : {}),
      ...(task.spec.modeId ? { modeId: task.spec.modeId } : {}),
      ...(task.spec.effort ? { effort: task.spec.effort } : {}),
      ...(task.spec.role ? { role: task.spec.role } : {}),
      ...(task.spec.title ? { title: task.spec.title } : {}),
      ...(hasRouting ? { routing: mergedRouting } : {}),
      ...(task.spec.provisionRepo ? { provisionRepo: task.spec.provisionRepo } : {}),
      ...(task.spec.provisionOptions ? { provisionOptions: task.spec.provisionOptions } : {}),
    }, paseo);
  }

  function buildFailoverSpec(input: Parameters<FailoverController["submit"]>[0]): FailoverTaskSpec {
    return {
      ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
      ...(input.project ? { project: input.project } : {}),
      prompt: input.prompt,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.modeId ? { modeId: input.modeId } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.routing ? { routing: input.routing } : {}),
      ...(input.provisionRepo ? { provisionRepo: input.provisionRepo } : {}),
      ...(input.provisionOptions ? { provisionOptions: input.provisionOptions } : {}),
    };
  }

  function toFailoverDispatchOutcome(initialRes: Awaited<ReturnType<Dispatcher["dispatch"]>>) {
    if (initialRes.ok) {
      return {
        ok: true as const,
        serverId: initialRes.receipt.targetServerId,
        ...(initialRes.receipt.workspaceId ? { workspaceId: initialRes.receipt.workspaceId } : {}),
        ...(initialRes.receipt.agentId ? { agentId: initialRes.receipt.agentId } : {}),
      };
    }
    return {
      ok: false as const,
      retryable: true as const,
      reasonCode: initialRes.errorCode,
      reason: initialRes.reason,
      ...(initialRes.receipt?.targetServerId ? { serverId: initialRes.receipt.targetServerId } : {}),
      ...(initialRes.receipt?.workspaceId ? { workspaceId: initialRes.receipt.workspaceId } : {}),
      ...(initialRes.receipt?.agentId ? { agentId: initialRes.receipt.agentId } : {}),
    };
  }

  async function persistInitialFailoverTask(taskId: string, dispatchedTask: FailoverTask) {
    try {
      const saved = await mutateTaskCas(store, taskId, curr => curr ?? dispatchedTask);
      if (!saved) throw new Error("Failed to persist failover task.");
      return {
        ok: true as const,
        reused: saved !== dispatchedTask,
        storeMode: store.mode,
        task: toTaskView(saved),
      };
    } catch {
      return {
        ok: false as const,
        errorCode: "FAILOVER_STORE_INVALID" as const,
        reason: "Failed to persist failover task to store.",
        storeMode: store.mode,
      };
    }
  }

  const submit: FailoverController["submit"] = (input, paseo) => serializeSubmit(async () => {
    ensureWatchdog(paseo);
    const taskId = input.taskId ?? `fo-${randomUUID().slice(0, 12)}`;
    const parsedSpec = failoverTaskSpecSchema.safeParse(buildFailoverSpec(input));
    if (!parsedSpec.success) {
      return {
        ok: false as const,
        errorCode: "DISPATCH_CONFIG_INVALID" as const,
        reason: parsedSpec.error.issues[0]?.message ?? "Invalid failover task specification.",
        storeMode: store.mode,
      };
    }
    const spec = parsedSpec.data;

    let snap: FailoverStoreSnapshot;
    try {
      snap = await store.read();
    } catch {
      return {
        ok: false as const,
        errorCode: "FAILOVER_STORE_INVALID" as const,
        reason: "Local failover store is invalid or unreadable.",
        storeMode: store.mode,
      };
    }

    const existing = Object.hasOwn(snap.tasks, taskId) ? snap.tasks[taskId] : undefined;
    if (existing) {
      if (!areFailoverSubmitInputsEqual(existing, { spec, policy: input.policy })) {
        return {
          ok: false as const,
          errorCode: "DISPATCH_CONFLICT" as const,
          reason: "taskId already exists with different failover task parameters.",
          storeMode: store.mode,
        };
      }
      return { ok: true as const, reused: true, storeMode: store.mode, task: toTaskView(existing) };
    }

    const created = createFailoverTask({ taskId, spec, policy: input.policy }, now());
    const initialRes = await runAttemptDispatch(created, 1, created.excludedServerIds, paseo);
    if (!initialRes.ok && isNonRetryableDispatchFailure(initialRes)) {
      return {
        ok: false as const,
        errorCode: initialRes.errorCode as "ROUTE_STAY_IN_SESSION" | "DISPATCH_CONFIG_INVALID" | "PROJECT_BLOCKED" | "DISPATCH_CONFLICT" | "ROUTE_BLOCKED" | "REPO_SOURCE_NOT_FOUND" | "REPO_BUNDLE_TOO_LARGE" | "REPO_PROVISION_FAILED",
        reason: initialRes.reason,
        storeMode: store.mode,
      };
    }

    const baseForApply = initialRes.ok ? { ...created, epoch: 1 } : addMismatchedExclusion({ ...created, epoch: 1 }, initialRes);
    const dispatchedTask = applyFailoverDispatch(baseForApply, 1, toFailoverDispatchOutcome(initialRes), now());
    return persistInitialFailoverTask(taskId, dispatchedTask);
  });

  async function reconcileFencedAttempts(task: FailoverTask, paseo: PaseoApi): Promise<number> {
    let actions = 0;
    const pending = task.fencedAttempts.filter(a => a.cleanupStatus === "pending");
    for (const att of pending) {
      const statusRes = await dispatcher.status({ idempotencyKey: att.idempotencyKey }, paseo);
      if (!statusRes.ok) {
        if (statusRes.errorCode === "RECEIPT_NOT_FOUND" && !att.agentId) {
          await mutateTaskCas(store, task.taskId, curr =>
            curr ? updateFencedAttemptCleanup(curr, att.attemptId, {
              staleDetected: false,
              cleanupStatus: "not_running",
            }, now()) : undefined);
          actions++;
        }
        continue;
      }
      if (statusRes.state === "unreachable") continue;

      let staleDetected = false;
      let cleanupStatus: FailoverCleanupStatus = "not_running";
      let cleanupAttempts: number | undefined;
      let errorSummary: string | undefined;

      if (statusRes.state === "running" || statusRes.state === "waiting_permission") {
        staleDetected = true;
        if (statusRes.agentId) {
          cleanupAttempts = (att.cleanupAttempts ?? 0) + 1;
          cleanupStatus = await tryArchiveStaleAgent(paseo, statusRes.targetServerId, statusRes.agentId, remoteTimeoutMs);
          if (cleanupStatus === "pending" && cleanupAttempts >= MAX_CLEANUP_RETRIES) {
            cleanupStatus = "cleanup_failed";
            errorSummary = "Stale fenced agent still alive; archive retries exhausted.";
          } else if (cleanupStatus === "cleanup_failed") {
            errorSummary = "Stale fenced agent still alive; archive failed.";
          }
        } else {
          cleanupStatus = "cleanup_failed";
          errorSummary = "Stale fenced agent missing agentId for archive.";
        }
      }

      await mutateTaskCas(store, task.taskId, curr =>
        curr ? updateFencedAttemptCleanup(curr, att.attemptId, {
          staleDetected,
          cleanupStatus,
          ...(cleanupAttempts !== undefined ? { cleanupAttempts } : {}),
          ...(statusRes.workspaceId ? { workspaceId: statusRes.workspaceId } : {}),
          ...(statusRes.agentId ? { agentId: statusRes.agentId } : {}),
          errorSummary,
        }, now()) : undefined);
      actions++;
    }
    return actions;
  }

  async function finalizeInFlightDispatch(
    taskId: string,
    expectedEpoch: number,
    attemptEpoch: number,
    expectedState: FailoverTask["state"] | undefined,
    dispatchRes: Awaited<ReturnType<Dispatcher["dispatch"]>>,
    effectiveExclusions: string[] | undefined,
    paseo: PaseoApi,
  ) {
    let lateCleanup: { attemptId: string; serverId: string; agentId?: string } | undefined;
    const outcome = dispatchRes.ok
      ? {
          ok: true as const,
          serverId: dispatchRes.receipt.targetServerId,
          ...(dispatchRes.receipt.workspaceId ? { workspaceId: dispatchRes.receipt.workspaceId } : {}),
          ...(dispatchRes.receipt.agentId ? { agentId: dispatchRes.receipt.agentId } : {}),
        }
      : {
          ok: false as const,
          retryable: !isNonRetryableDispatchFailure(dispatchRes),
          reasonCode: dispatchRes.errorCode,
          reason: dispatchRes.reason,
          ...(dispatchRes.receipt?.targetServerId ? { serverId: dispatchRes.receipt.targetServerId } : {}),
          ...(dispatchRes.receipt?.workspaceId ? { workspaceId: dispatchRes.receipt.workspaceId } : {}),
          ...(dispatchRes.receipt?.agentId ? { agentId: dispatchRes.receipt.agentId } : {}),
        };
    const mayHaveRemoteSession = dispatchRes.ok ||
      (dispatchRes.errorCode === "DISPATCH_OUTCOME_UNKNOWN" && Boolean(dispatchRes.receipt?.targetServerId));

    await mutateTaskCas(store, taskId, curr => {
      if (!curr) return undefined;
      const diverged = curr.epoch !== expectedEpoch ||
        isTerminalFailoverState(curr.state) ||
        (expectedState !== undefined && curr.state !== expectedState);
      if (diverged) {
        if (!mayHaveRemoteSession) return curr;
        const serverId = dispatchRes.ok ? dispatchRes.receipt.targetServerId : dispatchRes.receipt!.targetServerId;
        const workspaceId = dispatchRes.ok ? dispatchRes.receipt.workspaceId : dispatchRes.receipt?.workspaceId;
        const agentId = dispatchRes.ok ? dispatchRes.receipt.agentId : dispatchRes.receipt?.agentId;
        const { attemptId } = buildAttemptIds(taskId, attemptEpoch);
        lateCleanup = { attemptId, serverId, agentId };
        return recordLateFencedAttempt(curr, { epoch: attemptEpoch, serverId, workspaceId, agentId }, now());
      }
      const targetTask = dispatchRes.ok ? curr : addMismatchedExclusion(curr, dispatchRes);
      const next = applyFailoverDispatch(targetTask, attemptEpoch, outcome, now());
      return dispatchRes.ok && effectiveExclusions ? { ...next, excludedServerIds: effectiveExclusions } : next;
    });

    if (lateCleanup?.agentId) {
      const cleanupStatus = await tryArchiveStaleAgent(paseo, lateCleanup.serverId, lateCleanup.agentId, remoteTimeoutMs);
      await mutateTaskCas(store, taskId, curr =>
        curr ? updateFencedAttemptCleanup(curr, lateCleanup!.attemptId, {
          staleDetected: true,
          cleanupStatus,
          agentId: lateCleanup!.agentId,
          ...(cleanupStatus === "cleanup_failed" ? { errorSummary: "Late cancelled agent still alive; archive failed." } : {}),
        }, now()) : undefined);
    }
  }

  const SIMPLE_TICK_ACTIONS = new Set(["renew", "complete", "wait_grace", "needs_review", "exhausted"]);

  async function probeLeasedTask(
    task: FailoverTask,
    paseo: PaseoApi,
  ): Promise<{ hold: true } | { hold: false; probe?: Parameters<typeof evaluateLeaseTick>[1] }> {
    if (task.state !== "leased" || !task.currentAttempt) return { hold: false, probe: undefined };
    const st = await dispatcher.status({ idempotencyKey: task.currentAttempt.idempotencyKey }, paseo);
    if (st.ok) {
      return {
        hold: false,
        probe: {
          epoch: task.currentAttempt.epoch,
          state: st.state,
          ...(st.workspaceId ? { workspaceId: st.workspaceId } : {}),
          ...(st.agentId ? { agentId: st.agentId } : {}),
          ...(st.outcomeExcerpt ? { outcomeExcerpt: st.outcomeExcerpt } : {}),
          ...(st.errorSummary ? { errorSummary: st.errorSummary } : {}),
        },
      };
    }
    if (st.errorCode === "RECEIPT_NOT_FOUND") {
      return { hold: false, probe: { epoch: task.currentAttempt.epoch, state: "not_started" as const } };
    }
    // Local receipt store is invalid/unreadable; hold task untouched instead of falsely failing over.
    return { hold: true };
  }

  async function commitSimpleDecision(task: FailoverTask, nextTask: FailoverTask): Promise<number> {
    await mutateTaskCas(store, task.taskId, curr => {
      if (!curr || curr.epoch !== task.epoch || isTerminalFailoverState(curr.state)) return curr;
      return nextTask;
    });
    return 1;
  }

  async function executeFailoverDecision(task: FailoverTask, nextTask: FailoverTask, paseo: PaseoApi): Promise<number> {
    // Commit monotonic epoch bump & fence BEFORE attempting replacement remote side effect.
    const fencedTask = await mutateTaskCas(store, task.taskId, curr => {
      if (!curr || curr.epoch !== task.epoch || isTerminalFailoverState(curr.state)) return curr;
      return nextTask;
    });
    if (!fencedTask || fencedTask.epoch !== nextTask.epoch) return 0;
    const dispatchRes = await runAttemptDispatch(fencedTask, fencedTask.epoch, fencedTask.excludedServerIds, paseo);
    await finalizeInFlightDispatch(fencedTask.taskId, fencedTask.epoch, fencedTask.epoch, undefined, dispatchRes, undefined, paseo);
    return 1;
  }

  async function executeRetryWaitingDecision(task: FailoverTask, currentNow: number, paseo: PaseoApi): Promise<number> {
    const baseExcluded = task.spec.routing?.excludeServerIds ?? [];
    const effectiveExclusions = resolveWaitingExclusions(task, baseExcluded, currentNow, exclusionCooldownMs);
    const attemptEpoch = task.epoch === 0 ? 1 : task.epoch;
    const dispatchRes = await runAttemptDispatch(task, attemptEpoch, effectiveExclusions, paseo);
    await finalizeInFlightDispatch(task.taskId, task.epoch, attemptEpoch, task.state, dispatchRes, effectiveExclusions, paseo);
    return 1;
  }

  async function processSingleFailoverTask(initialTask: FailoverTask, hasPendingCleanup: boolean, paseo: PaseoApi): Promise<number> {
    let actions = 0;
    if (hasPendingCleanup) actions += await reconcileFencedAttempts(initialTask, paseo);
    if (isTerminalFailoverState(initialTask.state)) return actions;

    const latestSnap = await store.read();
    const task = Object.hasOwn(latestSnap.tasks, initialTask.taskId) ? latestSnap.tasks[initialTask.taskId] : undefined;
    if (!task || isTerminalFailoverState(task.state)) return actions;

    const probeRes = await probeLeasedTask(task, paseo);
    if (probeRes.hold) return actions;

    const currentNow = now();
    const decision = evaluateLeaseTick(task, probeRes.probe, currentNow);
    if (decision.action === "noop") return actions;
    if (SIMPLE_TICK_ACTIONS.has(decision.action)) {
      return actions + await commitSimpleDecision(task, (decision as { nextTask: FailoverTask }).nextTask);
    }
    if (decision.action === "failover") {
      return actions + await executeFailoverDecision(task, decision.nextTask, paseo);
    }
    if (decision.action === "retry_waiting") {
      return actions + await executeRetryWaitingDecision(task, currentNow, paseo);
    }
    return actions;
  }

  const tick: FailoverController["tick"] = async paseo => {
    if (disposed || ticking) return { checked: 0, actions: 0 };
    ticking = true;
    let checked = 0;
    let actions = 0;
    try {
      const snap = await store.read();
      for (const initialTask of Object.values(snap.tasks)) {
        if (disposed) break;
        const hasPendingCleanup = initialTask.fencedAttempts.some(a => a.cleanupStatus === "pending");
        if (isTerminalFailoverState(initialTask.state) && !hasPendingCleanup) continue;
        checked++;
        try {
          actions += await processSingleFailoverTask(initialTask, hasPendingCleanup, paseo);
        } catch {
          // Isolate per-task transport/store errors so remaining tasks keep progressing.
        }
      }
      return { checked, actions };
    } finally {
      ticking = false;
    }
  };

  const status: FailoverController["status"] = async ({ taskId }, paseo) => {
    if (paseo) ensureWatchdog(paseo);
    try {
      const snap = await store.read();
      const task = Object.hasOwn(snap.tasks, taskId) ? snap.tasks[taskId] : undefined;
      if (!task) {
        return {
          ok: false as const,
          errorCode: "FAILOVER_TASK_NOT_FOUND" as const,
          reason: "No failover task matches this taskId.",
          storeMode: store.mode,
        };
      }
      return {
        ok: true as const,
        storeMode: store.mode,
        task: toTaskView(task),
      };
    } catch {
      return {
        ok: false as const,
        errorCode: "FAILOVER_STORE_INVALID" as const,
        reason: "Local failover store is invalid or unreadable.",
        storeMode: store.mode,
      };
    }
  };

  const list: FailoverController["list"] = async paseo => {
    if (paseo) ensureWatchdog(paseo);
    try {
      const snap = await store.read();
      const tasks = Object.values(snap.tasks)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 200)
        .map(toTaskView);
      return {
        ok: true as const,
        storeMode: store.mode,
        tasks,
      };
    } catch {
      return {
        ok: false as const,
        errorCode: "FAILOVER_STORE_INVALID" as const,
        reason: "Local failover store is invalid or unreadable.",
        storeMode: store.mode,
      };
    }
  };

  const cancel: FailoverController["cancel"] = async ({ taskId }, paseo) => {
    if (paseo) ensureWatchdog(paseo);
    try {
      const updated = await mutateTaskCas(store, taskId, curr => curr ? cancelFailoverTask(curr, now()) : undefined);
      if (!updated) {
        return {
          ok: false as const,
          errorCode: "FAILOVER_TASK_NOT_FOUND" as const,
          reason: "No failover task matches this taskId.",
          storeMode: store.mode,
        };
      }
      return {
        ok: true as const,
        storeMode: store.mode,
        task: toTaskView(updated),
      };
    } catch {
      return {
        ok: false as const,
        errorCode: "FAILOVER_STORE_INVALID" as const,
        reason: "Local failover store is invalid or unreadable.",
        storeMode: store.mode,
      };
    }
  };

  server.handle(failoverDispatchRpc, (input, { paseo }) => submit(input, paseo));
  server.handle(failoverStatusRpc, (input, { paseo }) => status(input, paseo));
  server.handle(failoverListRpc, (_, { paseo }) => list(paseo));
  server.handle(failoverCancelRpc, (input, { paseo }) => cancel(input, paseo));

  return { submit, status, list, cancel, tick, dispose };
}
