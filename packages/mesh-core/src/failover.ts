import { z } from "zod";
import {
  dispatchRoutingConstraintsSchema,
  projectRefSchema,
} from "./dispatch.js";
import { serverIdSchema } from "./paseo-nodes.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function safeId(value: string): boolean {
  return !FORBIDDEN_KEYS.has(value) && !Object.hasOwn(Object.prototype, value);
}

const idSchema = z.string().min(1).max(128).refine(safeId, "Reserved identifier.");
const selectorSchema = z.string().regex(/^[\w.-]{1,64}$/);
const concreteServerIdSchema = serverIdSchema.refine(safeId, "Reserved identifier.");

export const failoverEffectClassSchema = z.enum(["class_a", "class_b"]);
export type FailoverEffectClass = z.infer<typeof failoverEffectClassSchema>;

export const failoverPolicySchema = z.strictObject({
  effectClass: failoverEffectClassSchema.default("class_a"),
  leaseTtlMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
  gracePeriodMs: z.number().int().min(0).max(3_600_000).default(30_000),
  maxAttempts: z.number().int().min(1).max(10).default(3),
});
export type FailoverPolicy = z.infer<typeof failoverPolicySchema>;

export const DEFAULT_FAILOVER_POLICY: FailoverPolicy = {
  effectClass: "class_a",
  leaseTtlMs: 60_000,
  gracePeriodMs: 30_000,
  maxAttempts: 3,
};

export const failoverTaskStateSchema = z.enum([
  "queued",
  "leased",
  "waiting_for_host",
  "completed",
  "failed",
  "needs_review",
  "exhausted",
  "cancelled",
]);
export type FailoverTaskState = z.infer<typeof failoverTaskStateSchema>;

export const failoverAttemptStatusSchema = z.enum([
  "active",
  "completed",
  "failed",
  "not_started",
  "unreachable",
  "fenced",
]);
export type FailoverAttemptStatus = z.infer<typeof failoverAttemptStatusSchema>;

export const failoverCleanupStatusSchema = z.enum([
  "pending",
  "archived",
  "not_running",
  "cleanup_failed",
  "skipped",
]);
export type FailoverCleanupStatus = z.infer<typeof failoverCleanupStatusSchema>;

export const failoverStoreModeSchema = z.enum([
  "coordinator-local-cas",
  "shared-cas",
]);
export type FailoverStoreMode = z.infer<typeof failoverStoreModeSchema>;

export const failoverProbeStateSchema = z.enum([
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "not_started",
  "unreachable",
]);
export type FailoverProbeState = z.infer<typeof failoverProbeStateSchema>;

export const failoverAttemptSchema = z.strictObject({
  epoch: z.number().int().positive(),
  attemptId: idSchema,
  idempotencyKey: idSchema,
  serverId: concreteServerIdSchema,
  workspaceId: idSchema.optional(),
  agentId: idSchema.optional(),
  status: failoverAttemptStatusSchema,
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  fencedAt: z.number().int().nonnegative().optional(),
  fencedReason: z.string().min(1).max(64).optional(),
  staleDetected: z.boolean().optional(),
  cleanupStatus: failoverCleanupStatusSchema.optional(),
  errorSummary: z.string().max(240).optional(),
});
export type FailoverAttempt = z.infer<typeof failoverAttemptSchema>;

export const failoverTaskSpecSchema = z.strictObject({
  project: projectRefSchema,
  prompt: z.string().min(1).max(65_536),
  provider: selectorSchema.optional(),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  modeId: selectorSchema.optional(),
  effort: selectorSchema.optional(),
  role: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(160).optional(),
  routing: dispatchRoutingConstraintsSchema.optional(),
});
export type FailoverTaskSpec = z.infer<typeof failoverTaskSpecSchema>;

