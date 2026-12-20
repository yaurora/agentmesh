import { setTimeout as delay } from "node:timers/promises";
import { MeshError } from "../client/errors.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { DEFAULT_MAX_ANCHOR_TRANSFER_BYTES } from "./git-mirror.js";
import { checkMilestoneContent, checkWriteScope, cleanHead, workerGit } from "./worker-git.js";
import type { AnchorRpcClient } from "./client.js";
import {
  checkoutPortableCheckpoint, createPortableCheckpoint, participant, restorePortableCheckpoint, verifyCheckpointReceipt,
  type CheckpointInput, type CheckpointPins, type CheckpointReceipt, type PortableCheckpoint,
} from "./checkpoint.js";
import { type AnchorReply, type InstallationIdentity, leaseTokenSchema, payloadDigest, signPayload, verifyLeaseToken, verifySignedPayload } from "./envelope.js";
import { HandoffVotes, RaftVotes, type RaftRegister, fenced, unavailable, type Vote } from "./handoff-votes.js";
import { deny } from "./kernel.js";
import { FileAnchorStorage, taskRecordSchema, type AnchorStorage, type LedgerState } from "./ledger.js";
import { ensureOwnerDirectory, readOwnerBytes, writeOwnerBytes } from "./storage.js";
import type { WorkerAttempt } from "./worker-client.js";
import type { AnchorWorkerRegistry } from "./workers.js";

export const raftHandoffSchema = taskRecordSchema.pick({ goalId: true, taskId: true, repoId: true, baseCommit: true, writeScope: true })
  .extend({ anchor: participant, producer: participant, receiver: participant, successor: participant }).strict();
const assignment = raftHandoffSchema.extend({
    voters: z.array(z.strictObject({ domain: participant.shape.domain, dir: z.string().min(1) })).min(3).max(31) }).strip();
type Assignment = z.infer<typeof assignment>;
export type ClassAHandoffConfig = Assignment & {
  dataDir: string; available?: (domain: string) => boolean; now?: () => number;
};
export type RaftHandoffConfig = Omit<ClassAHandoffConfig, "voters" | "available">;
export type CheckpointOffer = { revision: string; digest: string };
class LeaseProtected extends MeshError {}

function staleRevision(error: unknown) {
  return error instanceof MeshError && error.code === "EPOCH_FENCED" && error.status === 409;
}

async function interruptible<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work(), stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}

type Continuation = {
  identity: InstallationIdentity; workDir: string;
  ready(): Promise<{ network: boolean; eligible: boolean; pendingEffects: boolean }>;
  run(input: { cwd: string; manifest: PortableCheckpoint["manifest"]; epoch: number; signal: AbortSignal }): Promise<void>;
};
type ManagedAnchor = { manageClassA(handoff: ClassAHandoff): Promise<void> };
type Receiver = { receiverIdentity: InstallationIdentity; operator: AnchorRpcClient };
export const recoverySchema = z.strictObject({
  taskId: z.uuid(), authority: z.literal("raft-2-of-3"), checkpoint: z.enum(["recoverable", "unconfirmed"]),
});
export type Recovery = z.infer<typeof recoverySchema>;
type Context = Omit<CheckpointInput, "domain" | "identity" | "parent" | "worker">;

// Resolve existing ancestors before creating a new directory. An offline voter may be absent.
async function destination(path: string): Promise<string> {
  try { return (await realpath(path)).normalize("NFC").toLowerCase(); }
  catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) deny();
    return join(await destination(parent), basename(path).normalize("NFC").toLowerCase());
  }
}

function position(receipt: CheckpointReceipt | null) {
  if (!receipt) return null;
  const { attemptId, epoch, seq, headSha, revision } = receipt;
  return { attemptId, epoch, seq, headSha, revision };
}

/** Fixed membership for one pre-authorized Class A continuation. */
export class ClassAHandoff {
  private issuer?: AnchorStorage;
  private binding = false;
  private readonly pins: Assignment;
  private readonly votes: HandoffVotes | RaftVotes;
  private readonly dir: string;
  private readonly now: () => number;

