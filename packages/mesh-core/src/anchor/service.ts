import { z } from "zod";
import type { ClassAHandoff, Recovery } from "./handoff.js";
import { MeshError } from "../client/errors.js";
import { DurableDedupStore, MAX_DEDUP_RESULT_BYTES } from "./dedup.js";
import {
  anchorPeerIdSchema, canonicalJson, InstallationIdentity, publicKeySchema, signAnchorReply, signLeaseToken,
  verifyAnchorRequest, verifyLeaseToken, type AnchorEnvelope, type AnchorReply,
} from "./envelope.js";
import { AnchorGitMirror, getChunkSchema, putChunkSchema } from "./git-mirror.js";
import {
  active, cancelGoal, checkToken, claim, completion, conflict, deny, fence, goalKey, goalOf, heartbeat, planTasks,
  claimVerification, completeGoalIfReady, push, recordVerdict, requestResultReview, requireApproval,
  resolveEscalation, submitGoal, verdictInput, verifyEpoch,
} from "./kernel.js";
import { FileAnchorStorage, type AnchorStorage, type AttemptRecord, type LedgerState, type TaskRecord } from "./ledger.js";
import { anchorManifestSchema, AnchorWorkerRegistry } from "./workers.js";

const operatorOps = ["anchor_register_worker", "anchor_readmit_worker", "anchor_remove_worker",
  "anchor_submit_goal", "anchor_plan_tasks", "anchor_resolve_escalation", "anchor_cancel_goal"];
const workerOps = ["anchor_worker_heartbeat", "anchor_claim_work", "anchor_push_milestone", "anchor_complete_attempt",
  "anchor_claim_verification", "anchor_submit_verdict"];
const reads = ["anchor_list_goals", "anchor_list_workers", "anchor_get_goal_state", "anchor_get_artifact_chunk", "anchor_verify_epoch"];
export const anchorTools = Object.freeze([...operatorOps, ...workerOps, ...reads, "anchor_put_artifact_chunk"]);
export const register = z.strictObject({ peerId: anchorPeerIdSchema, publicKey: publicKeySchema, manifest: anchorManifestSchema });
export const remove = z.strictObject({ peerId: anchorPeerIdSchema });
export const listInput = z.strictObject({ limit: z.int().min(1).max(100).default(50) });

function listGoals(state: LedgerState, limit: number) {
  const open = state.escalations.filter(e => e.status === "open").sort((a, b) => b.createdAt - a.createdAt);
  const priority = (status: string) => Number(status === "active" || status === "escalated");
  const goals = state.goals.toSorted((a, b) => priority(b.status) - priority(a.status) || b.updatedAt - a.updatedAt)
    .slice(0, limit).map(({ goalId, repoId, baseCommit, status, objective, createdAt, updatedAt }) => {
      const taskCounts = { pending: 0, leased: 0, verifying: 0, repairing: 0, completed: 0, escalated: 0, failed: 0, canceled: 0 };
      for (const t of state.tasks) if (t.goalId === goalId) taskCounts[t.state]++;
      return { goalId, repoId, baseCommit, status, objectivePreview: objective.slice(0, 240), createdAt, updatedAt,
        taskCounts, openEscalationCount: open.filter(e => e.goalId === goalId).length };
    });
  const recentFailovers = state.attempts.filter(a => a.status === "lease_expired" || a.status === "fenced")
    .sort((a, b) => b.lastHeartbeatAt - a.lastHeartbeatAt).slice(0, 50)
    .map(({ attemptId, goalId, taskId, workerPeerId, epoch, status, lastHeartbeatAt }) =>
      ({ attemptId, goalId, taskId, workerPeerId, epoch, status, lastHeartbeatAt }));
  // Keep whole records, accounting for UTF-8 and JSON escaping of evidence and summaries.
  let remaining = 512_000 - Buffer.byteLength(JSON.stringify({ goals, recentFailovers }));
  const openEscalations = [];
  for (const item of open.slice(0, 100)) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (remaining < 0) break;
    openEscalations.push(item);
  }
  return { goals, openEscalations, recentFailovers };
}

