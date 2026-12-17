import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import type { AnchorWorker } from "./workers.js";
import { sha256Schema, type LeaseToken } from "./envelope.js";
import {
  attemptRecordSchema, commitSchema, escalationRecordSchema, goalRecordSchema, milestoneSchema, resolutionSchema, taskRecordSchema,
  type AttemptRecord, type EscalationRecord, type GoalRecord, type LedgerState, type TaskRecord,
} from "./ledger.js";

export function deny(): never { throw new MeshError("FORBIDDEN", "Anchor policy denied this operation.", 403); }
export function conflict(): never { throw new MeshError("CONFLICT", "Conflicting anchor state or task plan.", 409); }
function stale(): never { throw new MeshError("EPOCH_FENCED", "Attempt lease is stale or fenced.", 409); }
export const goalKey = z.strictObject({ goalId: z.uuid() });
const taskPlan = taskRecordSchema.pick({ taskId: true, dependsOn: true, writeScope: true, effectClass: true, requirements: true });
export const plan = goalKey.extend({ tasks: z.array(taskPlan).min(1).max(1024) });
export const submit = goalRecordSchema.omit({ status: true, createdAt: true, updatedAt: true }).extend({ goalId: z.uuid().optional() });
export const leaseKey = attemptRecordSchema.pick({ attemptId: true, leaseId: true, epoch: true });
export const heartbeat = z.strictObject({ attempts: z.array(leaseKey).max(64).default([]) });
export const push = leaseKey.extend(milestoneSchema.pick({
  baseSha: true, headSha: true, bundleDigest: true, checksSummary: true, nextStep: true,
}).shape);
export const completion = leaseKey.extend({
  ...attemptRecordSchema.pick({ evidenceRefs: true, usage: true }).shape,
  outcome: z.enum(["completed", "failed"]), verified: z.boolean().optional(), checksPassed: z.boolean().optional(),
  approvedHeadSha: commitSchema.optional(), actionDigest: sha256Schema.optional(),
});
export const verifyEpoch = z.strictObject({
  leaseToken: z.unknown(), approvedHeadSha: commitSchema.optional(), actionDigest: sha256Schema.optional(),
});
export const resolveInput = z.strictObject({
  escalationId: z.uuid(), resolution: resolutionSchema.omit({ epoch: true }), maxAttempts: z.int().min(1).max(20).optional(),
});

export function goalOf(state: LedgerState, id: string) {
  return state.goals.find(g => g.goalId === id) ?? deny();
}

export function submitGoal(state: LedgerState, payload: unknown, now: number) {
  const input = submit.parse(payload);
  if (state.goals.some(g => g.goalId === input.goalId)) conflict();
  const goal = goalRecordSchema.parse({ ...input, goalId: input.goalId ?? randomUUID(), status: "active", createdAt: now, updatedAt: now });
  state.goals.push(goal);
  return goal;
}

export function planTasks(state: LedgerState, payload: unknown, now: number) {
  const { goalId, tasks } = plan.parse(payload);
  const goal = goalOf(state, goalId);
  if (goal.status !== "active" || state.tasks.length + tasks.length > 1024) conflict();
  const ids = new Set(state.tasks.map(t => t.taskId));
  const graph = new Map(state.tasks.filter(t => t.goalId === goalId).map(t => [t.taskId, t.dependsOn]));
  for (const task of tasks) {
    if (ids.has(task.taskId) || !goal.guardrails.allowedEffectClasses.includes(task.effectClass) ||
        (task.effectClass === "A" && !task.writeScope.length)) conflict();
    ids.add(task.taskId);
    graph.set(task.taskId, task.dependsOn);
  }
  const done = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    const dependencies = graph.get(id);
    if (!dependencies || visiting.has(id)) conflict();
    visiting.add(id);
    for (const dep of dependencies) visit(dep);
    visiting.delete(id);
    done.add(id);
  }
  for (const task of tasks) {
    visit(task.taskId);
    state.tasks.push({ ...task, goalId, repoId: goal.repoId, baseCommit: goal.baseCommit, currentEpoch: 1,
      state: "pending", createdAt: now, updatedAt: now, attemptCount: 0 });
  }
  goal.updatedAt = now;
  return { goalId, taskIds: tasks.map(t => t.taskId) };
}