  private constructor(config: ClassAHandoffConfig | RaftHandoffConfig, register?: RaftRegister) {
    const { dataDir, now, ...policy } = config;
    const p: Assignment = this.pins = register ? { ...raftHandoffSchema.parse(policy), voters: [] } : assignment.parse(config);
    const peers = [p.anchor, p.producer, p.receiver, p.successor];
    for (const field of ["publicKey", "peerId"] as const) {
      if (new Set(peers.map(peer => peer[field])).size !== peers.length) deny();
    }
    this.dir = resolve(dataDir);
    this.now = now ?? Date.now;
    if (!p.writeScope.length) deny();
    if (register) {
      if (peers.some(peer => !register.voters.some(v => v.domain === peer.domain))) deny();
      const original = [p.anchor.domain, p.producer.domain];
      if (original.includes(p.receiver.domain) || original.includes(p.successor.domain)) deny();
      this.votes = new RaftVotes(register, "/agentmesh/handoff/v1/" + p.goalId + "/" + p.taskId, payloadDigest(p));
      return;
    }
    if (new Set(peers.map(peer => peer.domain)).size !== peers.length || !("voters" in config)) deny();
    p.voters.sort((a, b) => a.domain.localeCompare(b.domain));
    for (const v of p.voters) v.dir = resolve(v.dir);
    if (new Set(p.voters.map(v => v.domain)).size !== p.voters.length ||
        new Set(p.voters.map(v => v.dir)).size !== p.voters.length) deny();
    this.votes = new HandoffVotes(payloadDigest(p), p.voters, config.available ?? (() => true));
  }

  /** Validate the issuer and pending task under the Anchor queue before creating the shared key. */
  static async bindRaft(config: RaftHandoffConfig, register: RaftRegister, anchor: ManagedAnchor) {
    if (!register) unavailable();
    const h = new ClassAHandoff(config, register);
    h.binding = true;
    try { await h.manage(anchor); }
    finally { h.binding = false; }
    if (!h.issuer) unavailable();
    return h;
  }

  static async provisionRaft(config: RaftHandoffConfig, register: RaftRegister) {
    if (!register) unavailable();
    const h = new ClassAHandoff(config, register);
    await ensureOwnerDirectory(h.dir);
    await h.votes.provision();
    return h;
  }

  static async openRaft(config: RaftHandoffConfig, register: RaftRegister) {
    if (!register) unavailable();
    const h = new ClassAHandoff(config, register);
    await h.votes.transact(async () => {}, true);
    return h;
  }

  static async provision(config: ClassAHandoffConfig) {
    const h = new ClassAHandoff(config);
    await ensureOwnerDirectory(h.dir);
    await h.votes.provision();
    return h;
  }

  static async open(config: ClassAHandoffConfig) {
    const h = new ClassAHandoff(config);
    await h.votes.transact(async () => {});
    return h;
  }

  manage(anchor: ManagedAnchor) {
    return anchor.manageClassA(this);
  }