const empty = z.strictObject({});

export interface DeliveryAnchorConfig {
  dataDir: string;
  anchorPeerId: string;
  operators: ReadonlyMap<string, string>;
  storage?: AnchorStorage;
  handoff?: ClassAHandoff;
}

function failure(error: unknown) {
  if (error instanceof MeshError) return { ok: false, payload: { code: error.code, status: error.status ?? 400 } };
  if (error instanceof z.ZodError) return { ok: false, payload: { code: "INVALID_RESPONSE", status: 400 } };
  return { ok: false, payload: { code: "UNREADY", status: 503 } };
}

export class DeliveryAnchor {
  private queue = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  // Undefined is unmanaged. Null means binding started but majority publication did not finish.
  private handoff?: ClassAHandoff | null;
  private watchdogFailed = false;

  private constructor(
    readonly anchorPeerId: string, private operators: Map<string, string>, private identity: InstallationIdentity,
    private storage: AnchorStorage, private dedup: DurableDedupStore, private workers: AnchorWorkerRegistry,
    private mirror: AnchorGitMirror,
  ) {}

  get publicKey() { return this.identity.publicKey; }

  static async open(config: DeliveryAnchorConfig) {
    const { dataDir, anchorPeerId } = config;
    anchorPeerIdSchema.parse(anchorPeerId);
    const operators = new Map(config.operators);
    if (!operators.size) deny();
    for (const [peer, key] of operators) {
      if (peer === anchorPeerId) deny();
      anchorPeerIdSchema.parse(peer);
      publicKeySchema.parse(key);
    }
    const storage = config.storage ?? await FileAnchorStorage.open(dataDir);
    try {
      const workers = await AnchorWorkerRegistry.open(dataDir);
      for (const peer of operators.keys()) if (workers.get(peer)) deny();
      const anchor = new DeliveryAnchor(anchorPeerId, operators, await InstallationIdentity.open(dataDir), storage,
        await DurableDedupStore.open(dataDir), workers, await AnchorGitMirror.open(dataDir));
      if ((await storage.load()).handoffId) {
        if (!config.handoff) deny();
        await anchor.manageClassA(config.handoff);
      } else if (config.handoff) deny();
      return anchor;
    } catch (error) {
      await storage.stop();
      throw error;
    }
  }

  manageClassA(handoff: ClassAHandoff) {
    return this.serialize(async () => {
      if (this.handoff !== undefined) conflict();
      await handoff.attach(this.storage, this.anchorPeerId, this.publicKey, this.operators, this.workers,
        () => { this.handoff = null; });
      this.handoff = handoff;
    });
  }

  private requireBinding() {
    if (this.handoff === null) throw new MeshError("UNREADY", "Managed authority binding incomplete.", 503);
  }

  private serialize<T>(fn: () => Promise<T>) {
    if (this.stopped) return Promise.reject(new MeshError("UNREADY", "Anchor stopped.", 503));
    const result = this.queue.then(fn);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.queue;
    await this.dedup.stop();
    await this.workers.stop();
    await this.storage.stop();
  }

  startWatchdog(intervalMs = 5000) {
    z.int().min(1).max(2_147_483_647).parse(intervalMs);
    if (this.stopped || this.timer) conflict();
    this.timer = setInterval(() => {
      void this.tickWatchdog().catch(error => {
        // An intentionally fenced watchdog leaves the authority guard responsible for stale requests.
        this.watchdogFailed = !(this.handoff && error instanceof MeshError && error.code === "EPOCH_FENCED");
      });
    }, intervalMs).unref();
  }

