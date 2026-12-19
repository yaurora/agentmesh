import { z } from "zod";
import { LeaseWindow } from "./lease-window.js";
import { MeshError } from "../client/errors.js";
import type { AnchorRpcClient, AnchorClaim } from "./client.js";
import {
  anchorPeerIdSchema, DEFAULT_HEARTBEAT_INTERVAL_MS, type LeaseToken, publicKeySchema, verifyLeaseToken,
} from "./envelope.js";
import { DEFAULT_MAX_ANCHOR_TRANSFER_BYTES } from "./git-mirror.js";
import type { AttemptRecord, GoalRecord, MilestoneRecord, TaskRecord, VerificationFailure } from "./ledger.js";
import { containsSecret } from "../tasks/brief.js";
import { checkMilestoneContent, checkWriteScope, cleanHead, createMilestoneBundle, snapshotWorktreeIfDirty, worktreeHead } from "./worker-git.js";

type StopReason = "epoch_fenced" | "lease_expired_offline" | "shutdown" | "canceled";
type AbandonReason = "closed" | "canceled" | "failed";
export interface WorkerClientEvent {
  type: "started" | "milestone" | "milestone_oversize" | "completed" | "fenced" | "lease_expired_offline" |
    "shutdown" | "canceled" | "error";
  agentId?: string;
  attemptId?: string;
  taskId?: string;
  headSha?: string;
  code?: string;
  reason?: AbandonReason;
}
export interface AnchorWorkerHost {
  prepareWorktree(input: {
    goalId: string; taskId: string; attemptId: string; repoId: string; baseCommit: string;
    resumeBundle?: { bytes: Buffer; baseCommit: string; expectedHeadSha: string; refName: string };
  }): Promise<{ cwd: string; workspaceId?: string; headSha: string }>;
  startAttempt(input: {
    goal: GoalRecord; task: TaskRecord; attempt: AttemptRecord; leaseToken: LeaseToken;
    cwd: string; workspaceId?: string; resumedFromMilestone?: MilestoneRecord | null;
    repairContext?: VerificationFailure; operatorGuidance?: string;
  }): Promise<{ agentId: string }>;
  stopAttempt(agentId: string, reason: StopReason): Promise<void>;
  onEvent?(event: WorkerClientEvent): void;
}
export interface AnchorWorkerOptions {
  rpc: AnchorRpcClient;
  expectedAnchorPublicKey: string;
  expectedAnchorPeerId: string;
  workerPeerId: string;
  host: AnchorWorkerHost;
  replication?: (worker: WorkerAttempt, rpc: AnchorRpcClient) => Promise<void>;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  milestoneIntervalMs?: number;
  maxConcurrentAttempts?: number;
  maxTransferBytes?: number;
  now?: () => number;
  monotonicNow?: () => number;
}

export interface WorkerAttempt {
  agentId: string;
  goal: GoalRecord;
  task: TaskRecord;
  attempt: AttemptRecord;
  leaseToken: LeaseToken;
  leaseExpiresAt: number;
  cwd: string;
  workspaceId?: string;
  lastPushedHeadSha: string;
  anchorHasBaseCommit: boolean;
  inFlightPush: boolean;
  fenced: boolean;
}
type Running = WorkerAttempt & { window: LeaseWindow; stopReason?: StopReason; stopping?: Promise<void>; queue: Promise<void>; deadline?: NodeJS.Timeout; abandoning?: AbandonReason };
type Progress = { checksSummary?: string; nextStep?: string };
type Completion = Omit<Parameters<AnchorRpcClient["completeAttempt"]>[0], "leaseId" | "epoch" | "attemptId">;
const interval = z.int().min(1).max(2_147_483_647);
const key = ({ attemptId, leaseId, epoch }: AttemptRecord) => ({ attemptId, leaseId, epoch });
const isFenced = (error: unknown) => error instanceof MeshError && error.code === "EPOCH_FENCED";
function invalid(): never { throw new MeshError("FORBIDDEN", "Worker assignment or lease binding is invalid.", 403); }

export class AnchorWorkerClient {
  private readonly active = new Map<string, Running>();
  private readonly listeners = new Set<(event: WorkerClientEvent) => void>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly options: Required<Omit<AnchorWorkerOptions, "replication">> & Pick<AnchorWorkerOptions, "replication">;
  private polling: Promise<void> | undefined;
  private beating: Promise<void> | undefined;
  private closing: Promise<void> | undefined;