  /** @internal Called under the original Anchor's serialized management queue. */
  async attach(storage: AnchorStorage, peer: string, key: string, operators: ReadonlyMap<string, string>,
    workers: AnchorWorkerRegistry, beginBinding: () => void) {
    const p = this.pins;
    if (peer !== p.anchor.peerId || key !== p.anchor.publicKey || operators.get(p.receiver.peerId) !== p.receiver.publicKey ||
        workers.requireAdmitted(p.producer.peerId).publicKey !== p.producer.publicKey ||
        workers.requireAdmitted(p.successor.peerId).publicKey !== p.successor.publicKey) deny();
    const state = await storage.load();
    if (this.binding && state.handoffId) deny();
    if (!state.handoffId) {
      const tasks = state.tasks.filter(t => t.goalId === p.goalId);
      const task = tasks[0];
      const goal = state.goals.find(g => g.goalId === p.goalId);
      if (!goal || goal.status !== "active" || goal.guardrails.allowedEffectClasses.join() !== "A" ||
          goal.guardrails.allowedEgress.length || tasks.length !== 1 || !task || task.taskId !== p.taskId ||
          task.effectClass !== "A" || task.state !== "pending" || task.currentEpoch !== 1 || task.attemptCount ||
          task.dependsOn.length || Object.keys(task.requirements).length || task.repoId !== p.repoId ||
          task.baseCommit !== p.baseCommit || payloadDigest(task.writeScope) !== payloadDigest(p.writeScope) ||
          state.tasks.some(t => t !== task && !["completed", "failed", "canceled"].includes(t.state)) ||
          state.attempts.some(a => a.status === "running") || state.escalations.some(e => e.status === "open")) deny();
      if (this.binding) {
        if (!(this.votes instanceof RaftVotes) || !(storage instanceof FileAnchorStorage)) deny();
        await ensureOwnerDirectory(this.dir);
        try { await this.votes.provision(); }
        catch (error) {
          // A previous create may have lost its reply. Only the exact pristine policy can be reused below.
          if (!staleRevision(error)) throw error;
        }
      }
    }
    await this.votes.transact(async (v, commit) => {
      if (state.handoffId) {
        if (state.handoffId !== this.votes.id || v.ledger !== payloadDigest(state)) unavailable();
        if (v.pending) await this.clearPending(storage, v, commit);
        return;
      }
      if (v.pending || v.ledger || (this.binding && !RaftVotes.isInitial(v))) deny();
      // From the first local write onward the issuer must never fall back to unmanaged operation.
      beginBinding();
      await storage.mutate(draft => { draft.handoffId = this.votes.id; });
      const bound = await storage.load();
      if (bound.handoffId !== this.votes.id) unavailable();
      await commit({ ...v, ledger: payloadDigest(bound) });
    }, true);
    this.issuer = storage;
  }

  private async clearPending(storage: AnchorStorage, v: Vote, commit: (next: Vote) => Promise<void>) {
    if (!(this.votes instanceof RaftVotes) || !(storage instanceof FileAnchorStorage) || v.decision || !v.ledger) unavailable();
    const cleared = { ...v, pending: false };
    await storage.withUnchangedBinding(this.votes.id, v.ledger, () => commit(cleared));
    return cleared;
  }

  private lease(state: LedgerState): Vote["lease"] {
    const task = state.tasks.find(t => t.taskId === this.pins.taskId)!;
    const goal = state.goals.find(g => g.goalId === task.goalId)!;
    const attempt = state.attempts.find(a => a.attemptId === task.activeAttemptId);
    if (!attempt || attempt.status !== "running" || goal.status !== "active" || task.state !== "leased") return null;
    if (attempt.epoch !== 1 || attempt.workerPeerId !== this.pins.producer.peerId) fenced();
    return { attemptId: attempt.attemptId, epoch: 1, leaseId: attempt.leaseId, leaseExpiresAt: attempt.leaseExpiresAt,
      ...(this.votes instanceof RaftVotes ? { protectMs: goal.guardrails.leaseTtlMs + goal.guardrails.leaseGraceMs } : {}),
      graceUntil: attempt.leaseExpiresAt + goal.guardrails.leaseGraceMs,
      budgetUntil: goal.createdAt + goal.guardrails.maxWallClockMs, milestone: task.latestMilestone ?? null };
  }

