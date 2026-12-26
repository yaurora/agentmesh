import { createHash } from "node:crypto";
import { z } from "zod";
import {
  dispatchRoutingConstraintsSchema,
  projectRefSchema,
  workspaceModeSchema,
} from "./dispatch.js";
import { serverIdSchema } from "./paseo-nodes.js";
import {
  repoProvisionModeSchema,
  repoProvisionOptionsSchema,
} from "./repo-provision.js";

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
  cleanupAttempts: z.number().int().nonnegative().max(32).optional(),
  errorSummary: z.string().max(240).optional(),
});
export type FailoverAttempt = z.infer<typeof failoverAttemptSchema>;

export const failoverTaskSpecSchema = z.strictObject({
  workspaceMode: workspaceModeSchema.optional(),
  project: projectRefSchema.optional(),
  prompt: z.string().min(1).max(65_536),
  provider: selectorSchema.optional(),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  modeId: selectorSchema.optional(),
  effort: selectorSchema.optional(),
  role: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(160).optional(),
  routing: dispatchRoutingConstraintsSchema.optional(),
  provisionRepo: repoProvisionModeSchema.optional(),
  provisionOptions: repoProvisionOptionsSchema.optional(),
}).superRefine((val, ctx) => {
  const mode = val.workspaceMode ?? "project";
  const prov = val.provisionRepo ?? "never";
  if (mode === "ephemeral") {
    if (val.project !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["project"],
        message: "project must not be set when workspaceMode is 'ephemeral'.",
      });
    }
    if (prov !== "never") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provisionRepo"],
        message: "provisionRepo cannot be combined with workspaceMode: 'ephemeral'.",
      });
    }
    return;
  }
  if (!val.project) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["project"],
      message: "project is required when workspaceMode is 'project'.",
    });
  }
  if (prov === "never" && val.provisionOptions !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["provisionOptions"],
      message: "provisionOptions requires provisionRepo other than 'never'.",
    });
  }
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
  failedServerIds: z.array(concreteServerIdSchema).max(32).optional(),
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
  const attemptId = safeTask.length <= 110
    ? `${safeTask}${suffix}`
    : `${safeTask.slice(0, 96)}-${createHash("sha256").update(safeTask, "utf8").digest("hex").slice(0, 12)}${suffix}`;
  const idempotencyKey = `fo-${attemptId}`;
  return { attemptId, idempotencyKey };
}

function stripUndefined(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripUndefined);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

function normalizeSpecForCompare(spec: FailoverTaskSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { ...spec };
  if (out.workspaceMode === "project") delete out.workspaceMode;
  if (!out.provisionRepo || out.provisionRepo === "never") {
    delete out.provisionRepo;
    delete out.provisionOptions;
  }
  return out;
}

/** Compare failover submission spec + normalized policy canonically, ignoring object key order and undefined fields. */
export function areFailoverSubmitInputsEqual(
  existing: Pick<FailoverTask, "spec" | "policy">,
  next: { spec: FailoverTaskSpec; policy?: Partial<FailoverPolicy> },
): boolean {
  const normPolicy = failoverPolicySchema.parse({ ...DEFAULT_FAILOVER_POLICY, ...(next.policy ?? {}) });
  const left = canonicalJson(stripUndefined({ spec: normalizeSpecForCompare(existing.spec), policy: existing.policy }));
  const right = canonicalJson(stripUndefined({ spec: normalizeSpecForCompare(next.spec), policy: normPolicy }));
  return left === right;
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
  workspaceId?: string;
  agentId?: string;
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
    cleanupStatus: reason === "CONFIRMED_NOT_STARTED" ? "not_running" : "pending",
    updatedAt: now,
  };
  const nextFenced = [...task.fencedAttempts, fenced].slice(-32);
  return { fencedAttempts: nextFenced, fenced };
}

function mergeAttemptIds(
  attempt: FailoverAttempt,
  probe: Pick<FailoverProbeObservation, "workspaceId" | "agentId">,
): FailoverAttempt {
  return {
    ...attempt,
    ...(probe.workspaceId && !attempt.workspaceId ? { workspaceId: probe.workspaceId } : {}),
    ...(probe.agentId && !attempt.agentId ? { agentId: probe.agentId } : {}),
  };
}