  constructor(options: AnchorWorkerOptions) {
    this.options = {
      ...options,
      expectedAnchorPublicKey: publicKeySchema.parse(options.expectedAnchorPublicKey),
      expectedAnchorPeerId: anchorPeerIdSchema.parse(options.expectedAnchorPeerId),
      workerPeerId: anchorPeerIdSchema.parse(options.workerPeerId),
      pollIntervalMs: interval.default(5000).parse(options.pollIntervalMs),
      heartbeatIntervalMs: interval.default(DEFAULT_HEARTBEAT_INTERVAL_MS).parse(options.heartbeatIntervalMs),
      milestoneIntervalMs: interval.default(180_000).parse(options.milestoneIntervalMs),
      maxConcurrentAttempts: z.int().min(1).max(64).default(2).parse(options.maxConcurrentAttempts),
      maxTransferBytes: z.int().min(1).max(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES)
        .default(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES).parse(options.maxTransferBytes),
      now: options.now ?? Date.now, monotonicNow: options.monotonicNow ?? (() => performance.now()),
    };
  }

  subscribe(fn: (event: WorkerClientEvent) => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  activeAttempts(): WorkerAttempt[] {
    return Array.from(this.active.values(), ({ queue, deadline, abandoning, window, stopReason, stopping, ...state }) => structuredClone(state));
  }

  private emit(type: WorkerClientEvent["type"], state?: Running, error?: unknown) {
    const event: WorkerClientEvent = { type,
      ...(type === "canceled" && state?.abandoning ? { reason: state.abandoning } : {}),
      ...(state ? { agentId: state.agentId, taskId: state.task.taskId, attemptId: state.attempt.attemptId,
        headSha: state.lastPushedHeadSha } : {}),
      ...(error ? { code: error instanceof MeshError ? error.code : "UNREADY" } : {}) };
    for (const listener of this.listeners) {
      try { listener({ ...event }); } catch { /* Observers cannot veto fencing. */ }
    }
    try { this.options.host.onEvent?.(event); } catch { /* Observer only. */ }
  }

  start() {
    if (this.closing) throw new MeshError("UNREADY", "Worker stopped.", 503);
    if (this.timers.length) return;
    const schedule = (fn: () => Promise<void>, ms: number) => {
      const run = () => { void fn().catch(error => this.emit("error", undefined, error)); };
      this.timers.push(setInterval(run, ms).unref());
      return run;
    };
    schedule(() => this.tickHeartbeat(), this.options.heartbeatIntervalMs);
    schedule(() => this.tickPeriodicMilestones(), this.options.milestoneIntervalMs);
    schedule(() => this.pollOnce(), this.options.pollIntervalMs)();
  }

  private verify(token: unknown, task: TaskRecord, attempt: AttemptRecord) {
    const { expectedAnchorPublicKey, expectedAnchorPeerId, workerPeerId, now } = this.options;
    const lease = verifyLeaseToken(token, { expectedAnchorPublicKey, expectedAnchorPeerId,
      expectedWorkerPeerId: workerPeerId, expectedRole: "execution", minEpoch: attempt.epoch, now: now() });
    if ((attempt.role ?? "execution") !== "execution" || attempt.workerPeerId !== workerPeerId || attempt.status !== "running" || task.state !== "leased" ||
        task.goalId !== attempt.goalId || task.taskId !== attempt.taskId || task.activeAttemptId !== attempt.attemptId ||
        task.currentEpoch !== attempt.epoch || lease.epoch !== attempt.epoch || lease.leaseId !== attempt.leaseId ||
        lease.attemptId !== attempt.attemptId || lease.taskId !== task.taskId || lease.goalId !== task.goalId ||
        lease.repoId !== task.repoId || lease.effectClass !== task.effectClass ||
        JSON.stringify(lease.writeScope) !== JSON.stringify(task.writeScope)) invalid();
    return lease;
  }

  pollOnce(): Promise<void> {
    if (this.closing) return Promise.resolve();
    return this.polling ??= this.poll().finally(() => { this.polling = undefined; });
  }

  private async poll() {
    while (!this.closing && this.active.size < this.options.maxConcurrentAttempts) {
      const claim = await this.options.rpc.claimWork();
      if (!claim.task || this.closing) return;
      await this.launch(claim);
    }
  }

  private async launch(claim: Extract<AnchorClaim, { task: TaskRecord }>) {
    const { task, attempt, latestMilestone, anchorHasBaseCommit } = claim;
    const { rpc, host, maxTransferBytes } = this.options;
    const { goalId, taskId, repoId, baseCommit } = task;
    const { attemptId } = attempt;
    const leaseToken = this.verify(claim.leaseToken, task, attempt);
    if (leaseToken.expiresAt !== attempt.leaseExpiresAt) invalid();
    const window = new LeaseWindow(leaseToken, this.options);
    const { goal } = await rpc.getGoalState({ goalId });
    if (goal.status !== "active" || goal.goalId !== goalId || goal.repoId !== repoId || goal.baseCommit !== baseCommit) invalid();
    const resumeBundle = latestMilestone ? {
      bytes: await rpc.downloadBlob({ goalId, digest: latestMilestone.bundleDigest, maxBytes: maxTransferBytes }),
      expectedHeadSha: latestMilestone.headSha, baseCommit, refName: "refs/agentmesh/resume/" + taskId + "/" + attemptId,
    } : undefined;
    if (this.closing) return;
    const prepared = await host.prepareWorktree({ goalId, taskId, repoId, baseCommit, attemptId, ...(resumeBundle ? { resumeBundle } : {}) });
    const { cwd, workspaceId, headSha } = prepared;
    if (headSha !== (latestMilestone?.headSha ?? baseCommit) || await worktreeHead(cwd) !== headSha) invalid();
    if (task.effectClass === "A") await checkWriteScope(cwd, baseCommit, leaseToken.writeScope);
    if (this.closing) return;
    if (window.remaining() <= 0) invalid();
    this.verify(leaseToken, task, attempt);
    const workspace = workspaceId === undefined ? {} : { workspaceId };
    const operatorGuidance = task.operatorGuidance ?? goal.operatorGuidance;
    const { agentId } = await host.startAttempt(structuredClone({
      goal, task, attempt, leaseToken, cwd, ...workspace, resumedFromMilestone: latestMilestone,
      ...(task.lastVerificationFailure ? { repairContext: task.lastVerificationFailure } : {}),
      ...(operatorGuidance ? { operatorGuidance } : {}),
    }));
    if (!agentId || this.active.has(agentId)) invalid();
    const state: Running = { window, agentId, goal, task, attempt, leaseToken, leaseExpiresAt: leaseToken.expiresAt, cwd, ...workspace,
      lastPushedHeadSha: headSha, anchorHasBaseCommit, inFlightPush: false, fenced: false, queue: Promise.resolve() };
    this.active.set(agentId, state);
    if (this.closing || window.remaining() <= 0) return this.halt(state, this.closing ? "shutdown" : "lease_expired_offline");
    this.armDeadline(state);
    this.emit("started", state);
  }

  private armDeadline(state: Running) {
    clearTimeout(state.deadline);
    // A network call can hang beyond expiry. The deadline is independent of the heartbeat loop.
    state.deadline = setTimeout(() => {
      if (state.fenced) return;
      if (state.window.remaining() > 0) return this.armDeadline(state);
      void this.halt(state, "lease_expired_offline").catch(error => this.emit("error", state, error));
    }, Math.max(1, state.window.remaining())).unref();
  }

  private release(state: Running) {
    state.fenced = true;
    clearTimeout(state.deadline);
    this.active.delete(state.agentId);
  }

  private async halt(state: Running, reason: StopReason) {
    if (state.stopping) return state.stopping;
    if (this.active.get(state.agentId) !== state) return;
    if (!state.fenced) {
      state.fenced = true;
      clearTimeout(state.deadline);
      state.stopReason = reason;
      this.emit(reason === "epoch_fenced" ? "fenced" : reason, state);
    }
    // Revocation is immediate. Capacity stays occupied until the host confirms stop.
    state.stopping = this.options.host.stopAttempt(state.agentId, state.stopReason ?? reason)
      .then(() => this.release(state)).finally(() => { delete state.stopping; });
    return state.stopping;
  }

  private renew(state: Running, token: LeaseToken) {
    if (state.fenced || token.expiresAt < state.leaseExpiresAt) return;
    state.window.renew(token);
    state.leaseToken = token;
    state.leaseExpiresAt = state.attempt.leaseExpiresAt = token.expiresAt;
    this.armDeadline(state);
  }

  tickHeartbeat(): Promise<void> {
    if (this.closing) return Promise.resolve();
    return this.beating ??= this.heartbeat([...this.active.values()]).finally(() => { this.beating = undefined; });
  }

  private async heartbeat(states: Running[]): Promise<void> {
    const { rpc } = this.options;
    if (!states.length) {
      await rpc.workerHeartbeat({ attempts: [] });
      return;
    }
    const expired = states.filter(s => s.fenced || s.window.remaining() <= 0);
    const stops = expired.map(s => this.halt(s, "lease_expired_offline"));
    const live = states.filter(s => !s.fenced && !s.abandoning);
    // Stop failures remain observable without starving other attempts of renewal.
    const results = await Promise.allSettled([this.renewLive(live), ...stops]);
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  private async renewLive(live: Running[]) {
    const { rpc } = this.options;
    if (!live.length) return;
    try {
      const response = await rpc.workerHeartbeat({ attempts: live.map(s => key(s.attempt)) });
      if (response.leaseTokens.length !== live.length) invalid();
      const leases = live.map((s, i) => this.verify(response.leaseTokens[i], s.task, s.attempt));
      await Promise.all(live.map(async (s, i) => {
        if (s.window.remaining() <= 0) return this.halt(s, "lease_expired_offline");
        this.renew(s, leases[i]!);
        s.attempt.lastHeartbeatAt = response.lastHeartbeatAt;
      }));
    } catch (error) {
      if (live.length > 1 && (isFenced(error) || (error instanceof MeshError && error.code === "FORBIDDEN"))) {
        const results = await Promise.allSettled(live.map(s => this.heartbeat([s])));
        results.forEach((result, index) => {
          if (result.status === "rejected") this.emit("error", live[index], result.reason);
        });
        return;
      }
      if (isFenced(error)) {
        await this.halt(live[0]!, "epoch_fenced");
        return;
      }
      await Promise.all(live.filter(s => s.window.remaining() <= 0).map(s => this.halt(s, "lease_expired_offline")));
      if (error instanceof MeshError && ["FORBIDDEN", "UNAUTHORIZED", "KEY_MISMATCH", "IDENTITY_MISMATCH", "INVALID_RESPONSE"].includes(error.code)) {
        await Promise.all(live.map(s => this.halt(s, "canceled")));
      }
      throw error;
    }
  }

  private state(agentId: string) {
    const state = this.active.get(agentId);
    if (!state || state.abandoning || this.closing) throw new MeshError("UNREADY", "No active worker attempt.", 503);
    return state;
  }

  private async live(state: Running) {
    if (state.window.remaining() <= 0) await this.halt(state, "lease_expired_offline");
    if (state.fenced) throw new MeshError("EPOCH_FENCED", "Worker attempt stopped.", 409);
  }

  private serialize<T>(state: Running, fn: () => Promise<T>) {
    const run = state.queue.then(async () => {
      await this.live(state);
      try { return await fn(); }
      catch (error) {
        if (isFenced(error)) await this.halt(state, "epoch_fenced");
        throw error;
      }
    });
    state.queue = run.then(() => {}, () => {});
    return run;
  }

  onTurnSettled(agentId: string, opts: Progress = {}) {
    return this.milestone(this.state(agentId), true, false, opts);
  }

  pushProgress(agentId: string, { snapshotDirty = false, ...opts }: Progress & { snapshotDirty?: boolean } = {}) {
    return this.milestone(this.state(agentId), snapshotDirty, !!(opts.checksSummary || opts.nextStep), opts);
  }

  async tickPeriodicMilestones() {
    if (this.closing) return;
    await Promise.all([...this.active.values()].filter(s => !s.fenced && !s.abandoning && !s.inFlightPush && s.task.effectClass === "A")
      .map(s => this.milestone(s, false, false, {})));
  }

  private milestone(state: Running, snapshot: boolean, force: boolean, metadata: Progress) {
    return this.serialize(state, async () => {
      const { task, cwd, attempt } = state;
      if (task.effectClass !== "A") invalid();
      state.inFlightPush = true;
      try {
        const headSha = snapshot
          ? await snapshotWorktreeIfDirty(cwd, "AgentMesh milestone " + task.taskId, task.writeScope, task.baseCommit)
          : await cleanHead(cwd);
        // An unchanged base has no commit range, even for a metadata-only progress report.
        if (!headSha || headSha === task.baseCommit || (!force && headSha === state.lastPushedHeadSha)) return;
        if (!snapshot) await checkWriteScope(cwd, task.baseCommit, task.writeScope);
        await this.live(state);
        if (containsSecret(metadata.checksSummary ?? "") || containsSecret(metadata.nextStep ?? "")) {
          throw new MeshError("FORBIDDEN", "Sensitive milestone metadata.", 403);
        }
        await checkMilestoneContent(cwd, task.baseCommit, headSha, task.writeScope, !state.anchorHasBaseCommit);
        const bundle = await createMilestoneBundle(cwd, task.baseCommit, headSha,
          { includeBase: !state.anchorHasBaseCommit, maxBytes: this.options.maxTransferBytes });
        await this.live(state);
        const { digest } = await this.options.rpc.uploadBlob({ goalId: task.goalId, taskId: task.taskId, bytes: bundle.bytes });
        await this.live(state);
        const result = await this.options.rpc.pushMilestone({
          ...metadata, ...key(attempt), baseSha: task.baseCommit, headSha, bundleDigest: digest,
        });
        const milestone = result.latestMilestone;
        if (milestone.headSha !== headSha || milestone.baseSha !== task.baseCommit || milestone.bundleDigest !== digest ||
            milestone.attemptId !== attempt.attemptId || milestone.epoch !== attempt.epoch) invalid();
        await this.live(state);
        this.renew(state, this.verify(result.leaseToken, task, attempt));
        state.lastPushedHeadSha = headSha;
        state.anchorHasBaseCommit = true;
        task.latestMilestone = milestone;
        attempt.milestoneSeq = milestone.seq;
        attempt.latestHeadSha = headSha;
        attempt.latestBundleDigest = digest;
        if (this.options.replication) {
          try {
            const { queue, deadline, abandoning, window, stopReason, stopping, ...snapshot } = state;
            await this.options.replication(structuredClone(snapshot), this.options.rpc);
            await this.live(state);
          } catch (error) {
            await this.halt(state, isFenced(error) ? "epoch_fenced" : "canceled");
            throw error;
          }
        }
        this.emit("milestone", state);
        return milestone;
      } catch (error) {
        if (error instanceof MeshError && error.status === 413 && error.message.includes("milestone_oversize")) {
          this.emit("milestone_oversize", state, error);
          return;
        }
        throw error;
      } finally { state.inFlightPush = false; }
    });
  }

  /** A local close leaves the Anchor lease to expire under the goal's failover policy. */
  async abandonAttempt(agentId: string, reason: AbandonReason = "closed",
    options: { flushMilestone?: boolean } = {}): Promise<void> {
    const state = this.active.get(agentId);
    if (!state || state.fenced || state.abandoning || this.closing) return;
    state.abandoning = reason;
    if (options.flushMilestone !== false && state.task.effectClass === "A" && state.window.remaining() > 0) {
      // milestone serializes behind any push already in progress.
      await this.milestone(state, true, false, {}).catch(error => this.emit("error", state, error));
    } else {
      await state.queue;
    }
    if (state.fenced) return;
    this.release(state);
    this.emit("canceled", state);
  }

  completeAttempt(agentId: string, input: Completion) {
    const state = this.state(agentId);
    return this.serialize(state, async () => {
      if (input.outcome === "completed" && state.task.effectClass === "A") {
        const checkpoint = state.task.latestMilestone;
        if (!checkpoint || checkpoint.attemptId !== state.attempt.attemptId ||
            checkpoint.epoch !== state.attempt.epoch || checkpoint.headSha !== await cleanHead(state.cwd))
          throw new MeshError("CONFLICT", "Save the exact final worktree revision before completion.", 409);
        await this.live(state);
      }
      const result = await this.options.rpc.completeAttempt({ ...input, ...key(state.attempt) });
      this.release(state);
      this.emit("completed", state);
      return result;
    });
  }

  stop() { return this.shutdown(); }

  shutdown(timeoutMs = 5000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) invalid();
    return this.closing ??= this.flush(timeoutMs);
  }

  private async flush(timeoutMs: number) {
    for (const timer of this.timers) clearInterval(timer);
    const states = [...this.active.values()];
    let deadline: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => { deadline = setTimeout(resolve, timeoutMs); });
    const pushes = states.filter(s => !s.fenced && !s.abandoning && s.task.effectClass === "A").map(s =>
      this.milestone(s, true, false, {}).catch(error => this.emit("error", s, error)));
    try {
      await Promise.race([Promise.all([...pushes, this.polling?.catch(error => this.emit("error", undefined, error))]), timeout]);
      await Promise.all(states.map(s => this.halt(s, "shutdown")));
    } finally {
      clearTimeout(deadline);
      this.listeners.clear();
    }
  }
}