  /** @internal Reserve the exact ledger generation before any managed mutation, including replay-cache hits. */
  guard<T extends AnchorReply | void>(storage: AnchorStorage, operation: string, peer: string, at: number,
    fn: (reserve?: () => Promise<void>, recovery?: Recovery) => Promise<T>) {
    return this.votes.transact(async (v, commit) => {
      if (v.decision) fenced();
      if (this.issuer !== storage) unavailable();
      if (v.pending) v = await this.clearPending(storage, v, commit);
      const state = await storage.load();
      if (v.ledger !== payloadDigest(state) || state.handoffId !== this.votes.id) unavailable();
      if (operation === "anchor_claim_work" && (peer !== this.pins.producer.peerId ||
          state.tasks.find(t => t.taskId === this.pins.taskId)?.currentEpoch !== 1)) fenced();
      const completion = operation === "anchor_complete_attempt" && this.votes instanceof RaftVotes &&
        peer === this.pins.producer.peerId;
      const recovery: Recovery | undefined = this.votes instanceof RaftVotes &&
        (operation === "anchor_get_goal_state" || completion) ? {
          taskId: this.pins.taskId, authority: "raft-2-of-3",
          checkpoint: this.confirmed(v, state) ? "recoverable" : "unconfirmed",
        } : undefined;
      if (["anchor_get_goal_state", "anchor_list_workers", "anchor_list_goals", "anchor_get_artifact_chunk",
          "anchor_put_artifact_chunk", "anchor_verify_epoch"].includes(operation)) return fn(undefined, recovery);
      if (!completion && !["anchor_claim_work", "anchor_worker_heartbeat", "anchor_push_milestone", "anchor_cancel_goal",
          "watchdog"].includes(operation)) deny();
      // Leave the expired lease and its checkpoint intact for the designated Raft successor.
      if (this.votes instanceof RaftVotes && v.lease && Math.max(at, this.now()) >= v.lease.graceUntil) fenced();
      // Reserve only once a mutation is about to start.
      let reserved = false;
      const result = await fn(async () => {
        try { await commit({ ...v, pending: true }); }
        catch (error) {
          if (this.votes instanceof RaftVotes && operation === "anchor_worker_heartbeat" && staleRevision(error)) {
            // A receipt can win the CAS without changing authority. Leave it intact and renew on the next tick.
            const receiptOnly = await this.votes.transact(async fresh =>
              !fresh.decision && !fresh.closed && !!fresh.lease && fresh.ledger === v.ledger &&
              fresh.previous === payloadDigest(v) && fresh.generation === v.generation + 1 &&
              payloadDigest(fresh.lease) === payloadDigest(v.lease) &&
              Math.max(at, this.now()) < Math.min(fresh.lease.leaseExpiresAt, fresh.lease.budgetUntil) &&
              fresh.receipt?.revision !== v.receipt?.revision && !!this.confirmed(fresh));
            if (receiptOnly) throw new MeshError("UNREADY", "Checkpoint confirmed during heartbeat.", 503);
          }
          throw error;
        }
        reserved = true;
      }, recovery);
      let lease = v.lease;
      if (reserved) {
        const next = await storage.load();
        lease = this.lease(next);
        const closed = this.votes instanceof RaftVotes && !lease &&
          next.tasks.some(t => t.taskId === this.pins.taskId && t.state !== "pending");
        await commit({ ...v, ledger: payloadDigest(next), lease, ...(closed ? { closed: true } : {}) });
      }
      // The durable dedup store may remember a successful grant that has since been superseded.
      if (result?.ok) {
        const grants = z.object({ leaseToken: leaseTokenSchema.optional(),
          leaseTokens: z.array(leaseTokenSchema).optional() }).parse(result.payload);
        for (const token of grants.leaseTokens ?? (grants.leaseToken ? [grants.leaseToken] : [])) {
          if (!lease || lease.leaseId !== token.leaseId || lease.attemptId !== token.attemptId ||
              lease.epoch !== token.epoch || token.expiresAt !== lease.leaseExpiresAt ||
              Math.max(at, this.now()) >= token.expiresAt) fenced();
        }
      }
      return result;
    }, true);
  }

  private expected(v: Vote, revision: string, parent: CheckpointPins["parent"],
    m = v.lease?.milestone): CheckpointPins {
    if (!m || m.attemptId !== (v.lease?.attemptId ?? v.receipt?.attemptId) || m.epoch !== 1) unavailable();
    const { producer, receiver, anchor, goalId, taskId, repoId, baseCommit, writeScope } = this.pins;
    return { producer, receiver, anchorDomain: anchor.domain, goalId, taskId, repoId, baseCommit, writeScope,
      attemptId: m.attemptId, epoch: m.epoch, seq: m.seq, headSha: m.headSha, revision, parent };
  }

  private confirmed(v: Vote, state?: LedgerState) {
    // A closed producer has no lease. Only the guarded goal read can attest its final candidate.
    const candidate = v.closed && state?.tasks.find(t => t.taskId === this.pins.taskId && t.state === "verifying");
    const m = candidate ? candidate.latestMilestone : v.lease?.milestone;
    if (!v.receipt || m?.seq !== v.receipt.seq) return null;
    if (candidate && (candidate.candidateAttemptId !== m.attemptId || candidate.candidateHeadSha !== m.headSha)) return null;
    return verifyCheckpointReceipt(v.receipt, this.expected(v, v.receipt.revision, v.receipt.parent, m));
  }