function addExclusion(existing: readonly string[], serverId: string | undefined): string[] {
  const out = [...existing];
  if (serverId && !out.includes(serverId)) out.push(serverId);
  return out.slice(-32);
}

function evaluateWaitingForHost(task: FailoverTask, now: number): LeaseTickDecision {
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

function buildCompletedDecision(
  taskWithIds: FailoverTask,
  currentWithIds: FailoverAttempt,
  probe: FailoverProbeObservation,
  now: number,
): LeaseTickDecision {
  return {
    action: "complete",
    nextTask: {
      ...taskWithIds,
      state: "completed",
      graceStartedAt: undefined,
      leaseExpiresAt: undefined,
      currentAttempt: { ...currentWithIds, status: "completed", updatedAt: now },
      ...(probe.outcomeExcerpt ? { outcomeExcerpt: probe.outcomeExcerpt } : {}),
      lastReasonCode: "COMPLETED",
      lastReason: "Task completed cleanly on assigned host.",
      updatedAt: now,
    },
  };
}

function buildRenewedDecision(
  taskWithIds: FailoverTask,
  currentWithIds: FailoverAttempt,
  probe: FailoverProbeObservation,
  now: number,
): LeaseTickDecision {
  const waitingPermission = probe.state === "waiting_permission";
  return {
    action: "renew",
    nextTask: {
      ...taskWithIds,
      leaseExpiresAt: now + taskWithIds.policy.leaseTtlMs,
      graceStartedAt: undefined,
      currentAttempt: { ...currentWithIds, status: "active", updatedAt: now },
      lastReasonCode: waitingPermission ? "WAITING_PERMISSION" : "LEASE_RENEWED",
      lastReason: waitingPermission
        ? "Attempt is alive and waiting for permission; lease renewed."
        : "Attempt is running; lease renewed.",
      updatedAt: now,
    },
  };
}

function evaluateUnreachableProbe(
  taskWithIds: FailoverTask,
  currentWithIds: FailoverAttempt,
  probe: FailoverProbeObservation,
  now: number,
): LeaseTickDecision {
  const leaseDeadline = (taskWithIds.leaseExpiresAt ?? currentWithIds.startedAt + taskWithIds.policy.leaseTtlMs) + taskWithIds.policy.gracePeriodMs;
  if (now < leaseDeadline) {
    return {
      action: "wait_grace",
      nextTask: {
        ...taskWithIds,
        graceStartedAt: taskWithIds.graceStartedAt ?? now,
        currentAttempt: { ...currentWithIds, status: "unreachable", updatedAt: now },
        lastReasonCode: "HOLD_GRACE_PERIOD",
        lastReason: "Assigned host unreachable; holding during lease + grace window before fencing.",
        updatedAt: now,
      },
    };
  }
  return decideReplacement(taskWithIds, "LEASE_EXPIRED_UNREACHABLE", "Assigned host stayed unreachable past lease + grace deadline.", probe.errorSummary, now);
}

function evaluateTerminalProbe(
  taskWithIds: FailoverTask,
  probe: FailoverProbeObservation,
  now: number,
): LeaseTickDecision {
  const notStarted = probe.state === "not_started";
  const reasonCode = notStarted ? "CONFIRMED_NOT_STARTED" : "ATTEMPT_FAILED";
  const reasonText = notStarted
    ? "Target confirmed no agent started for this attempt."
    : "Assigned attempt failed on target host.";
  return decideReplacement(taskWithIds, reasonCode, reasonText, probe.errorSummary, now);
}

/** Pure deterministic transition for one watchdog tick. Never mutates input task. */
export function evaluateLeaseTick(
  task: FailoverTask,
  probe: FailoverProbeObservation | undefined,
  now: number,
): LeaseTickDecision {
  if (isTerminalFailoverState(task.state)) return { action: "noop" };
  if (task.state === "waiting_for_host") return evaluateWaitingForHost(task, now);
  if (task.state === "queued" || !task.currentAttempt) {
    return { action: "retry_waiting", excludeServerIds: [...task.excludedServerIds] };
  }
  if (!probe || isStaleEpoch(task, probe.epoch)) return { action: "noop" };

  const currentWithIds = mergeAttemptIds(task.currentAttempt, probe);
  const taskWithIds: FailoverTask = currentWithIds === task.currentAttempt
    ? task
    : { ...task, currentAttempt: currentWithIds };

  if (probe.state === "completed") return buildCompletedDecision(taskWithIds, currentWithIds, probe, now);
  if (probe.state === "running" || probe.state === "waiting_permission") {
    return buildRenewedDecision(taskWithIds, currentWithIds, probe, now);
  }
  if (probe.state === "unreachable") return evaluateUnreachableProbe(taskWithIds, currentWithIds, probe, now);
  return evaluateTerminalProbe(taskWithIds, probe, now);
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
  const failedServerIds = fencedReason === "ATTEMPT_FAILED"
    ? addExclusion(task.failedServerIds ?? [], serverId)
    : task.failedServerIds;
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
      ...(failedServerIds && failedServerIds.length > 0 ? { failedServerIds } : {}),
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
  outcome: {
    staleDetected: boolean;
    cleanupStatus: FailoverCleanupStatus;
    cleanupAttempts?: number;
    workspaceId?: string;
    agentId?: string;
    errorSummary?: string;
  },
  now: number,
): FailoverTask {
  let changed = false;
  const nextFenced = task.fencedAttempts.map(att => {
    if (att.attemptId !== attemptId) return att;
    changed = true;
    return {
      ...att,
      ...(outcome.workspaceId && !att.workspaceId ? { workspaceId: outcome.workspaceId } : {}),
      ...(outcome.agentId && !att.agentId ? { agentId: outcome.agentId } : {}),
      staleDetected: att.staleDetected || outcome.staleDetected,
      cleanupStatus: outcome.cleanupStatus,
      ...(outcome.cleanupAttempts !== undefined ? { cleanupAttempts: outcome.cleanupAttempts } : {}),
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

/** Record an in-flight dispatch that resolved after the task was cancelled or advanced past its epoch. */
export function recordLateFencedAttempt(
  task: FailoverTask,
  attempt: { epoch: number; serverId: string; workspaceId?: string; agentId?: string; reason?: string },
  now: number,
): FailoverTask {
  const { attemptId, idempotencyKey } = buildAttemptIds(task.taskId, attempt.epoch);
  if (task.fencedAttempts.some(a => a.attemptId === attemptId)) {
    return task;
  }
  const late: FailoverAttempt = {
    epoch: attempt.epoch,
    attemptId,
    idempotencyKey,
    serverId: attempt.serverId,
    ...(attempt.workspaceId ? { workspaceId: attempt.workspaceId } : {}),
    ...(attempt.agentId ? { agentId: attempt.agentId } : {}),
    status: "fenced",
    startedAt: now,
    updatedAt: now,
    fencedAt: now,
    fencedReason: attempt.reason ?? "USER_CANCELLED_IN_FLIGHT",
    staleDetected: true,
    cleanupStatus: "pending",
  };
  return failoverTaskSchema.parse({
    ...task,
    fencedAttempts: [...task.fencedAttempts, late].slice(-32),
    updatedAt: now,
  });
}

/** Allow waiting_for_host tasks to retry transiently unreachable hosts after cooldown while preserving failed-host exclusions. */
export function resolveWaitingExclusions(
  task: FailoverTask,
  baseExcluded: readonly string[],
  now: number,
  cooldownMs: number,
): string[] {
  const dedupBase = [...new Set(baseExcluded)];
  const sticky = [...new Set([...dedupBase, ...(task.failedServerIds ?? [])])];
  if (task.waitingSince !== undefined && now - task.waitingSince >= cooldownMs) {
    if (task.excludedServerIds.some(id => !sticky.includes(id))) {
      return sticky;
    }
    if (sticky.length > dedupBase.length && now - task.waitingSince >= cooldownMs * 2) {
      return dedupBase;
    }
  }
  return [...task.excludedServerIds];
}