function escalate(state: LedgerState, task: TaskRecord, kind: EscalationRecord["kind"], now: number) {
  state.escalations.push(escalationRecordSchema.parse({
    escalationId: randomUUID(), goalId: task.goalId, taskId: task.taskId, kind, summary: kind.replaceAll("_", " "),
    evidenceRefs: [], status: "open", createdAt: now,
  }));
}

export function fence(state: LedgerState, attempt: AttemptRecord, status: "fenced" | "lease_expired", now: number) {
  const task = state.tasks.find(t => t.taskId === attempt.taskId && t.activeAttemptId === attempt.attemptId);
  if (!task || task.currentEpoch !== attempt.epoch) stale();
  const goal = goalOf(state, task.goalId);
  attempt.status = status;
  task.currentEpoch++;
  delete task.activeAttemptId;
  task.updatedAt = goal.updatedAt = now;
  if (task.effectClass === "A" && task.attemptCount < goal.guardrails.maxAttempts &&
      now < goal.createdAt + goal.guardrails.maxWallClockMs) {
    task.state = "pending";
  } else {
    task.state = "escalated";
    escalate(state, task, task.effectClass === "B" ? "policy_conflict" : "budget_exhausted", now);
  }
}

export function cancelGoal(state: LedgerState, payload: unknown, now: number) {
  const goal = goalOf(state, goalKey.parse(payload).goalId);
  if (goal.status !== "active" && goal.status !== "escalated") conflict();
  goal.status = "canceled";
  goal.updatedAt = now;
  for (const task of state.tasks.filter(t => t.goalId === goal.goalId)) {
    task.state = "canceled";
    task.updatedAt = now;
    task.currentEpoch++;
    delete task.activeAttemptId;
  }
  for (const attempt of state.attempts) {
    if (attempt.goalId === goal.goalId && attempt.status === "running") attempt.status = "fenced";
  }
  return { goalId: goal.goalId, status: goal.status };
}

function matches(task: TaskRecord, worker: AnchorWorker["manifest"]) {
  const r = task.requirements;
  return (!r.pinnedPeerId || worker.peerId === r.pinnedPeerId) && (!r.os || r.os === worker.os) &&
    (!r.arch || r.arch === worker.arch) && (!r.tools || r.tools.every(tool => worker.tools.includes(tool))) &&
    (!r.providers || r.providers.every(id => worker.providers.some(p => p.id === id && p.ready))) &&
    (!r.labels || r.labels.every(label => worker.labels?.includes(label)));
}

function overlaps(a: TaskRecord, b: TaskRecord) {
  if (a.repoId !== b.repoId) return false;
  return a.writeScope.some(x => b.writeScope.some(y => {
    const left = x.toLowerCase() + "/";
    const right = y.toLowerCase() + "/";
    return left.startsWith(right) || right.startsWith(left);
  }));
}

export function claim(state: LedgerState, worker: AnchorWorker["manifest"], now: number) {
  const completed = new Set(state.tasks.filter(t => t.state === "completed").map(t => t.taskId));
  const leased = state.tasks.filter(t => t.state === "leased");
  for (const task of state.tasks) {
    if (task.state !== "pending" || !task.dependsOn.every(id => completed.has(id)) ||
        !matches(task, worker) || leased.some(other => overlaps(task, other))) continue;
    const goal = goalOf(state, task.goalId);
    if (goal.status !== "active") continue;
    if (task.attemptCount >= goal.guardrails.maxAttempts || now >= goal.createdAt + goal.guardrails.maxWallClockMs) {
      task.state = "escalated";
      task.updatedAt = now;
      escalate(state, task, "budget_exhausted", now);
      continue;
    }
    if (task.effectClass === "B") {
      const heads = new Set(state.tasks.filter(t => task.dependsOn.includes(t.taskId)).map(t => t.acceptedHeadSha));
      if (heads.size > 1 || heads.has(undefined)) {
        task.state = "escalated";
        task.updatedAt = goal.updatedAt = now;
        escalate(state, task, "business_ambiguity", now);
        continue;
      }
      task.acceptedHeadSha = heads.values().next().value ?? task.baseCommit;
      escalate(state, task, "class_b_approval", now);
    }
    const attempt: AttemptRecord = {
      attemptId: randomUUID(), goalId: goal.goalId, taskId: task.taskId, workerPeerId: worker.peerId,
      epoch: task.currentEpoch, leaseId: randomUUID(), leaseExpiresAt: now + goal.guardrails.leaseTtlMs,
      startedAt: now, lastHeartbeatAt: now, milestoneSeq: 0, status: "running",
    };
    task.state = "leased";
    task.attemptCount++;
    task.activeAttemptId = attempt.attemptId;
    task.updatedAt = goal.updatedAt = now;
    state.attempts.push(attempt);
    return { goal, task, attempt };
  }
  return null;
}