  /** Relay cursor only. It can identify a receipt behind the current milestone. */
  previousReceiptRevision(): Promise<string | null> {
    return this.votes.transact(async v => v.receipt?.revision ?? null);
  }

  latest() {
    return this.votes.transact(async v => this.confirmed(v));
  }

  deadline() {
    return this.votes.transact(async v => {
      if (!v.lease) unavailable();
      return { leaseExpiresAt: v.lease.leaseExpiresAt, graceUntil: v.lease.graceUntil };
    });
  }

  /** Only poll reads and a definitive refusal from the quorum clock. Never replay a lost decision. */
  async pollSuccessor(input: Continuation & {
    signal: AbortSignal; intervalMs?: number; timeoutMs?: number; maxAttempts?: number;
  }) {
    if (!(this.votes instanceof RaftVotes) || input.identity.publicKey !== this.pins.successor.publicKey) deny();
    const interval = z.int().positive().max(60_000).parse(input.intervalMs ?? 2_000);
    const attempts = z.int().positive().max(100_000).parse(input.maxAttempts ?? 300);
    const timeout = z.int().positive().max(86_400_000).parse(input.timeoutMs ?? 600_000);
    const timer = new AbortController();
    const signal = AbortSignal.any([timer.signal, input.signal]);
    const handle = setTimeout(() => timer.abort(new MeshError("UNREADY", "Successor polling timed out.", 503)), timeout);
    const poll = async () => {
      for (let n = 0; n < attempts; n++) {
        signal.throwIfAborted();
        const candidate = await interruptible(signal, () => this.votes.transact(async v => {
          if (v.decision || v.closed) fenced();
          if (!v.lease || this.now() < v.lease.graceUntil) return null;
          if (this.now() >= v.lease.budgetUntil) fenced();
          return this.confirmed(v);
        })).catch(error => {
          if (error instanceof MeshError && error.code === "UNREADY") return null;
          throw error;
        });
        signal.throwIfAborted();
        if (candidate) {
          try {
            return await this.continueOnce({ ...input, signal, epoch: candidate.epoch, revision: candidate.revision });
          } catch (error) {
            if (!(error instanceof LeaseProtected)) throw error;
          }
        }
        if (n + 1 < attempts) await delay(interval, undefined, { signal });
      }
      unavailable();
    };
    try { return await poll(); }
    finally { clearTimeout(handle); }
  }