export const failoverTaskSchema = z.strictObject({
  taskId: idSchema,
  spec: failoverTaskSpecSchema,
  policy: failoverPolicySchema,
  state: failoverTaskStateSchema,
  epoch: z.number().int().nonnegative(),
  attemptsUsed: z.number().int().nonnegative(),
  leaseExpiresAt: z.number().int().nonnegative().optional(),
  graceStartedAt: z.number().int().nonnegative().optional(),
  waitingSince: z.number().int().nonnegative().optional(),
  excludedServerIds: z.array(concreteServerIdSchema).max(32),
  currentAttempt: failoverAttemptSchema.optional(),
  fencedAttempts: z.array(failoverAttemptSchema).max(32),
  lastReasonCode: z.string().min(1).max(64).optional(),
  lastReason: z.string().max(320).optional(),
  outcomeExcerpt: z.string().max(1500).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type FailoverTask = z.infer<typeof failoverTaskSchema>;

export const failoverStoreSnapshotSchema = z.strictObject({
  version: z.number().int().nonnegative(),
  tasks: z.record(idSchema, failoverTaskSchema),
});
export type FailoverStoreSnapshot = z.infer<typeof failoverStoreSnapshotSchema>;

export interface FailoverStore {
  readonly mode: FailoverStoreMode;
  read(): Promise<FailoverStoreSnapshot>;
  cas(expectedVersion: number, next: FailoverStoreSnapshot): Promise<
    | { ok: true; version: number }
    | { ok: false; reason: "VERSION_CONFLICT" }
  >;
}

export function emptyFailoverStoreSnapshot(): FailoverStoreSnapshot {
  return { version: 0, tasks: {} };
}

export function buildAttemptIds(taskId: string, epoch: number): {
  attemptId: string;
  idempotencyKey: string;
} {
  const safeTask = idSchema.parse(taskId);
  const safeEpoch = z.number().int().positive().parse(epoch);
  const suffix = `-e${safeEpoch}`;
  const trimmedTask = safeTask.length > 110 ? safeTask.slice(0, 110) : safeTask;
  const attemptId = `${trimmedTask}${suffix}`;
  const idempotencyKey = `fo-${attemptId}`.slice(0, 128);
  return { attemptId, idempotencyKey };
}

export function isTerminalFailoverState(state: FailoverTaskState): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "needs_review" ||
    state === "exhausted" ||
    state === "cancelled"
  );
}

/** Monotonic epoch fence: strictly rejects any observation from an older epoch. */
export function isStaleEpoch(task: Pick<FailoverTask, "epoch">, attemptEpoch: number): boolean {
  return attemptEpoch < task.epoch;
}

export function createFailoverTask(
  input: {
    taskId: string;
    spec: FailoverTaskSpec;
    policy?: Partial<FailoverPolicy>;
  },
  now: number,
): FailoverTask {
  const spec = failoverTaskSpecSchema.parse(input.spec);
  const policy = failoverPolicySchema.parse({ ...DEFAULT_FAILOVER_POLICY, ...(input.policy ?? {}) });
  return failoverTaskSchema.parse({
    taskId: idSchema.parse(input.taskId),
    spec,
    policy,
    state: "queued",
    epoch: 0,
    attemptsUsed: 0,
    excludedServerIds: [...new Set(spec.routing?.excludeServerIds ?? [])].slice(0, 32),
    fencedAttempts: [],
    createdAt: now,
    updatedAt: now,
  });
}

export interface FailoverProbeObservation {
  epoch: number;
  state: FailoverProbeState;
  outcomeExcerpt?: string;
  errorSummary?: string;
}

export type LeaseTickDecision =
  | { action: "noop" }
  | { action: "retry_waiting"; excludeServerIds: string[] }
  | { action: "renew"; nextTask: FailoverTask }
  | { action: "complete"; nextTask: FailoverTask }
  | { action: "wait_grace"; nextTask: FailoverTask }
  | { action: "needs_review"; reasonCode: string; reason: string; nextTask: FailoverTask }
  | { action: "exhausted"; reasonCode: string; reason: string; nextTask: FailoverTask }
  | { action: "failover"; fencedReason: string; excludeServerId: string; nextTask: FailoverTask };