  tickWatchdog(now?: number) {
    return this.serialize(async () => {
      const at = z.int().nonnegative().parse(now ?? Date.now());
      this.requireBinding();
      await this.mirror.expireStaging(at);
      const snapshot = await this.storage.load();
      const expired = snapshot.attempts.filter(a => a.status === "running" &&
        (!this.workers.get(a.workerPeerId) || at >= a.leaseExpiresAt + goalOf(snapshot, a.goalId).guardrails.leaseGraceMs));
      const expire = async (reserve?: () => Promise<void>) => {
        for (const a of expired) {
          await this.storage.appendAudit({ event: this.workers.get(a.workerPeerId) ? "lease_expired" : "fenced",
            at, goalId: a.goalId, taskId: a.taskId, attemptId: a.attemptId, epoch: a.epoch });
        }
        await reserve?.();
        await this.storage.mutate(state => {
          for (const old of expired) {
            const attempt = state.attempts.find(a => a.attemptId === old.attemptId)!;
            fence(state, attempt, this.workers.get(attempt.workerPeerId) ? "lease_expired" : "fenced", at);
          }
        });
      };
      if (expired.length) {
        if (this.handoff) await this.handoff.guard(this.storage, "watchdog", "", at, expire);
        else await expire();
      }
      this.watchdogFailed = false;
      return expired.length;
    });
  }

  handleRequest(verifiedXPeerId: string, rawEnvelope: unknown, expectedToolName?: string, now?: number): Promise<AnchorReply> {
    return this.serialize(async () => {
      const at = now ?? Date.now();
      const operator = this.operators.get(verifiedXPeerId);
      const pin = operator ?? this.workers.requireAdmitted(verifiedXPeerId).publicKey;
      const request = verifyAnchorRequest(rawEnvelope, { verifiedXPeerId, expectedTargetPeerId: this.anchorPeerId,
        expectedSenderPublicKey: pin, now: at });
      const { operation, requestId } = request;
      if ((expectedToolName !== undefined && operation !== expectedToolName) ||
          (request.anchorPeerId !== undefined && request.anchorPeerId !== this.anchorPeerId) ||
          !anchorTools.includes(operation) || (operatorOps.includes(operation) && !operator) ||
          (workerOps.includes(operation) && operator)) deny();

      const reply = (result: { ok: boolean; payload: unknown }) => signAnchorReply(this.identity, {
        requestId, senderPeerId: this.anchorPeerId, targetPeerId: verifiedXPeerId, now: now ?? Date.now(), ...result,
      });
      const run = async (reserve?: () => Promise<void>, recovery?: Recovery) => {
        if (reads.includes(operation)) return reply({ ok: true, payload: await this.read(request, at, recovery) });
        // Recheck participation even for a retry that could hit the durable reply cache.
        if (operation === "anchor_put_artifact_chunk") {
          const input = putChunkSchema.parse(request.payload);
          if (!operator && !input.taskId) deny();
          this.participate(await this.storage.load(), verifiedXPeerId, input.goalId, at, input.taskId);
        }
        const result = await this.dedup.execute(request, async () => {
          try {
            await this.storage.appendAudit({ at, event: "mutation", requestId });
            await reserve?.();
            return { ok: true, payload: await this.mutate(request, at, recovery) };
          } catch (error) {
            // An uncertain managed write must not clear its durable pending reservation.
            if (reserve && !(error instanceof z.ZodError || (error instanceof MeshError &&
                ["CONFLICT", "EPOCH_FENCED", "FORBIDDEN", "UNAUTHORIZED"].includes(error.code)))) throw error;
            return failure(error);
          }
        }, at);
        return reply(result);
      };
      try {
        this.requireBinding();
        if (this.watchdogFailed) throw new MeshError("UNREADY", "Watchdog unavailable.", 503);
        return await (this.handoff ? this.handoff.guard(this.storage, operation, verifiedXPeerId, at, run) : run());
      } catch (error) { return reply(failure(error)); }
    });
  }