  /** Execute one private continuation. A consumed decision cannot be replayed, even after a host crash. */
  async continueOnce({ revision, epoch, identity, workDir, ready, run, signal = new AbortController().signal }:
    Continuation & { revision: string; epoch: number; signal?: AbortSignal }) {
    signal.throwIfAborted();
    const successor = this.pins.successor;
    if (identity.publicKey !== successor.publicKey) deny();
    const current = await interruptible(signal, () => this.votes.transact(async v => {
      if (v.decision || v.closed || epoch !== 1) fenced();
      const receipt = this.confirmed(v);
      if (!receipt || receipt.revision !== revision || !v.lease || this.now() < v.lease.graceUntil) unavailable();
      return { prior: payloadDigest(v), expected: this.expected(v, revision, receipt.parent), lease: v.lease };
    }));

    // Re-import the stored wire bytes in an empty repository. Never execute in the replica or trust a cached checkout.
    signal.throwIfAborted();
    const bytes = await readOwnerBytes(join(this.dir, revision, "portable.json"), DEFAULT_MAX_ANCHOR_TRANSFER_BYTES);
    if (!bytes) unavailable();
    const root = await destination(resolve(z.string().min(1).parse(workDir)));
    for (const path of [this.dir, ...this.pins.voters.map(voter => voter.dir)]) {
      const reserved = await destination(path);
      if (root === reserved || root.startsWith(reserved + sep) || reserved.startsWith(root + sep)) deny();
    }
    await ensureOwnerDirectory(workDir);
    const stage = await mkdtemp(join(workDir, ".continuation-"));
    let verified = false;
    try {
      const { cwd, manifest } = await checkoutPortableCheckpoint({ dataDir: stage,
        expected: current.expected, checkpoint: JSON.parse(bytes.toString("utf8")) });
      const { lease } = current;
      if (manifest.remaining.attempts < 1 || manifest.milestoneDigest !== lease.milestone?.bundleDigest ||
          manifest.pushedAt + manifest.remaining.wallClockMs !== lease.budgetUntil) deny();
      signal.throwIfAborted();
      const evidence = z.strictObject({ network: z.literal(true), eligible: z.literal(true),
        pendingEffects: z.literal(false) }).safeParse(await interruptible(signal, ready));
      if (!evidence.success) deny();
      signal.throwIfAborted();
      await interruptible(signal, () => this.votes.transact(async (v, commit) => {
        if (v.decision || payloadDigest(v) !== current.prior) fenced();
        if (await cleanHead(cwd) !== manifest.headSha) unavailable();
        const at = z.int().nonnegative().parse(this.now());
        if (at < lease.graceUntil || at >= lease.budgetUntil) unavailable();
        const request = { policy: this.votes.id, previous: current.prior, successor, epoch: epoch + 1,
          revision, at, challenge: randomUUID(), ...evidence.data };
        const tag = "am.local.class-a.continuation.v1";
        const proof = signPayload(identity, tag, request);
        if (!verifySignedPayload(successor.publicKey, tag, request, proof)) deny();
        signal.throwIfAborted();
        try { await commit({ ...v, decision: payloadDigest({ request, proof }) }); }
        catch (error) {
          if (error instanceof MeshError && error.code === "UNREADY" && error.status === 425) {
            throw new LeaseProtected("UNREADY", "Quorum lease remains active.", 425);
          }
          throw error;
        }
      }));
      const remaining = lease.budgetUntil - this.now();
      if (remaining <= 0) unavailable();
      const execution = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      execution.throwIfAborted();
      await interruptible(execution, () => run({ cwd, manifest: structuredClone(manifest), epoch: epoch + 1, signal: execution }));
      execution.throwIfAborted();
      const headSha = await cleanHead(cwd);
      if (!headSha || headSha === manifest.headSha || this.now() >= lease.budgetUntil) deny();
      await workerGit(cwd, ["merge-base", "--is-ancestor", manifest.headSha, headSha]);
      await checkWriteScope(cwd, manifest.baseCommit, manifest.writeScope);
      await checkMilestoneContent(cwd, manifest.baseCommit, headSha, manifest.writeScope, true);
      if (await workerGit(cwd, ["for-each-ref", "--count=1", "refs/agentmesh/accepted"])) deny();
      execution.throwIfAborted();
      verified = true;
      return { cwd, revision, epoch: epoch + 1, headSha };
    } finally {
      if (!verified) await rm(stage, { recursive: true, force: true });
    }
  }

  replication(input: {
    identity: InstallationIdentity;
    context(worker: CheckpointInput["worker"]): Promise<Context>;
  } & (Receiver | { deliver(offer: CheckpointOffer): Promise<unknown> })) {
    const { identity, context } = input;
    const p = this.pins;
    if (identity.publicKey !== p.producer.publicKey ||
        ("receiverIdentity" in input && input.receiverIdentity.publicKey !== p.receiver.publicKey)) deny();
    return async (worker: WorkerAttempt, rpc: AnchorRpcClient) => {
      rpc.assertRoute(p.producer, p.anchor);
      if ("operator" in input) input.operator.assertRoute(p.receiver, p.anchor);
      const { task, attempt, goal, cwd } = worker;
      const m = task.latestMilestone;
      const lease = verifyLeaseToken(worker.leaseToken, { expectedAnchorPeerId: p.anchor.peerId,
        expectedAnchorPublicKey: p.anchor.publicKey, expectedWorkerPeerId: p.producer.peerId, expectedRole: "execution", now: this.now() });
      if (lease.effectClass !== "A" || lease.taskId !== p.taskId || lease.goalId !== p.goalId ||
          lease.leaseId !== attempt.leaseId || !m) deny();
      const parent = await this.votes.transact(async v => {
        if (v.decision || v.lease?.leaseId !== lease.leaseId || payloadDigest(v.lease.milestone) !== payloadDigest(m) ||
            m.seq !== (v.receipt?.seq ?? 0) + 1) fenced();
        return position(v.receipt);
      });
      const notes = await context(structuredClone({ goal, task, attempt, cwd }));
      const copy = await createPortableCheckpoint({ ...notes, worker, identity, domain: p.producer.domain, parent });
      const { goalId, taskId } = p;
      const bytes = Buffer.from(JSON.stringify(copy));
      const { digest } = await rpc.uploadBlob({ goalId, taskId, bytes });
      const offer = { digest, revision: copy.revision };
      if ("deliver" in input) await input.deliver(offer);
      else await this.receiveCheckpoint(offer, input);
      const confirmed = await this.latest();
      if (!confirmed || confirmed.revision !== copy.revision) unavailable();
    };
  }

