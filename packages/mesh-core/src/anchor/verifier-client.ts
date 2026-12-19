import { z } from "zod";
import { LeaseWindow } from "./lease-window.js";
import { boundedText } from "../a2a/artifacts.js";
import { MeshError } from "../client/errors.js";
import type { AnchorRpcClient, AnchorVerificationClaim } from "./client.js";
import { anchorPeerIdSchema, DEFAULT_HEARTBEAT_INTERVAL_MS, publicKeySchema, verifyLeaseToken, type LeaseToken } from "./envelope.js";
import { DEFAULT_MAX_ANCHOR_TRANSFER_BYTES } from "./git-mirror.js";
import { verificationCheckResultSchema, type AttemptRecord, type GoalRecord, type TaskRecord } from "./ledger.js";
import type { AnchorWorkerHost } from "./worker-client.js";
import { cleanHead } from "./worker-git.js";

type StopReason = "epoch_fenced" | "lease_expired_offline" | "shutdown" | "canceled";
export interface VerifierClientEvent {
  type: "started" | "passed" | "failed" | "fenced" | "lease_expired_offline" | "shutdown" | "canceled" | "error";
  attemptId?: string;
  taskId?: string;
  code?: string;
}

// Redaction can expand short sensitive lines. Bound the final text before signing.
const clean = (text: string) => boundedText(text, 2048).text.slice(0, 2048);
const summary = z.string().min(1).max(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES).transform(clean);
export const verificationRunSchema = z.strictObject({
  passed: z.boolean(), summary, repairHint: summary.optional(),
  checks: z.array(verificationCheckResultSchema.extend({ summary })).max(32),
  evidence: z.array(z.strictObject({
    text: z.string().min(1).max(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES), checkId: z.string().regex(/^[\w-]{1,64}$/).optional(),
  })).max(64).optional(),
});
export type VerificationRun = z.input<typeof verificationRunSchema>;
type Prepared = Awaited<ReturnType<AnchorWorkerHost["prepareWorktree"]>>;
export interface AnchorVerifierHost {
  /** Always create a fresh detached worktree, including on the candidate's own peer. */
  prepareWorktree: AnchorWorkerHost["prepareWorktree"];
  runVerification(input: Prepared & {
    goal: GoalRecord; task: TaskRecord; attempt: AttemptRecord; leaseToken: LeaseToken; signal: AbortSignal;
  }): Promise<VerificationRun>;
  stopVerification(attemptId: string, reason: StopReason): Promise<void>;
  cleanupWorktree(input: Prepared & { attemptId: string }): Promise<void>;
  onEvent?(event: VerifierClientEvent): void;
}
export interface AnchorVerifierOptions {
  rpc: Pick<AnchorRpcClient, "claimVerification" | "workerHeartbeat" | "getGoalState" | "downloadBlob" | "uploadBlob" | "submitVerdict">;
  expectedAnchorPublicKey: string;
  expectedAnchorPeerId: string;
  workerPeerId: string;
  host: AnchorVerifierHost;
  maxConcurrentVerifications?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxTransferBytes?: number;
  now?: () => number;
  monotonicNow?: () => number;
}

type Assignment = Extract<AnchorVerificationClaim, { task: TaskRecord }>;
type Running = Assignment & {
  controller: AbortController;
  window: LeaseWindow;
  deadline?: NodeJS.Timeout;
  done?: Promise<void>;
  stopping?: Promise<void>;
};
const duration = z.int().positive().max(2_147_483_647);
const key = ({ attemptId, epoch, leaseId }: AttemptRecord) => ({ attemptId, epoch, leaseId });
function invalid(): never { throw new MeshError("FORBIDDEN", "Invalid verification assignment or result.", 403); }

export class AnchorVerifierClient {
  private readonly options: Required<AnchorVerifierOptions>;
  private readonly active = new Map<string, Running>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly listeners = new Set<(event: VerifierClientEvent) => void>();
  private polling: Promise<void> | undefined;
  private beating: Promise<void> | undefined;
  private closing: Promise<void> | undefined;

  constructor(options: AnchorVerifierOptions) {
    this.options = {
      ...options, expectedAnchorPeerId: anchorPeerIdSchema.parse(options.expectedAnchorPeerId),
      expectedAnchorPublicKey: publicKeySchema.parse(options.expectedAnchorPublicKey),
      workerPeerId: anchorPeerIdSchema.parse(options.workerPeerId),
      pollIntervalMs: duration.default(5000).parse(options.pollIntervalMs),
      heartbeatIntervalMs: duration.default(DEFAULT_HEARTBEAT_INTERVAL_MS).parse(options.heartbeatIntervalMs),
      maxConcurrentVerifications: z.int().min(1).max(64).default(1).parse(options.maxConcurrentVerifications),
      maxTransferBytes: z.int().positive().max(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES)
        .default(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES).parse(options.maxTransferBytes),
      now: options.now ?? Date.now, monotonicNow: options.monotonicNow ?? (() => performance.now()),
    };
  }