  private participates(state: LedgerState, peer: string, goalId: string, now: number, taskId?: string) {
    const tasks = state.tasks.filter(t => t.goalId === goalId && (!taskId || taskId === t.taskId));
    if (this.operators.has(peer)) return !taskId || tasks.length > 0;
    if (goalOf(state, goalId).status !== "active") return false;
    const leased = new Map(tasks.map(t => [t.taskId, t]));
    return state.attempts.some(a => {
      const task = leased.get(a.taskId);
      return a.goalId === goalId && a.workerPeerId === peer && a.status === "running" && now < a.leaseExpiresAt &&
        task?.activeAttemptId === a.attemptId && task.currentEpoch === a.epoch &&
        task.state === (a.role === "verification" ? "verifying" : "leased");
    });
  }

  private participate(state: LedgerState, peer: string, goalId: string, now: number, taskId?: string) {
    if (!this.participates(state, peer, goalId, now, taskId)) deny();
    return goalOf(state, goalId);
  }

  private async read({ operation, senderPeerId: peer, payload }: AnchorEnvelope, now: number, recovery?: Recovery) {
    if (operation === "anchor_list_workers") {
      if (!this.operators.has(peer)) deny();
      empty.parse(payload);
      const workers = this.workers.list().map(w => ({ ...w, fresh: this.workers.isFresh(w.peerId, 120_000, now) }));
      return { workers, removals: this.workers.listRemovals() };
    }
    const state = await this.storage.load();
    if (operation === "anchor_list_goals") {
      if (!this.operators.has(peer)) deny();
      return listGoals(state, listInput.parse(payload).limit);
    }
    if (operation === "anchor_get_artifact_chunk") {
      const input = getChunkSchema.parse(payload);
      const scope = this.mirror.getScopes(input.digest).find(s =>
        (!input.goalId || input.goalId === s.goalId) && this.participates(state, peer, s.goalId, now));
      if (!scope) deny();
      return this.mirror.getChunk({ ...input, goalId: scope.goalId });
    }
    if (operation === "anchor_verify_epoch") {
      const input = verifyEpoch.parse(payload);
      const lease = verifyLeaseToken(input.leaseToken, {
        expectedAnchorPublicKey: this.publicKey, expectedAnchorPeerId: this.anchorPeerId, expectedRole: "execution",
        ...(!this.operators.has(peer) ? { expectedWorkerPeerId: peer } : {}), now,
      });
      this.workers.requireAdmitted(lease.workerPeerId);
      const task = checkToken(state, lease, now);
      requireApproval(state, task, input);
      return { valid: true, epoch: task.currentEpoch };
    }
    const { goalId } = goalKey.parse(payload);
    const goal = this.participate(state, peer, goalId, now);
    const tasks = state.tasks.filter(t => t.goalId === goalId);
    return { goal, tasks, ...(recovery && tasks.some(t => t.taskId === recovery.taskId) ? { recovery } : {}), attempts: state.attempts.filter(a => a.goalId === goalId),
      escalations: state.escalations.filter(e => e.goalId === goalId), verdicts: state.verdicts.filter(v => v.goalId === goalId) };
  }

  private token(task: TaskRecord, attempt: AttemptRecord, now: number) {
    return signLeaseToken(this.identity, {
      goalId: task.goalId, taskId: task.taskId, attemptId: attempt.attemptId, epoch: attempt.epoch,
      leaseId: attempt.leaseId, anchorPeerId: this.anchorPeerId, workerPeerId: attempt.workerPeerId,
      role: attempt.role ?? "execution", effectClass: task.effectClass, repoId: task.repoId,
      writeScope: task.writeScope, now, ttlMs: attempt.leaseExpiresAt - now,
    });
  }