export function active(state: LedgerState, peer: string, key: z.infer<typeof leaseKey>, now: number) {
  const attempt = state.attempts.find(a => a.attemptId === key.attemptId);
  if (!attempt || attempt.workerPeerId !== peer || attempt.leaseId !== key.leaseId) deny();
  const task = state.tasks.find(t => t.taskId === attempt.taskId);
  if (!task || task.state !== "leased" || task.activeAttemptId !== attempt.attemptId ||
      attempt.status !== "running" || key.epoch !== attempt.epoch || task.currentEpoch !== key.epoch ||
      now >= attempt.leaseExpiresAt) stale();
  const goal = goalOf(state, task.goalId);
  if (goal.status !== "active" || now >= goal.createdAt + goal.guardrails.maxWallClockMs) deny();
  return { attempt, task, goal };
}

export function resolveEscalation(state: LedgerState, peer: string, payload: unknown, now: number) {
  const { escalationId, resolution, maxAttempts } = resolveInput.parse(payload);
  const record = state.escalations.find(e => e.escalationId === escalationId && e.status === "open");
  if (!record) conflict();
  const goal = goalOf(state, record.goalId);
  const task = state.tasks.find(t => t.taskId === record.taskId);
  if (goal.status === "canceled") deny();
  if (record.kind === "budget_exhausted" && resolution.decision === "retry") {
    if (!task || task.state !== "escalated" || task.effectClass !== "A" ||
        !maxAttempts || maxAttempts <= goal.guardrails.maxAttempts || now >= goal.createdAt + goal.guardrails.maxWallClockMs) conflict();
    goal.guardrails.maxAttempts = maxAttempts;
    task.state = "pending";
    task.updatedAt = now;
  }
  if (record.kind === "class_b_approval") {
    if (!task || task.effectClass !== "B" || task.goalId !== goal.goalId) deny();
    const attempt = state.attempts.find(a => a.attemptId === task.activeAttemptId);
    if (!attempt || attempt.taskId !== task.taskId || attempt.goalId !== goal.goalId) deny();
    active(state, attempt.workerPeerId, attempt, now);
    if (resolution.decision === "approve" && (!resolution.actionDigest || !resolution.approvedHeadSha ||
        resolution.approvedHeadSha !== task.acceptedHeadSha)) deny();
    record.resolution = { ...resolution, epoch: task.currentEpoch };
  } else {
    record.resolution = resolution;
  }
  Object.assign(record, { status: "resolved", resolvedAt: now, resolvedBy: peer });
  goal.updatedAt = now;
  return record;
}

export function requireApproval(state: LedgerState, task: TaskRecord, input: { approvedHeadSha?: string | undefined; actionDigest?: string | undefined }) {
  if (task.effectClass !== "B") return;
  if (!input.actionDigest || !input.approvedHeadSha || task.acceptedHeadSha !== input.approvedHeadSha ||
      !state.escalations.some(e => e.taskId === task.taskId && e.goalId === task.goalId && e.kind === "class_b_approval" &&
        e.status === "resolved" && e.resolution?.decision === "approve" && e.resolution.epoch === task.currentEpoch &&
        e.resolution.actionDigest === input.actionDigest &&
        e.resolution.approvedHeadSha === input.approvedHeadSha)) deny();
}

export function checkToken(state: LedgerState, token: LeaseToken, now: number) {
  const result = active(state, token.workerPeerId, token, now);
  const { task } = result;
  if (task.goalId !== token.goalId || task.taskId !== token.taskId || task.repoId !== token.repoId ||
      task.effectClass !== token.effectClass || JSON.stringify(task.writeScope) !== JSON.stringify(token.writeScope)) deny();
  return task;
}