function fenceAttempt(
  task: FailoverTask,
  reason: string,
  now: number,
): { fencedAttempts: FailoverAttempt[]; fenced?: FailoverAttempt } {
  if (!task.currentAttempt) return { fencedAttempts: [...task.fencedAttempts] };
  const fenced: FailoverAttempt = {
    ...task.currentAttempt,
    status: "fenced",
    fencedAt: now,
    fencedReason: reason,
    cleanupStatus: task.currentAttempt.agentId ? "pending" : "not_running",
    updatedAt: now,
  };
  const nextFenced = [...task.fencedAttempts, fenced].slice(-32);
  return { fencedAttempts: nextFenced, fenced };
}

function addExclusion(existing: readonly string[], serverId: string | undefined): string[] {
  const out = [...existing];
  if (serverId && !out.includes(serverId)) out.push(serverId);
  return out.slice(-32);
}

/** Pure deterministic transition for one watchdog tick. Never mutates input task. */
export function evaluateLeaseTick(
  task: FailoverTask,
  probe: FailoverProbeObservation | undefined,
  now: number,
): LeaseTickDecision {
  if (isTerminalFailoverState(task.state)) return { action: "noop" };

  if (task.state === "waiting_for_host") {
    if (task.attemptsUsed >= task.policy.maxAttempts) {
      const reason = `Attempt budget exhausted (${task.attemptsUsed}/${task.policy.maxAttempts}) while waiting for an eligible host.`;
      return {
        action: "exhausted",
        reasonCode: "MAX_ATTEMPTS_EXCEEDED",
        reason,
        nextTask: {
          ...task,
          state: "exhausted",
          lastReasonCode: "MAX_ATTEMPTS_EXCEEDED",
          lastReason: reason,
          updatedAt: now,
        },
      };
    }
    return { action: "retry_waiting", excludeServerIds: [...task.excludedServerIds] };
  }

  if (task.state === "queued" || !task.currentAttempt) {
    return { action: "retry_waiting", excludeServerIds: [...task.excludedServerIds] };
  }

  if (!probe || isStaleEpoch(task, probe.epoch)) {
    return { action: "noop" };
  }

  if (probe.state === "completed") {
    return {
      action: "complete",
      nextTask: {
        ...task,
        state: "completed",
        graceStartedAt: undefined,
        leaseExpiresAt: undefined,
        currentAttempt: {
          ...task.currentAttempt,
          status: "completed",
          updatedAt: now,
        },
        ...(probe.outcomeExcerpt ? { outcomeExcerpt: probe.outcomeExcerpt } : {}),
        lastReasonCode: "COMPLETED",
        lastReason: "Task completed cleanly on assigned host.",
        updatedAt: now,
      },
    };
  }

  if (probe.state === "running" || probe.state === "waiting_permission") {
    return {
      action: "renew",
      nextTask: {
        ...task,
        leaseExpiresAt: now + task.policy.leaseTtlMs,
        graceStartedAt: undefined,
        currentAttempt: {
          ...task.currentAttempt,
          status: "active",
          updatedAt: now,
        },
        lastReasonCode: probe.state === "waiting_permission" ? "WAITING_PERMISSION" : "LEASE_RENEWED",
        lastReason: probe.state === "waiting_permission"
          ? "Attempt is alive and waiting for permission; lease renewed."
          : "Attempt is running; lease renewed.",
        updatedAt: now,
      },
    };
  }

  if (probe.state === "unreachable") {
    const leaseDeadline = (task.leaseExpiresAt ?? task.currentAttempt.startedAt + task.policy.leaseTtlMs) + task.policy.gracePeriodMs;
    if (now < leaseDeadline) {
      return {
        action: "wait_grace",
        nextTask: {
          ...task,
          graceStartedAt: task.graceStartedAt ?? now,
          currentAttempt: {
            ...task.currentAttempt,
            status: "unreachable",
            updatedAt: now,
          },
          lastReasonCode: "HOLD_GRACE_PERIOD",
          lastReason: "Assigned host unreachable; holding during lease + grace window before fencing.",
          updatedAt: now,
        },
      };
    }
    return decideReplacement(task, "LEASE_EXPIRED_UNREACHABLE", "Assigned host stayed unreachable past lease + grace deadline.", probe.errorSummary, now);
  }

  // probe.state === "not_started" | "failed"
  const reasonCode = probe.state === "not_started" ? "CONFIRMED_NOT_STARTED" : "ATTEMPT_FAILED";
  const reasonText = probe.state === "not_started"
    ? "Target confirmed no agent started for this attempt."
    : "Assigned attempt failed on target host.";
  return decideReplacement(task, reasonCode, reasonText, probe.errorSummary, now);
}