  private async mutate(request: AnchorEnvelope, now: number, recovery?: Recovery): Promise<unknown> {
    const { operation, payload, senderPeerId: peer } = request;
    if (operation === "anchor_register_worker" || operation === "anchor_readmit_worker") {
      const input = register.parse(payload);
      if (this.operators.has(input.peerId) || input.peerId === this.anchorPeerId) deny();
      if (operation === "anchor_readmit_worker") {
        const worker = await this.workers.readmit(input.peerId, input.publicKey, input.manifest, now);
        return { peerId: worker.peerId, readmittedAt: worker.readmittedAt! };
      }
      const worker = await this.workers.register(input.peerId, input.publicKey, input.manifest, now);
      return { peerId: worker.peerId, registeredAt: worker.registeredAt };
    }
    if (operation === "anchor_remove_worker") {
      const { peerId } = remove.parse(payload);
      if (this.operators.has(peerId) || peerId === this.anchorPeerId) deny();
      const removal = await this.workers.remove(peerId, peer, now);
      await this.storage.mutate(state => {
        for (const attempt of state.attempts) {
          if (attempt.workerPeerId === peerId && attempt.status === "running") fence(state, attempt, "fenced", now);
        }
      });
      return removal;
    }
    if (operation === "anchor_put_artifact_chunk") {
      return this.mirror.putChunk(putChunkSchema.parse(payload), now);
    }
    return this.storage.mutate(async state => {
      const result = await this.transition(state, request, now, recovery);
      if (Buffer.byteLength(canonicalJson({ ok: true, payload: result })) > MAX_DEDUP_RESULT_BYTES) {
        throw new MeshError("INVALID_RESPONSE", "Mutation reply too large.", 413);
      }
      return result;
    });
  }

  private async promote(task: TaskRecord, attemptId: string, expectedHeadSha: string) {
    task.acceptedRef = await this.mirror.promoteAcceptedRef({
      repoId: task.repoId, goalId: task.goalId, taskId: task.taskId, attemptId, expectedHeadSha,
    });
    task.acceptedHeadSha = expectedHeadSha;
  }