  subscribe(fn: (event: VerifierClientEvent) => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(type: VerifierClientEvent["type"], job?: Running, error?: unknown) {
    const event: VerifierClientEvent = { type,
      ...(job ? { attemptId: job.attempt.attemptId, taskId: job.task.taskId } : {}),
      ...(error ? { code: error instanceof MeshError ? error.code : "UNREADY" } : {}) };
    for (const fn of this.listeners) {
      try { fn({ ...event }); } catch { /* Observers cannot interrupt cleanup. */ }
    }
    try { this.options.host.onEvent?.(event); } catch { /* Observer only. */ }
  }

  private verify({ task, attempt }: Assignment, raw: unknown) {
    const { expectedAnchorPublicKey, expectedAnchorPeerId, workerPeerId, now } = this.options;
    const token = verifyLeaseToken(raw, { expectedAnchorPublicKey, expectedAnchorPeerId, expectedWorkerPeerId: workerPeerId,
      expectedRole: "verification", minEpoch: attempt.epoch, now: now() });
    if (task.state !== "verifying" || task.effectClass !== "A" || attempt.role !== "verification" ||
        attempt.status !== "running" || attempt.workerPeerId !== workerPeerId || task.activeAttemptId !== attempt.attemptId ||
        task.taskId !== attempt.taskId || task.goalId !== attempt.goalId || task.currentEpoch !== attempt.epoch ||
        token.attemptId !== attempt.attemptId || token.taskId !== task.taskId || token.goalId !== task.goalId ||
        token.leaseId !== attempt.leaseId || token.epoch !== attempt.epoch || token.effectClass !== task.effectClass ||
        token.repoId !== task.repoId || JSON.stringify(token.writeScope) !== JSON.stringify(task.writeScope) ||
        !task.candidateWorkerPeerId || !task.candidateRef || !task.candidateBundleDigest || !task.candidateAttemptId ||
        !task.candidateHeadSha || attempt.independence !==
          (workerPeerId === task.candidateWorkerPeerId ? "same_peer_fresh_worktree" : "different_peer")) invalid();
    return token;
  }

  start() {
    if (this.closing) throw new MeshError("UNREADY", "Verifier stopped.", 503);
    if (this.timers.length) return;
    const schedule = (fn: () => Promise<void>, ms: number) => {
      const run = () => { void fn().catch(error => this.emit("error", undefined, error)); };
      this.timers.push(setInterval(run, ms).unref());
      return run;
    };
    schedule(() => this.tickHeartbeat(), this.options.heartbeatIntervalMs);
    schedule(() => this.pollOnce(), this.options.pollIntervalMs)();
  }

  pollOnce() {
    if (this.closing) return Promise.resolve();
    return this.polling ??= this.poll().finally(() => { this.polling = undefined; });
  }

  private async poll() {
    const { rpc, maxConcurrentVerifications } = this.options;
    const slots = maxConcurrentVerifications - this.active.size;
    for (let i = 0; i < slots && !this.closing; i++) {
      const claim = await rpc.claimVerification();
      if (!claim.task || this.closing) return;
      const leaseToken = this.verify(claim, claim.leaseToken);
      if (leaseToken.expiresAt !== claim.attempt.leaseExpiresAt || this.active.has(claim.attempt.attemptId)) invalid();
      const job: Running = { ...claim, leaseToken, window: new LeaseWindow(leaseToken, this.options), controller: new AbortController() };
      this.active.set(job.attempt.attemptId, job);
      this.arm(job);
      job.done = this.run(job).catch(error => this.emit("error", job, error)).finally(() => {
        clearTimeout(job.deadline);
        this.active.delete(job.attempt.attemptId);
      });
    }
  }

  private halt(job: Running, reason: StopReason) {
    if (job.stopping) return job.stopping;
    clearTimeout(job.deadline);
    job.controller.abort();
    job.stopping = this.options.host.stopVerification(job.attempt.attemptId, reason);
    this.emit(reason === "epoch_fenced" ? "fenced" : reason, job);
    return job.stopping;
  }

  private arm(job: Running) {
    clearTimeout(job.deadline);
    job.deadline = setTimeout(() => {
      if (job.controller.signal.aborted) return;
      if (job.window.remaining() > 0) return this.arm(job);
      void this.halt(job, "lease_expired_offline").catch(error => this.emit("error", job, error));
    }, Math.max(1, job.window.remaining())).unref();
  }

  private live(job: Running) {
    if (job.controller.signal.aborted) return false;
    if (job.window.remaining() <= 0) {
      void this.halt(job, "lease_expired_offline").catch(error => this.emit("error", job, error));
      return false;
    }
    return true;
  }

  tickHeartbeat() {
    if (this.closing) return Promise.resolve();
    return this.beating ??= this.heartbeat().finally(() => { this.beating = undefined; });
  }

  private async heartbeat() {
    if (!this.active.size) {
      await this.options.rpc.workerHeartbeat({ attempts: [] });
      return;
    }
    await Promise.all([...this.active.values()].map(job => this.renew(job)));
  }

  private async renew(job: Running) {
    if (!this.live(job)) return job.stopping;
    try {
      const { leaseTokens } = await this.options.rpc.workerHeartbeat({ attempts: [key(job.attempt)] });
      if (!this.live(job)) return;
      if (leaseTokens.length !== 1) invalid();
      const token = this.verify(job, leaseTokens[0]);
      if (token.expiresAt < job.leaseToken.expiresAt) invalid();
      job.window.renew(token);
      job.leaseToken = token;
      job.attempt.leaseExpiresAt = token.expiresAt;
      this.arm(job);
    } catch (error) {
      if (!this.live(job)) return job.stopping;
      if (error instanceof MeshError && error.code === "EPOCH_FENCED") return this.halt(job, "epoch_fenced");
      if (error instanceof MeshError && ["FORBIDDEN", "UNAUTHORIZED", "KEY_MISMATCH", "IDENTITY_MISMATCH", "INVALID_RESPONSE"].includes(error.code)) {
        await this.halt(job, "canceled");
      }
      throw error;
    }
  }

  private async run(job: Running) {
    const { task, attempt, controller } = job;
    const { goalId, taskId, repoId, baseCommit } = task;
    const { host, rpc, maxTransferBytes } = this.options;
    let prepared: Prepared | undefined;
    try {
      const { goal } = await rpc.getGoalState({ goalId });
      if (goal.goalId !== goalId || goal.status !== "active" || goal.repoId !== repoId || goal.baseCommit !== baseCommit ||
          (goal.verification?.independence === "strict_different_peer" && attempt.independence !== "different_peer")) invalid();
      if (!this.live(job)) return;
      const bytes = await rpc.downloadBlob({ goalId, digest: task.candidateBundleDigest!, maxBytes: maxTransferBytes });
      if (!this.live(job)) return;
      prepared = await host.prepareWorktree({ goalId, taskId, attemptId: attempt.attemptId, repoId, baseCommit,
        resumeBundle: { bytes, baseCommit, expectedHeadSha: task.candidateHeadSha!,
          refName: "refs/agentmesh/resume/" + taskId + "/" + attempt.attemptId } });
      if (prepared.headSha !== task.candidateHeadSha || await cleanHead(prepared.cwd) !== prepared.headSha) invalid();
      if (!this.live(job)) return;
      this.emit("started", job);
      const result = verificationRunSchema.parse(await host.runVerification({
        ...structuredClone({ goal, task, attempt, ...prepared }), signal: controller.signal,
        get leaseToken() { return structuredClone(job.leaseToken); },
      }));
      if (!this.live(job)) return;
      const evidenceRefs: string[] = [];
      for (const item of result.evidence ?? []) {
        if (!this.live(job)) return;
        const evidence = boundedText(item.text, maxTransferBytes);
        if (evidence.truncated) invalid();
        const { digest } = await rpc.uploadBlob({ goalId, taskId, bytes: Buffer.from(evidence.text) });
        evidenceRefs.push(digest);
        if (item.checkId) {
          const check = result.checks.find(c => c.id === item.checkId);
          if (!check || check.evidenceRef) invalid();
          check.evidenceRef = digest;
        }
      }
      if (!this.live(job)) return;
      await rpc.submitVerdict({ ...key(attempt), candidateAttemptId: task.candidateAttemptId!,
        candidateHeadSha: task.candidateHeadSha!, passed: result.passed, summary: result.summary,
        checks: result.checks, evidenceRefs, ...(result.repairHint ? { repairHint: result.repairHint } : {}) });
      this.emit(result.passed ? "passed" : "failed", job);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof MeshError && error.code === "EPOCH_FENCED") await this.halt(job, "epoch_fenced");
        else throw error;
      }
    } finally {
      clearTimeout(job.deadline);
      controller.abort();
      try { await job.stopping; }
      finally { if (prepared) await host.cleanupWorktree({ ...prepared, attemptId: attempt.attemptId }); }
    }
  }

  stop() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    for (const timer of this.timers) clearInterval(timer);
    await this.polling;
    const jobs = [...this.active.values()];
    await Promise.all(jobs.filter(job => !job.controller.signal.aborted).map(job => this.halt(job, "shutdown")));
    await Promise.all(jobs.map(job => job.done));
    this.listeners.clear();
  }
}