  /** Only the receiver needs its operator credentials and signing key. The offer itself grants no trust. */
  async receiveCheckpoint({ digest, revision }: CheckpointOffer, { receiverIdentity, operator }: Receiver) {
    const { receiver, anchor, goalId, taskId } = this.pins;
    if (receiverIdentity.publicKey !== receiver.publicKey) deny();
    operator.assertRoute(receiver, anchor);
    const wire = await operator.downloadBlob({ goalId, digest });
    const live = await operator.getGoalState({ goalId });
    const current = live.tasks.find(t => t.taskId === taskId);
    const m = current?.latestMilestone;
    if (!m || current.activeAttemptId !== m.attemptId) fenced();
    return this.votes.transact(async (v, commit) => {
      if (v.decision || v.lease?.attemptId !== m.attemptId || payloadDigest(v.lease.milestone) !== payloadDigest(m) ||
          m.seq !== (v.receipt?.seq ?? 0) + 1) fenced();
      const expected = this.expected(v, revision, position(v.receipt));
      const expires = Math.min(v.lease.leaseExpiresAt, v.lease.budgetUntil);
      if (this.now() >= expires) fenced();
      const restored = await restorePortableCheckpoint({ expected, checkpoint: JSON.parse(wire.toString("utf8")),
        identity: receiverIdentity, dataDir: this.dir });
      // Only a successful exclusive restore owns the checkout. Never delete a colliding revision or file.
      const slot = dirname(restored.cwd);
      const file = join(slot, "portable.json");
      let written = false;
      let committing = false;
      try {
        if (restored.manifest.milestoneDigest !== m.bundleDigest) deny();
        const receipt = verifyCheckpointReceipt(restored.receipt, expected);
        written = await writeOwnerBytes(file, wire, true);
        if (!written) unavailable();
        if (this.now() >= expires) fenced();
        committing = true;
        try { await commit({ ...v, receipt }); }
        catch (error) {
          if (!(this.votes instanceof RaftVotes) || !staleRevision(error)) throw error;
          // Rebase once on a renewed lease. Never overwrite a new milestone, parent or decision.
          const prior = v.lease;
          await this.votes.transact(async (fresh, retry) => {
            const lease = fresh.lease;
            if (fresh.pending || fresh.closed || fresh.decision || !fresh.ledger || !lease ||
                fresh.generation <= v.generation || lease.leaseExpiresAt <= prior.leaseExpiresAt ||
                lease.graceUntil - lease.leaseExpiresAt !== prior.graceUntil - prior.leaseExpiresAt ||
                this.now() >= Math.min(lease.leaseExpiresAt, lease.budgetUntil) ||
                payloadDigest(fresh.receipt) !== payloadDigest(v.receipt) ||
                payloadDigest(lease) !== payloadDigest({ ...prior, leaseExpiresAt: lease.leaseExpiresAt,
                  graceUntil: lease.graceUntil })) fenced();
            await retry({ ...fresh, receipt });
          });
        }
        return receipt;
      } catch (error) {
        // A lost Raft reply can leave a committed receipt. Keep its verified bytes intact.
        if (committing && this.votes instanceof RaftVotes && !staleRevision(error)) throw error;
        if (written) await unlink(file);
        await rm(restored.cwd, { recursive: true, force: true });
        await rmdir(slot).catch(e => { if (e.code !== "ENOTEMPTY") throw e; });
        throw error;
      }
    });
  }
}