  private async transition(state: LedgerState, request: AnchorEnvelope, now: number, recovery?: Recovery): Promise<unknown> {
    const { operation, senderPeerId: peer, payload } = request;
    const check = (key: { epoch: number; leaseId: string; attemptId: string }, role: "execution" | "verification" = "execution") => {
      if ((request.epoch !== undefined && request.epoch !== key.epoch) ||
          (request.leaseId !== undefined && request.leaseId !== key.leaseId)) deny();
      return active(state, peer, key, now, role);
    };
    switch (operation) {
      case "anchor_submit_goal": return submitGoal(state, payload, now);
      case "anchor_plan_tasks": return planTasks(state, payload, now);
      case "anchor_resolve_escalation": {
        const record = resolveEscalation(state, peer, payload, now);
        if (record.kind === "result_review" && record.resolution?.decision === "accept") {
          const task = state.tasks.find(t => t.goalId === record.goalId && t.taskId === record.taskId);
          if (!task?.candidateAttemptId || !task.candidateHeadSha) conflict();
          await this.promote(task, task.candidateAttemptId, task.candidateHeadSha);
        }
        return record;
      }
      case "anchor_cancel_goal": return cancelGoal(state, payload, now);
      case "anchor_claim_work": {
        empty.parse(payload);
        const assignment = claim(state, this.workers.requireAdmitted(peer).manifest, now);
        if (!assignment) return { task: null };
        const { task, attempt } = assignment;
        return { task, attempt, leaseToken: this.token(task, attempt, now), latestMilestone: task.latestMilestone ?? null,
          anchorHasBaseCommit: await this.mirror.hasCommit(task.repoId, task.baseCommit) };
      }
      case "anchor_claim_verification": {
        empty.parse(payload);
        const assignment = claimVerification(state, this.workers.requireAdmitted(peer).manifest, this.workers.list(), now);
        if (!assignment) return { task: null };
        const { task, attempt } = assignment;
        return { task, attempt, leaseToken: this.token(task, attempt, now) };
      }
      case "anchor_submit_verdict": {
        const input = verdictInput.parse(payload);
        const assignment = check(input, "verification");
        const { task, goal } = assignment;
        const refs = new Set(input.evidenceRefs);
        for (const result of input.checks) if (result.evidenceRef) refs.add(result.evidenceRef);
        for (const digest of refs) {
          if (!this.mirror.getScopes(digest).some(s => s.goalId === goal.goalId && (!s.taskId || s.taskId === task.taskId))) deny();
        }
        const verdict = recordVerdict(state, assignment, input, now);
        if (verdict.passed && !goal.verification?.requireHumanResultReview) {
          await this.promote(task, verdict.candidateAttemptId, verdict.candidateHeadSha);
        }
        return { verdictId: verdict.verdictId, task, goalStatus: goal.status };
      }
      case "anchor_worker_heartbeat": {
        const { attempts } = heartbeat.parse(payload);
        const leaseTokens = attempts.map(key => {
          const role = state.attempts.find(a => a.attemptId === key.attemptId)?.role;
          const { task, attempt, goal } = check(key, role);
          attempt.lastHeartbeatAt = now;
          attempt.leaseExpiresAt = now + goal.guardrails.leaseTtlMs;
          return this.token(task, attempt, now);
        });
        await this.workers.heartbeat(peer, now);
        return { lastHeartbeatAt: now, leaseTokens };
      }
      case "anchor_push_milestone": {
        const input = push.parse(payload);
        const { task, attempt, goal } = check(input);
        const { repoId, goalId, taskId } = task;
        const { attemptId, headSha, baseSha, bundleDigest, checksSummary, nextStep } = input;
        if (baseSha !== task.baseCommit && baseSha !== task.latestMilestone?.headSha) conflict();
        const { ref } = await this.mirror.ingestMilestoneBundle({ repoId, goalId, taskId, attemptId, bundleDigest,
          baseCommit: baseSha, expectedHeadSha: headSha, namespace: "attempts" });
        attempt.latestHeadSha = headSha;
        attempt.latestBundleDigest = bundleDigest;
        attempt.leaseExpiresAt = now + goal.guardrails.leaseTtlMs;
        task.latestMilestone = { attemptId, epoch: attempt.epoch, seq: ++attempt.milestoneSeq, headSha, baseSha,
          bundleDigest, ref, pushedAt: now, ...(checksSummary ? { checksSummary } : {}), ...(nextStep ? { nextStep } : {}) };
        task.updatedAt = goal.updatedAt = now;
        return { latestMilestone: task.latestMilestone, leaseToken: this.token(task, attempt, now) };
      }
      case "anchor_complete_attempt": {
        const input = completion.parse(payload);
        const { task, attempt, goal } = check(input);
        if (input.outcome === "failed") {
          task.state = "failed";
          goal.status = "failed";
        } else if (task.effectClass === "B") {
          requireApproval(state, task, input);
          task.state = "completed";
        } else {
          const milestone = task.latestMilestone;
          if (!attempt.latestHeadSha || milestone?.attemptId !== attempt.attemptId) conflict();
          if (this.handoff && (recovery?.taskId !== task.taskId || recovery.checkpoint !== "recoverable")) conflict();
          const needsVerifying = !!this.handoff || goal.verification?.mode === "independent_required" ||
            input.verified === false || input.checksPassed === false || !(input.verified || input.checksPassed);
          if (needsVerifying || goal.verification?.requireHumanResultReview) {
            task.candidateAttemptId = attempt.attemptId;
            task.candidateHeadSha = attempt.latestHeadSha;
            task.candidateBundleDigest = milestone.bundleDigest;
            task.candidateRef = milestone.ref;
            task.candidateWorkerPeerId = attempt.workerPeerId;
            task.verificationAttemptCount = 0;
            task.currentEpoch++;
            if (needsVerifying) task.state = "verifying";
            else requestResultReview(state, task, now, input.evidenceRefs);
          } else {
            await this.promote(task, attempt.attemptId, attempt.latestHeadSha);
            task.state = "completed";
          }
        }
        attempt.status = input.outcome;
        if (input.usage) attempt.usage = input.usage;
        if (input.evidenceRefs) attempt.evidenceRefs = input.evidenceRefs;
        delete task.activeAttemptId;
        task.updatedAt = goal.updatedAt = now;
        completeGoalIfReady(state, goal);
        return { task, goalStatus: goal.status };
      }
      default: deny();
    }
  }
}
