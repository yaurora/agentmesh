import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  SERVER_ID_RE,
  applyFailoverDispatch,
  buildAttemptIds,
  cancelFailoverTask,
  checkTargetRoute,
  createFailoverTask,
  emptyFailoverStoreSnapshot,
  evaluateLeaseTick,
  failoverStoreSnapshotSchema,
  isTerminalFailoverState,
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
import {
  failoverCancelRpc,
  failoverDispatchRpc,
  failoverListRpc,
  failoverStatusRpc,
  type FailoverTaskView,
} from "../shared/failover";
import { agentMeshV2Dir, readJsonStore, writeJsonStore } from "./blocks";
import type { Dispatcher } from "./dispatch";
import { readPaseoNodes } from "./paseo-nodes";

const DEFAULT_WATCHDOG_INTERVAL_MS = 10_000;
const DEFAULT_EXCLUSION_COOLDOWN_MS = 30_000;

const NON_RETRYABLE_DISPATCH_ERRORS = new Set([
  "ROUTE_STAY_IN_SESSION",
  "DISPATCH_CONFIG_INVALID",
  "PROJECT_BLOCKED",
]);

function toTaskView(task: FailoverTask): FailoverTaskView {
  return {
    taskId: task.taskId,
    project: task.spec.project,
    policy: { ...task.policy },
    state: task.state,
    epoch: task.epoch,
    attemptsUsed: task.attemptsUsed,
    ...(task.leaseExpiresAt !== undefined ? { leaseExpiresAt: task.leaseExpiresAt } : {}),
    ...(task.graceStartedAt !== undefined ? { graceStartedAt: task.graceStartedAt } : {}),
    ...(task.waitingSince !== undefined ? { waitingSince: task.waitingSince } : {}),
    excludedServerIds: [...task.excludedServerIds],
    ...(task.currentAttempt ? { currentAttempt: { ...task.currentAttempt } } : {}),
    fencedAttempts: task.fencedAttempts.map(a => ({ ...a })),
    ...(task.lastReasonCode ? { lastReasonCode: task.lastReasonCode } : {}),
    ...(task.lastReason ? { lastReason: task.lastReason } : {}),
    ...(task.outcomeExcerpt ? { outcomeExcerpt: task.outcomeExcerpt } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function specsEqual(a: FailoverTaskSpec, b: FailoverTaskSpec): boolean {
  return JSON.stringify({
    project: a.project,
    prompt: a.prompt,
    provider: a.provider ?? null,
    model: a.model ?? null,
    modeId: a.modeId ?? null,
    effort: a.effort ?? null,
    role: a.role ?? null,
    title: a.title ?? null,
    routing: a.routing ?? null,
  }) === JSON.stringify({
    project: b.project,
    prompt: b.prompt,
    provider: b.provider ?? null,
    model: b.model ?? null,
    modeId: b.modeId ?? null,
    effort: b.effort ?? null,
    role: b.role ?? null,
    title: b.title ?? null,
    routing: b.routing ?? null,
  });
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
      const bumped: FailoverStoreSnapshot = failoverStoreSnapshotSchema.parse({
        version: current.version + 1,
        tasks: next.tasks,
      });
      await writeJsonStore(storePath, bumped);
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
): Promise<FailoverCleanupStatus> {
  let directory;
  try {
    directory = await readPaseoNodes(paseo, false);
  } catch {
    return "cleanup_failed";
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
    const target = route.isSelf ? paseo : (remote = await paseo.hosts.client(serverId));
    if (!route.isSelf) {
      const remoteDir = await target.hosts.list();
      const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
        ? remoteDir.self.serverId
        : null;
      if (verifiedId !== serverId) return "cleanup_failed";
    }
    const handle = target.agents.ref(agentId);
    if (typeof handle?.archive !== "function") return "cleanup_failed";
    await handle.archive();
    return "archived";
  } catch {
    return "cleanup_failed";
  } finally {
    if (remote && typeof remote.dispose === "function") {
      try {
        void Promise.resolve(remote.dispose()).catch(() => {});
      } catch {
        // Ignore disposal errors.
      }
    }
  }
}

export interface FailoverController {
  submit(
    input: z.output<typeof failoverDispatchRpc.input>,
    paseo: PaseoApi,
  ): Promise<z.output<typeof failoverDispatchRpc.output>>;
  status(
    input: z.output<typeof failoverStatusRpc.input>,
  ): Promise<z.output<typeof failoverStatusRpc.output>>;
  list(): Promise<z.output<typeof failoverListRpc.output>>;
  cancel(
    input: z.output<typeof failoverCancelRpc.input>,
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
    autoStartWatchdog?: boolean;
  },
): FailoverController {
  const store = options?.store ?? createLocalJsonFailoverStore(
    options?.storePath ?? join(agentMeshV2Dir(), "failover.json"),
  );
  const now = options?.now ?? Date.now;
  const watchdogIntervalMs = options?.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
  const exclusionCooldownMs = options?.exclusionCooldownMs ?? DEFAULT_EXCLUSION_COOLDOWN_MS;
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
      project: task.spec.project,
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
    }, paseo);
  }

  const submit: FailoverController["submit"] = (input, paseo) => serializeSubmit(async () => {
    ensureWatchdog(paseo);
    const taskId = input.taskId ?? `fo-${randomUUID().slice(0, 12)}`;
    const spec: FailoverTaskSpec = {
      project: input.project,
      prompt: input.prompt,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.modeId ? { modeId: input.modeId } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.routing ? { routing: input.routing } : {}),
    };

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
      if (!specsEqual(existing.spec, spec)) {
        return {
          ok: false as const,
          errorCode: "DISPATCH_CONFLICT" as const,
          reason: "taskId already exists with different failover task parameters.",
          storeMode: store.mode,
        };
      }
      return {
        ok: true as const,
        reused: true,
        storeMode: store.mode,
        task: toTaskView(existing),
      };
    }

    const created = createFailoverTask({ taskId, spec, policy: input.policy }, now());
    const initialRes = await runAttemptDispatch(created, 1, created.excludedServerIds, paseo);

    if (!initialRes.ok && NON_RETRYABLE_DISPATCH_ERRORS.has(initialRes.errorCode)) {
      return {
        ok: false as const,
        errorCode: initialRes.errorCode as "ROUTE_STAY_IN_SESSION" | "DISPATCH_CONFIG_INVALID" | "PROJECT_BLOCKED",
        reason: initialRes.reason,
        storeMode: store.mode,
      };
    }

    const dispatchedTask = applyFailoverDispatch(
      { ...created, epoch: 1 },
      1,
      initialRes.ok
        ? {
            ok: true,
            serverId: initialRes.receipt.targetServerId,
            ...(initialRes.receipt.workspaceId ? { workspaceId: initialRes.receipt.workspaceId } : {}),
            ...(initialRes.receipt.agentId ? { agentId: initialRes.receipt.agentId } : {}),
          }
        : {
            ok: false,
            retryable: true,
            reasonCode: initialRes.errorCode,
            reason: initialRes.reason,
            ...(initialRes.receipt?.targetServerId ? { serverId: initialRes.receipt.targetServerId } : {}),
            ...(initialRes.receipt?.workspaceId ? { workspaceId: initialRes.receipt.workspaceId } : {}),
            ...(initialRes.receipt?.agentId ? { agentId: initialRes.receipt.agentId } : {}),
          },
      now(),
    );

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
  });

  async function reconcileFencedAttempts(task: FailoverTask, paseo: PaseoApi): Promise<number> {
    let actions = 0;
    const pending = task.fencedAttempts.filter(a => a.cleanupStatus === "pending");
    for (const att of pending) {
      const statusRes = await dispatcher.status({ idempotencyKey: att.idempotencyKey }, paseo);
      if (!statusRes.ok) continue;
      if (statusRes.state === "unreachable") continue;

      let staleDetected = false;
      let cleanupStatus: FailoverCleanupStatus = "not_running";
      let errorSummary: string | undefined;

      if (statusRes.state === "running" || statusRes.state === "waiting_permission") {
        staleDetected = true;
        if (statusRes.agentId) {
          cleanupStatus = await tryArchiveStaleAgent(paseo, statusRes.targetServerId, statusRes.agentId);
          if (cleanupStatus === "cleanup_failed") {
            errorSummary = "Stale fenced agent still alive; archive failed.";
          }
        } else {
          cleanupStatus = "cleanup_failed";
          errorSummary = "Stale fenced agent missing agentId for archive.";
        }
      }

      await mutateTaskCas(store, task.taskId, curr =>
        curr ? updateFencedAttemptCleanup(curr, att.attemptId, { staleDetected, cleanupStatus, errorSummary }, now()) : undefined);
      actions++;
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
      const tasks = Object.values(snap.tasks);
      for (const initialTask of tasks) {
        if (disposed) break;
        const hasPendingCleanup = initialTask.fencedAttempts.some(a => a.cleanupStatus === "pending");
        if (isTerminalFailoverState(initialTask.state) && !hasPendingCleanup) continue;

        checked++;

        if (hasPendingCleanup) {
          actions += await reconcileFencedAttempts(initialTask, paseo);
        }

        if (isTerminalFailoverState(initialTask.state)) continue;

        const latestSnap = await store.read();
        const task = Object.hasOwn(latestSnap.tasks, initialTask.taskId)
          ? latestSnap.tasks[initialTask.taskId]
          : undefined;
        if (!task || isTerminalFailoverState(task.state)) continue;

        let probe;
        if (task.state === "leased" && task.currentAttempt) {
          const st = await dispatcher.status({ idempotencyKey: task.currentAttempt.idempotencyKey }, paseo);
          if (st.ok) {
            probe = {
              epoch: task.currentAttempt.epoch,
              state: st.state,
              ...(st.outcomeExcerpt ? { outcomeExcerpt: st.outcomeExcerpt } : {}),
              ...(st.errorSummary ? { errorSummary: st.errorSummary } : {}),
            };
          } else {
            probe = {
              epoch: task.currentAttempt.epoch,
              state: "not_started" as const,
            };
          }
        }

        const currentNow = now();
        const decision = evaluateLeaseTick(task, probe, currentNow);
        if (decision.action === "noop") continue;

        if (
          decision.action === "renew" ||
          decision.action === "complete" ||
          decision.action === "wait_grace" ||
          decision.action === "needs_review" ||
          decision.action === "exhausted"
        ) {
          await mutateTaskCas(store, task.taskId, curr => {
            if (!curr || curr.epoch !== task.epoch || isTerminalFailoverState(curr.state)) return curr;
            return decision.nextTask;
          });
          actions++;
          continue;
        }

        if (decision.action === "failover") {
          // Commit monotonic epoch bump & fence BEFORE attempting replacement remote side effect.
          const fencedTask = await mutateTaskCas(store, task.taskId, curr => {
            if (!curr || curr.epoch !== task.epoch || isTerminalFailoverState(curr.state)) return curr;
            return decision.nextTask;
          });
          if (!fencedTask || fencedTask.epoch !== decision.nextTask.epoch) continue;
          actions++;

          const dispatchRes = await runAttemptDispatch(fencedTask, fencedTask.epoch, fencedTask.excludedServerIds, paseo);
          if (!dispatchRes.ok && NON_RETRYABLE_DISPATCH_ERRORS.has(dispatchRes.errorCode)) {
            await mutateTaskCas(store, fencedTask.taskId, curr =>
              curr ? applyFailoverDispatch(curr, fencedTask.epoch, {
                ok: false,
                retryable: false,
                reasonCode: dispatchRes.errorCode,
                reason: dispatchRes.reason,
              }, now()) : undefined);
            continue;
          }

          await mutateTaskCas(store, fencedTask.taskId, curr => {
            if (!curr || curr.epoch !== fencedTask.epoch || isTerminalFailoverState(curr.state)) return curr;
            return applyFailoverDispatch(
              curr,
              fencedTask.epoch,
              dispatchRes.ok
                ? {
                    ok: true,
                    serverId: dispatchRes.receipt.targetServerId,
                    ...(dispatchRes.receipt.workspaceId ? { workspaceId: dispatchRes.receipt.workspaceId } : {}),
                    ...(dispatchRes.receipt.agentId ? { agentId: dispatchRes.receipt.agentId } : {}),
                  }
                : {
                    ok: false,
                    retryable: true,
                    reasonCode: dispatchRes.errorCode,
                    reason: dispatchRes.reason,
                    ...(dispatchRes.receipt?.targetServerId ? { serverId: dispatchRes.receipt.targetServerId } : {}),
                    ...(dispatchRes.receipt?.workspaceId ? { workspaceId: dispatchRes.receipt.workspaceId } : {}),
                    ...(dispatchRes.receipt?.agentId ? { agentId: dispatchRes.receipt.agentId } : {}),
                  },
              now(),
            );
          });
          continue;
        }

        if (decision.action === "retry_waiting") {
          const baseExcluded = task.spec.routing?.excludeServerIds ?? [];
          const effectiveExclusions = resolveWaitingExclusions(task, baseExcluded, currentNow, exclusionCooldownMs);
          const attemptEpoch = task.epoch === 0 ? 1 : task.epoch;
          const dispatchRes = await runAttemptDispatch(task, attemptEpoch, effectiveExclusions, paseo);
          await mutateTaskCas(store, task.taskId, curr => {
            if (!curr || curr.epoch !== task.epoch || curr.state !== task.state) return curr;
            if (!dispatchRes.ok && NON_RETRYABLE_DISPATCH_ERRORS.has(dispatchRes.errorCode)) {
              return applyFailoverDispatch(curr, attemptEpoch, {
                ok: false,
                retryable: false,
                reasonCode: dispatchRes.errorCode,
                reason: dispatchRes.reason,
              }, now());
            }
            const next = applyFailoverDispatch(
              curr,
              attemptEpoch,
              dispatchRes.ok
                ? {
                    ok: true,
                    serverId: dispatchRes.receipt.targetServerId,
                    ...(dispatchRes.receipt.workspaceId ? { workspaceId: dispatchRes.receipt.workspaceId } : {}),
                    ...(dispatchRes.receipt.agentId ? { agentId: dispatchRes.receipt.agentId } : {}),
                  }
                : {
                    ok: false,
                    retryable: true,
                    reasonCode: dispatchRes.errorCode,
                    reason: dispatchRes.reason,
                    ...(dispatchRes.receipt?.targetServerId ? { serverId: dispatchRes.receipt.targetServerId } : {}),
                    ...(dispatchRes.receipt?.workspaceId ? { workspaceId: dispatchRes.receipt.workspaceId } : {}),
                    ...(dispatchRes.receipt?.agentId ? { agentId: dispatchRes.receipt.agentId } : {}),
                  },
              now(),
            );
            return dispatchRes.ok ? { ...next, excludedServerIds: effectiveExclusions } : next;
          });
          actions++;
        }
      }
      return { checked, actions };
    } finally {
      ticking = false;
    }
  };

  const status: FailoverController["status"] = async ({ taskId }) => {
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

  const list: FailoverController["list"] = async () => {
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

  const cancel: FailoverController["cancel"] = async ({ taskId }) => {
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
  server.handle(failoverStatusRpc, async (input, { paseo }) => {
    ensureWatchdog(paseo);
    return status(input);
  });
  server.handle(failoverListRpc, async (_, { paseo }) => {
    ensureWatchdog(paseo);
    return list();
  });
  server.handle(failoverCancelRpc, async (input, { paseo }) => {
    ensureWatchdog(paseo);
    return cancel(input);
  });

  return { submit, status, list, cancel, tick, dispose };
}