function decideReplacement(
  task: FailoverTask,
  fencedReason: string,
  baseReason: string,
  errorSummary: string | undefined,
  now: number,
): LeaseTickDecision {
  const serverId = task.currentAttempt!.serverId;

  if (task.policy.effectClass === "class_b") {
    const reason = `${baseReason} Class B task requires manual review (auto-failover disabled).`;
    return {
      action: "needs_review",
      reasonCode: "CLASS_B_NO_AUTO_FAILOVER",
      reason,
      nextTask: {
        ...task,
        state: "needs_review",
        graceStartedAt: undefined,
        leaseExpiresAt: undefined,
        currentAttempt: {
          ...task.currentAttempt!,
          status: fencedReason === "ATTEMPT_FAILED" ? "failed" : fencedReason === "CONFIRMED_NOT_STARTED" ? "not_started" : "unreachable",
          ...(errorSummary ? { errorSummary } : {}),
          updatedAt: now,
        },
        lastReasonCode: "CLASS_B_NO_AUTO_FAILOVER",
        lastReason: reason,
        updatedAt: now,
      },
    };
  }

  if (task.attemptsUsed >= task.policy.maxAttempts) {
    const { fencedAttempts } = fenceAttempt(task, fencedReason, now);
    const reason = `${baseReason} Max attempts (${task.policy.maxAttempts}) reached.`;
    return {
      action: "exhausted",
      reasonCode: "MAX_ATTEMPTS_EXCEEDED",
      reason,
      nextTask: {
        ...task,
        state: "exhausted",
        graceStartedAt: undefined,
        leaseExpiresAt: undefined,
        currentAttempt: undefined,
        fencedAttempts,
        excludedServerIds: addExclusion(task.excludedServerIds, serverId),
        lastReasonCode: "MAX_ATTEMPTS_EXCEEDED",
        lastReason: reason,
        updatedAt: now,
      },
    };
  }

  const { fencedAttempts } = fenceAttempt(task, fencedReason, now);
  const nextEpoch = task.epoch + 1;
  return {
    action: "failover",
    fencedReason,
    excludeServerId: serverId,
    nextTask: {
      ...task,
      state: "waiting_for_host",
      epoch: nextEpoch,
      graceStartedAt: undefined,
      leaseExpiresAt: undefined,
      waitingSince: now,
      currentAttempt: undefined,
      fencedAttempts,
      excludedServerIds: addExclusion(task.excludedServerIds, serverId),
      lastReasonCode: fencedReason,
      lastReason: `${baseReason} Fencing epoch ${task.epoch} and re-dispatching epoch ${nextEpoch}.`,
      updatedAt: now,
    },
  };
}

