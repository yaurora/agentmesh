import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import type { AnchorWorker } from "./workers.js";
import { sha256Schema, type LeaseToken } from "./envelope.js";
import {
  attemptRecordSchema, commitSchema, escalationRecordSchema, goalRecordSchema, milestoneSchema, resolutionSchema, taskRecordSchema,
  verificationVerdictSchema, type VerificationVerdict, type AttemptRecord, type EscalationRecord, type GoalRecord, type LedgerState, type TaskRecord,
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
export const verdictInput = leaseKey.extend(verificationVerdictSchema.pick({
  candidateAttemptId: true, candidateHeadSha: true, passed: true, checks: true,
  summary: true, repairHint: true, evidenceRefs: true,
}).shape);
export const verifyEpoch = z.strictObject({
  leaseToken: z.unknown(), approvedHeadSha: commitSchema.optional(), actionDigest: sha256Schema.optional(),
});
export const resolveInput = z.strictObject({
  maxRepairRounds: z.int().min(0).max(10).optional(),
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

function escalate(state: LedgerState, task: TaskRecord, kind: EscalationRecord["kind"], now: number, evidenceRefs: string[] = []) {
  state.escalations.push(escalationRecordSchema.parse({
    escalationId: randomUUID(), goalId: task.goalId, taskId: task.taskId, kind,
    summary: kind === "result_review" ? "Review candidate " + task.candidateHeadSha : kind.replaceAll("_", " "),
    evidenceRefs, status: "open", createdAt: now,
  }));
}

function withinTime(goal: GoalRecord, now: number) {
  return now < goal.createdAt + goal.guardrails.maxWallClockMs;
}

function canAttempt(task: TaskRecord, goal: GoalRecord, now: number, role: AttemptRecord["role"]) {
  if (!withinTime(goal, now)) return false;
  const { maxAttempts, maxRepairRounds } = goal.guardrails;
  if (role === "verification") return (task.verificationAttemptCount ?? 0) < maxAttempts;
  return (task.roundAttemptCount ?? task.attemptCount) < maxAttempts &&
    task.attemptCount < (maxRepairRounds + 1) * maxAttempts;
}

function exhaust(state: LedgerState, goal: GoalRecord, task: TaskRecord, now: number, evidenceRefs?: string[]) {
  task.state = "escalated";
  task.updatedAt = goal.updatedAt = now;
  escalate(state, task, "budget_exhausted", now, evidenceRefs);
}

export function fence(state: LedgerState, attempt: AttemptRecord, status: "fenced" | "lease_expired", now: number) {
  const task = state.tasks.find(t => t.taskId === attempt.taskId && t.activeAttemptId === attempt.attemptId);
  if (!task || task.currentEpoch !== attempt.epoch) stale();
  const goal = goalOf(state, task.goalId);
  attempt.status = status;
  task.currentEpoch++;
  delete task.activeAttemptId;
  task.updatedAt = goal.updatedAt = now;
  if (task.effectClass === "B") {
    task.state = "escalated";
    escalate(state, task, "policy_conflict", now);
  } else if (!canAttempt(task, goal, now, attempt.role)) {
    exhaust(state, goal, task, now);
  } else if (attempt.role === "verification") {
    task.state = "verifying";
  } else {
    task.state = task.lastVerificationFailure ? "repairing" : "pending";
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

function matchesCapabilities(task: TaskRecord, worker: AnchorWorker["manifest"]) {
  const r = task.requirements;
  return (!r.os || r.os === worker.os) &&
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

function startAttempt(state: LedgerState, goal: GoalRecord, task: TaskRecord, workerPeerId: string,
  now: number, independence?: AttemptRecord["independence"]) {
  const attempt: AttemptRecord = {
    attemptId: randomUUID(), goalId: goal.goalId, taskId: task.taskId, workerPeerId,
    epoch: task.currentEpoch, leaseId: randomUUID(), leaseExpiresAt: now + goal.guardrails.leaseTtlMs,
    startedAt: now, lastHeartbeatAt: now, milestoneSeq: 0, status: "running",
    ...(independence ? { role: "verification", independence } : { role: "execution" }),
  };
  task.activeAttemptId = attempt.attemptId;
  task.updatedAt = goal.updatedAt = now;
  state.attempts.push(attempt);
  return { goal, task, attempt };
}

export function claim(state: LedgerState, worker: AnchorWorker["manifest"], now: number) {
  const completed = new Set(state.tasks.filter(t => t.state === "completed").map(t => t.taskId));
  const reserved = state.tasks.filter(t => ["leased", "verifying", "repairing"].includes(t.state));
  for (const task of state.tasks) {
    if ((task.state !== "pending" && task.state !== "repairing") || !task.dependsOn.every(id => completed.has(id)) ||
        (task.requirements.pinnedPeerId && worker.peerId !== task.requirements.pinnedPeerId) ||
        !matchesCapabilities(task, worker) || reserved.some(other => other !== task && overlaps(task, other))) continue;
    const goal = goalOf(state, task.goalId);
    if (goal.status !== "active") continue;
    if (!canAttempt(task, goal, now, "execution")) {
      exhaust(state, goal, task, now);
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
    task.state = "leased";
    task.roundAttemptCount = (task.roundAttemptCount ?? task.attemptCount) + 1;
    task.attemptCount++;
    return startAttempt(state, goal, task, worker.peerId, now);
  }
  return null;
}

function matchesVerificationCapabilities(task: TaskRecord, worker: AnchorWorker["manifest"]) {
  // Phase 1 manifests may omit repository inventory entirely.
  return matchesCapabilities(task, worker) &&
    (!worker.repositories.length || worker.repositories.includes(task.repoId) || worker.allowClone);
}

export function claimVerification(state: LedgerState, worker: AnchorWorker["manifest"],
  admittedWorkers: AnchorWorker[], now: number) {
  for (const task of state.tasks) {
    if (task.state !== "verifying" || task.activeAttemptId || task.effectClass !== "A" ||
        !task.candidateAttemptId || !task.candidateHeadSha || !task.candidateBundleDigest ||
        !task.candidateRef || !task.candidateWorkerPeerId) continue;
    const goal = goalOf(state, task.goalId);
    if (goal.status !== "active") continue;
    if (!canAttempt(task, goal, now, "verification")) {
      exhaust(state, goal, task, now);
      continue;
    }
    if (!matchesVerificationCapabilities(task, worker)) continue;
    const samePeer = worker.peerId === task.candidateWorkerPeerId;
    if (samePeer) {
      const freshnessMs = Math.max(120_000, goal.guardrails.leaseTtlMs + goal.guardrails.leaseGraceMs);
      if (goal.verification?.independence === "strict_different_peer" ||
          admittedWorkers.some(w => w.peerId !== worker.peerId && now - w.lastHeartbeatAt <= freshnessMs &&
            matchesVerificationCapabilities(task, w.manifest))) continue;
    }
    task.verificationAttemptCount = (task.verificationAttemptCount ?? 0) + 1;
    return startAttempt(state, goal, task, worker.peerId, now, samePeer ? "same_peer_fresh_worktree" : "different_peer");
  }
  return null;
}

export function active(state: LedgerState, peer: string, key: z.infer<typeof leaseKey>, now: number,
  expectedRole: "execution" | "verification" = "execution") {
  const attempt = state.attempts.find(a => a.attemptId === key.attemptId);
  if (!attempt || attempt.workerPeerId !== peer || attempt.leaseId !== key.leaseId) deny();
  if ((attempt.role ?? "execution") !== expectedRole) deny();
  const task = state.tasks.find(t => t.taskId === attempt.taskId);
  if (!task || task.state !== (expectedRole === "verification" ? "verifying" : "leased") || task.activeAttemptId !== attempt.attemptId ||
      attempt.status !== "running" || key.epoch !== attempt.epoch || task.currentEpoch !== key.epoch ||
      now >= attempt.leaseExpiresAt) stale();
  const goal = goalOf(state, task.goalId);
  if (goal.status !== "active" || now >= goal.createdAt + goal.guardrails.maxWallClockMs) deny();
  return { attempt, task, goal };
}

export function completeGoalIfReady(state: LedgerState, goal: GoalRecord) {
  if (state.tasks.every(t => t.goalId !== goal.goalId || t.state === "completed")) goal.status = "completed";
}

export function requestResultReview(state: LedgerState, task: TaskRecord, now: number, evidenceRefs?: string[]) {
  if (!task.candidateAttemptId || !task.candidateHeadSha) conflict();
  delete task.lastVerificationFailure;
  task.state = "escalated";
  escalate(state, task, "result_review", now, evidenceRefs);
}

function requeue(task: TaskRecord, next: "pending" | "repairing") {
  // Keep latestMilestone for resumption, but never reuse a previous attempt's approval.
  delete task.candidateAttemptId;
  delete task.candidateHeadSha;
  delete task.candidateBundleDigest;
  delete task.candidateRef;
  delete task.candidateWorkerPeerId;
  delete task.acceptedRef;
  delete task.acceptedHeadSha;
  task.roundAttemptCount = task.verificationAttemptCount = 0;
  task.state = next;
}

function beginRepair(task: TaskRecord) {
  task.repairRound = (task.repairRound ?? 0) + 1;
  requeue(task, "repairing");
}

export function recordVerdict(state: LedgerState, { task, attempt, goal }: ReturnType<typeof active>,
  input: z.infer<typeof verdictInput>, now: number): VerificationVerdict {
  const { attemptId, leaseId, ...fields } = input;
  if (task.effectClass !== "A" || !attempt.independence || task.candidateAttemptId !== input.candidateAttemptId ||
      task.candidateHeadSha !== input.candidateHeadSha) conflict();
  const checks = new Map(input.checks.map(check => [check.id, check]));
  if (checks.size !== input.checks.length) conflict();
  const executor = goal.verification?.executor;
  if ((executor === "command_only" && input.checks.some(c => c.kind !== "command")) ||
      (executor === "agent_only" && input.checks.some(c => c.kind !== "agent_review"))) conflict();
  for (const required of goal.verification?.checks ?? []) {
    const result = checks.get(required.id);
    if (result && required.kind !== result.kind) conflict();
    if (input.passed && required.required && result?.status !== "passed") conflict();
  }
  const repairRound = task.repairRound ?? 0;
  const verdict = verificationVerdictSchema.parse({
    ...fields, verdictId: randomUUID(), goalId: goal.goalId, taskId: task.taskId, verificationAttemptId: attemptId,
    verifierPeerId: attempt.workerPeerId, independence: attempt.independence, repairRound, submittedAt: now,
  });
  if (state.verdicts.length >= 4096) conflict();
  state.verdicts.push(verdict);
  attempt.status = "completed";
  delete task.activeAttemptId;
  task.currentEpoch++;
  task.latestVerdictId = verdict.verdictId;
  task.updatedAt = goal.updatedAt = now;
  if (verdict.passed) {
    if (goal.verification?.requireHumanResultReview) {
      requestResultReview(state, task, now, verdict.evidenceRefs);
    } else {
      delete task.lastVerificationFailure;
      task.state = "completed";
      completeGoalIfReady(state, goal);
    }
  } else {
    task.lastVerificationFailure = {
      verdictId: verdict.verdictId, failedHeadSha: verdict.candidateHeadSha, repairRound, summary: verdict.summary,
      failedCheckIds: verdict.checks.filter(c => c.status !== "passed").map(c => c.id),
      ...(verdict.repairHint ? { repairHint: verdict.repairHint } : {}), evidenceRefs: verdict.evidenceRefs, recordedAt: now,
    };
    if (repairRound < goal.guardrails.maxRepairRounds && withinTime(goal, now)) beginRepair(task);
    else exhaust(state, goal, task, now, verdict.evidenceRefs);
  }
  return verdict;
}

export function resolveEscalation(state: LedgerState, peer: string, payload: unknown, now: number) {
  const { escalationId, resolution, maxAttempts, maxRepairRounds } = resolveInput.parse(payload);
  const { decision, note, approvedHeadSha } = resolution;
  const record = state.escalations.find(e => e.escalationId === escalationId && e.status === "open");
  if (!record) conflict();
  const goal = goalOf(state, record.goalId);
  const task = state.tasks.find(t => t.taskId === record.taskId && t.goalId === goal.goalId);
  if ((record.taskId && !task) || (goal.status !== "active" && goal.status !== "escalated")) deny();
  const limits = goal.guardrails;
  if (decision === "cancel" && ["budget_exhausted", "business_ambiguity", "policy_conflict"].includes(record.kind)) {
    if (task) {
      if (task.state !== "escalated") conflict();
      task.state = "canceled";
    } else {
      cancelGoal(state, { goalId: goal.goalId }, now);
    }
  } else switch (record.kind) {
    case "budget_exhausted": {
      if (decision !== "retry" || !task || task.state !== "escalated" || task.effectClass !== "A" ||
          !withinTime(goal, now)) conflict();
      const repairExhausted = task.lastVerificationFailure &&
        task.lastVerificationFailure.repairRound === (task.repairRound ?? 0);
      if (repairExhausted) {
        if (maxRepairRounds === undefined || maxRepairRounds <= limits.maxRepairRounds) conflict();
        limits.maxRepairRounds = maxRepairRounds;
        beginRepair(task);
      } else {
        if (!maxAttempts || maxAttempts <= limits.maxAttempts) conflict();
        limits.maxAttempts = maxAttempts;
        requeue(task, task.lastVerificationFailure ? "repairing" : "pending");
      }
      if (note) task.operatorGuidance = note;
      break;
    }
    case "business_ambiguity":
      if (decision !== "clarify" || !note?.trim()) conflict();
      if (task) {
        task.operatorGuidance = note;
        if (task.state === "escalated") requeue(task, "pending");
      } else goal.operatorGuidance = note;
      break;
    case "policy_conflict":
      if (decision !== "override_retry" || !task || task.effectClass !== "A" || task.state !== "escalated" || !note?.trim()) deny();
      task.operatorGuidance = note;
      task.currentEpoch++;
      requeue(task, "pending");
      break;
    case "class_b_approval": {
      if (!task || task.effectClass !== "B") deny();
      const attempt = state.attempts.find(a => a.attemptId === task.activeAttemptId);
      if (!attempt || attempt.taskId !== task.taskId || attempt.goalId !== goal.goalId) deny();
      active(state, attempt.workerPeerId, attempt, now);
      if (decision === "approve") {
        if (!resolution.actionDigest || !approvedHeadSha || approvedHeadSha !== task.acceptedHeadSha) deny();
      } else if (decision === "reject") {
        attempt.status = "canceled";
        delete task.activeAttemptId;
        task.currentEpoch++;
        task.state = "canceled";
      } else deny();
      record.resolution = { ...resolution, epoch: attempt.epoch };
      break;
    }
    case "result_review":
      if (!task || task.state !== "escalated" || !task.candidateAttemptId || !task.candidateHeadSha) conflict();
      if (approvedHeadSha && approvedHeadSha !== task.candidateHeadSha) deny();
      if (decision === "accept") {
        record.resolution = { ...resolution, approvedHeadSha: task.candidateHeadSha };
        task.state = "completed";
        completeGoalIfReady(state, goal);
      } else if (decision === "request_changes") {
        if (!note?.trim() || (task.repairRound ?? 0) >= 10 || !withinTime(goal, now)) conflict();
        task.operatorGuidance = note;
        task.currentEpoch++;
        beginRepair(task);
        limits.maxRepairRounds = Math.max(limits.maxRepairRounds, task.repairRound!);
      } else conflict();
      break;
  }
  if (task) task.updatedAt = now;
  if (goal.status === "escalated" && decision !== "cancel") goal.status = "active";
  record.resolution ??= resolution;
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