/** Record outcome of a dispatch attempt for a task already bumped to `attemptEpoch`. */
export function applyFailoverDispatch(
  task: FailoverTask,
  attemptEpoch: number,
  result:
    | {
        ok: true;
        serverId: string;
        workspaceId?: string;
        agentId?: string;
      }
    | {
        ok: false;
        retryable: boolean;
        reasonCode: string;
        reason: string;
        serverId?: string;
        workspaceId?: string;
        agentId?: string;
      },
  now: number,
): FailoverTask {
  if (isStaleEpoch(task, attemptEpoch) || isTerminalFailoverState(task.state)) {
    return task;
  }

  const { attemptId, idempotencyKey } = buildAttemptIds(task.taskId, attemptEpoch);

  if (result.ok) {
    return failoverTaskSchema.parse({
      ...task,
      state: "leased",
      epoch: attemptEpoch,
      attemptsUsed: task.attemptsUsed + 1,
      leaseExpiresAt: now + task.policy.leaseTtlMs,
      graceStartedAt: undefined,
      waitingSince: undefined,
      currentAttempt: {
        epoch: attemptEpoch,
        attemptId,
        idempotencyKey,
        serverId: result.serverId,
        ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
        ...(result.agentId ? { agentId: result.agentId } : {}),
        status: "active",
        startedAt: now,
        updatedAt: now,
      },
      lastReasonCode: "DISPATCHED",
      lastReason: `Leased epoch ${attemptEpoch} on ${result.serverId}.`,
      updatedAt: now,
    });
  }

  if (result.reasonCode === "DISPATCH_OUTCOME_UNKNOWN" && result.serverId) {
    return failoverTaskSchema.parse({
      ...task,
      state: "leased",
      epoch: attemptEpoch,
      attemptsUsed: task.attemptsUsed + 1,
      leaseExpiresAt: now + task.policy.leaseTtlMs,
      graceStartedAt: undefined,
      waitingSince: undefined,
      currentAttempt: {
        epoch: attemptEpoch,
        attemptId,
        idempotencyKey,
        serverId: result.serverId,
        ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
        ...(result.agentId ? { agentId: result.agentId } : {}),
        status: "unreachable",
        startedAt: now,
        updatedAt: now,
        errorSummary: result.reason.slice(0, 240),
      },
      lastReasonCode: "DISPATCH_OUTCOME_UNKNOWN",
      lastReason: "Dispatch outcome unknown; holding lease for target reconciliation before any re-dispatch.",
      updatedAt: now,
    });
  }

  if (!result.retryable) {
    return failoverTaskSchema.parse({
      ...task,
      state: "needs_review",
      leaseExpiresAt: undefined,
      graceStartedAt: undefined,
      lastReasonCode: result.reasonCode,
      lastReason: result.reason.slice(0, 320),
      updatedAt: now,
    });
  }

  // Transient route/load/capacity unavailability: wait without consuming attemptsUsed.
  return failoverTaskSchema.parse({
    ...task,
    state: "waiting_for_host",
    waitingSince: task.waitingSince ?? now,
    leaseExpiresAt: undefined,
    graceStartedAt: undefined,
    lastReasonCode: result.reasonCode,
    lastReason: result.reason.slice(0, 320),
    updatedAt: now,
  });
}

export function cancelFailoverTask(task: FailoverTask, now: number): FailoverTask {
  if (isTerminalFailoverState(task.state)) return task;
  const { fencedAttempts } = fenceAttempt(task, "USER_CANCELLED", now);
  return failoverTaskSchema.parse({
    ...task,
    state: "cancelled",
    leaseExpiresAt: undefined,
    graceStartedAt: undefined,
    waitingSince: undefined,
    currentAttempt: undefined,
    fencedAttempts,
    lastReasonCode: "USER_CANCELLED",
    lastReason: "Failover task cancelled by caller; active attempt fenced.",
    updatedAt: now,
  });
}

export function updateFencedAttemptCleanup(
  task: FailoverTask,
  attemptId: string,
  outcome: { staleDetected: boolean; cleanupStatus: FailoverCleanupStatus; errorSummary?: string },
  now: number,
): FailoverTask {
  let changed = false;
  const nextFenced = task.fencedAttempts.map(att => {
    if (att.attemptId !== attemptId) return att;
    changed = true;
    return {
      ...att,
      staleDetected: att.staleDetected || outcome.staleDetected,
      cleanupStatus: outcome.cleanupStatus,
      ...(outcome.errorSummary ? { errorSummary: outcome.errorSummary.slice(0, 240) } : {}),
      updatedAt: now,
    };
  });
  if (!changed) return task;
  return failoverTaskSchema.parse({
    ...task,
    fencedAttempts: nextFenced,
    updatedAt: now,
  });
}

/** Allow waiting_for_host tasks to retry previously unreachable hosts after cooldown. */
export function resolveWaitingExclusions(
  task: FailoverTask,
  baseExcluded: readonly string[],
  now: number,
  cooldownMs: number,
): string[] {
  if (
    task.waitingSince !== undefined &&
    task.excludedServerIds.length > baseExcluded.length &&
    now - task.waitingSince >= cooldownMs
  ) {
    return [...new Set(baseExcluded)];
  }
  return [...task.excludedServerIds];
}
