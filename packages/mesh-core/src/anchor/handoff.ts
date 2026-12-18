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
import { HandoffVotes, fenced, unavailable, type Vote } from "./handoff-votes.js";
import { deny } from "./kernel.js";
import { taskRecordSchema, type AnchorStorage, type LedgerState } from "./ledger.js";
import { ensureOwnerDirectory, readOwnerBytes, writeOwnerBytes } from "./storage.js";
import type { WorkerAttempt } from "./worker-client.js";
import type { AnchorWorkerRegistry } from "./workers.js";

const assignment = taskRecordSchema.pick({ goalId: true, taskId: true, repoId: true, baseCommit: true, writeScope: true })
  .extend({ anchor: participant, producer: participant, receiver: participant, successor: participant,
    voters: z.array(z.strictObject({ domain: participant.shape.domain, dir: z.string().min(1) })).min(3).max(31) }).strip();
type Assignment = z.infer<typeof assignment>;
export type ClassAHandoffConfig = Assignment & {
  dataDir: string; available?: (domain: string) => boolean; now?: () => number;
};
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

/** Local crash-only experiment for one pre-authorized Class A continuation. */
export class ClassAHandoff {
  private readonly pins: Assignment;
  private readonly votes: HandoffVotes;
  private readonly dir: string;
  private readonly now: () => number;

  private constructor(config: ClassAHandoffConfig) {
    const p = this.pins = assignment.parse(config);
    const peers = [p.anchor, p.producer, p.receiver, p.successor];
    for (const field of ["publicKey", "peerId", "domain"] as const) {
      if (new Set(peers.map(peer => peer[field])).size !== peers.length) deny();
    }
    this.dir = resolve(config.dataDir);
    this.now = config.now ?? Date.now;
    if (!p.writeScope.length) deny();
    p.voters.sort((a, b) => a.domain.localeCompare(b.domain));
    for (const v of p.voters) v.dir = resolve(v.dir);
    if (new Set(p.voters.map(v => v.domain)).size !== p.voters.length ||
        new Set(p.voters.map(v => v.dir)).size !== p.voters.length) deny();
    this.votes = new HandoffVotes(payloadDigest(p), p.voters, config.available ?? (() => true));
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

  manage(anchor: { manageClassA(handoff: ClassAHandoff): Promise<void> }) {
    return anchor.manageClassA(this);
  }

  /** @internal Called under the original Anchor's serialized management queue. */
  async attach(storage: AnchorStorage, peer: string, key: string, operators: ReadonlyMap<string, string>,
    workers: AnchorWorkerRegistry, beginBinding: () => void) {
    const p = this.pins;
    if (peer !== p.anchor.peerId || key !== p.anchor.publicKey || operators.get(p.receiver.peerId) !== p.receiver.publicKey ||
        workers.requireAdmitted(p.producer.peerId).publicKey !== p.producer.publicKey ||
        workers.requireAdmitted(p.successor.peerId).publicKey !== p.successor.publicKey) deny();
    await this.votes.transact(async (v, commit) => {
      const state = await storage.load();
      if (state.handoffId) {
        if (state.handoffId !== this.votes.id || v.ledger !== payloadDigest(state)) unavailable();
        return;
      }
      const tasks = state.tasks.filter(t => t.goalId === p.goalId);
      const task = tasks[0];
      const goal = state.goals.find(g => g.goalId === p.goalId);
      if (v.ledger || !goal || goal.status !== "active" || goal.guardrails.allowedEffectClasses.join() !== "A" ||
          goal.guardrails.allowedEgress.length || tasks.length !== 1 || !task || task.taskId !== p.taskId ||
          task.effectClass !== "A" || task.state !== "pending" || task.currentEpoch !== 1 || task.attemptCount ||
          task.dependsOn.length || Object.keys(task.requirements).length || task.repoId !== p.repoId ||
          task.baseCommit !== p.baseCommit || payloadDigest(task.writeScope) !== payloadDigest(p.writeScope) ||
          state.tasks.some(t => t !== task && !["completed", "failed", "canceled"].includes(t.state)) ||
          state.attempts.some(a => a.status === "running") || state.escalations.some(e => e.status === "open")) deny();
      // From the first local write onward the issuer must never fall back to unmanaged operation.
      beginBinding();
      await storage.mutate(draft => { draft.handoffId = this.votes.id; });
      const bound = await storage.load();
      if (bound.handoffId !== this.votes.id) unavailable();
      await commit({ ...v, ledger: payloadDigest(bound) });
    });
  }

  private lease(state: LedgerState): Vote["lease"] {
    const task = state.tasks.find(t => t.taskId === this.pins.taskId)!;
    const goal = state.goals.find(g => g.goalId === task.goalId)!;
    const attempt = state.attempts.find(a => a.attemptId === task.activeAttemptId);
    if (!attempt || attempt.status !== "running" || goal.status !== "active" || task.state !== "leased") return null;
    if (attempt.epoch !== 1 || attempt.workerPeerId !== this.pins.producer.peerId) fenced();
    return { attemptId: attempt.attemptId, epoch: 1, leaseId: attempt.leaseId, leaseExpiresAt: attempt.leaseExpiresAt,
      graceUntil: attempt.leaseExpiresAt + goal.guardrails.leaseGraceMs,
      budgetUntil: goal.createdAt + goal.guardrails.maxWallClockMs, milestone: task.latestMilestone ?? null };
  }

  /** @internal Reserve the exact ledger generation before any managed mutation, including replay-cache hits. */
  guard<T extends AnchorReply | void>(storage: AnchorStorage, operation: string, peer: string, at: number,
    fn: (reserve?: () => Promise<void>) => Promise<T>) {
    return this.votes.transact(async (v, commit) => {
      if (v.decision) fenced();
      const state = await storage.load();
      if (v.ledger !== payloadDigest(state) || state.handoffId !== this.votes.id) unavailable();
      if (operation === "anchor_claim_work" && (peer !== this.pins.producer.peerId ||
          state.tasks.find(t => t.taskId === this.pins.taskId)?.currentEpoch !== 1)) fenced();
      if (["anchor_get_goal_state", "anchor_list_workers", "anchor_list_goals", "anchor_get_artifact_chunk",
          "anchor_put_artifact_chunk", "anchor_verify_epoch"].includes(operation)) return fn();
      if (!["anchor_claim_work", "anchor_worker_heartbeat", "anchor_push_milestone", "anchor_cancel_goal",
          "watchdog"].includes(operation)) deny();
      // Hold the majority locks while checking dedup. Only reserve once a mutation is about to start.
      let reserved = false;
      const result = await fn(async () => {
        await commit({ ...v, pending: true });
        reserved = true;
      });
      let lease = v.lease;
      if (reserved) {
        const next = await storage.load();
        lease = this.lease(next);
        await commit({ ...v, ledger: payloadDigest(next), lease });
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
    });
  }

  private expected(v: Vote, revision: string, parent: CheckpointPins["parent"]): CheckpointPins {
    const m = v.lease?.milestone;
    if (!m || m.attemptId !== v.lease?.attemptId || m.epoch !== 1) unavailable();
    const { producer, receiver, anchor, goalId, taskId, repoId, baseCommit, writeScope } = this.pins;
    return { producer, receiver, anchorDomain: anchor.domain, goalId, taskId, repoId, baseCommit, writeScope,
      attemptId: m.attemptId, epoch: m.epoch, seq: m.seq, headSha: m.headSha, revision, parent };
  }

  private confirmed(v: Vote) {
    if (!v.receipt || v.lease?.milestone?.seq !== v.receipt.seq) return null;
    return verifyCheckpointReceipt(v.receipt, this.expected(v, v.receipt.revision, v.receipt.parent));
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

  /** Execute one private continuation. A consumed decision cannot be replayed, even after a host crash. */
  async continueOnce({ revision, epoch, identity, workDir, ready, run }: {
    revision: string; epoch: number; identity: InstallationIdentity; workDir: string;
    ready(): Promise<{ network: boolean; eligible: boolean; pendingEffects: boolean }>;
    run(input: { cwd: string; manifest: PortableCheckpoint["manifest"]; epoch: number }): Promise<void>;
  }) {
    const successor = this.pins.successor;
    if (identity.publicKey !== successor.publicKey) deny();
    const current = await this.votes.transact(async v => {
      if (v.decision || epoch !== 1) fenced();
      const receipt = this.confirmed(v);
      if (!receipt || receipt.revision !== revision || !v.lease || this.now() < v.lease.graceUntil) unavailable();
      return { prior: payloadDigest(v), expected: this.expected(v, revision, receipt.parent), lease: v.lease };
    });

    // Re-import the stored wire bytes in an empty repository. Never execute in the replica or trust a cached checkout.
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
      const evidence = z.strictObject({ network: z.literal(true), eligible: z.literal(true),
        pendingEffects: z.literal(false) }).safeParse(await ready());
      if (!evidence.success) deny();
      await this.votes.transact(async (v, commit) => {
        if (v.decision || payloadDigest(v) !== current.prior) fenced();
        const at = z.int().nonnegative().parse(this.now());
        if (at < lease.graceUntil || at >= lease.budgetUntil || await cleanHead(cwd) !== manifest.headSha) unavailable();
        const request = { policy: this.votes.id, previous: current.prior, successor, epoch: epoch + 1,
          revision, at, challenge: randomUUID(), ...evidence.data };
        const tag = "am.local.class-a.continuation.v1";
        const proof = signPayload(identity, tag, request);
        if (!verifySignedPayload(successor.publicKey, tag, request, proof)) deny();
        await commit({ ...v, decision: payloadDigest({ request, proof }) });
      });
      await run({ cwd, manifest: structuredClone(manifest), epoch: epoch + 1 });
      const headSha = await cleanHead(cwd);
      if (!headSha || headSha === manifest.headSha || this.now() >= lease.budgetUntil) deny();
      await workerGit(cwd, ["merge-base", "--is-ancestor", manifest.headSha, headSha]);
      await checkWriteScope(cwd, manifest.baseCommit, manifest.writeScope);
      await checkMilestoneContent(cwd, manifest.baseCommit, headSha, manifest.writeScope, true);
      if (await workerGit(cwd, ["for-each-ref", "--count=1", "refs/agentmesh/accepted"])) deny();
      verified = true;
      return { cwd, revision, epoch: epoch + 1, headSha };
    } finally {
      if (!verified) await rm(stage, { recursive: true, force: true });
    }
  }

  replication({ identity, receiverIdentity, operator, context }: {
    identity: InstallationIdentity; receiverIdentity: InstallationIdentity; operator: AnchorRpcClient;
    context(worker: CheckpointInput["worker"]): Promise<Context>;
  }) {
    const p = this.pins;
    if (identity.publicKey !== p.producer.publicKey || receiverIdentity.publicKey !== p.receiver.publicKey) deny();
    return async (worker: WorkerAttempt, rpc: AnchorRpcClient) => {
      rpc.assertRoute(p.producer, p.anchor);
      operator.assertRoute(p.receiver, p.anchor);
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
      const wire = await operator.downloadBlob({ goalId, digest });
      const live = await operator.getGoalState({ goalId });
      const current = live.tasks.find(t => t.taskId === taskId);
      if (!current?.latestMilestone || current.activeAttemptId !== attempt.attemptId ||
          payloadDigest(current.latestMilestone) !== payloadDigest(m)) fenced();
      await this.votes.transact(async (v, commit) => {
        if (v.decision || v.lease?.leaseId !== lease.leaseId || payloadDigest(v.lease.milestone) !== payloadDigest(m) ||
            payloadDigest(position(v.receipt)) !== payloadDigest(parent)) fenced();
        const expected = this.expected(v, copy.revision, parent);
        const expires = Math.min(lease.expiresAt, v.lease.leaseExpiresAt, v.lease.budgetUntil);
        if (this.now() >= expires) fenced();
        const restored = await restorePortableCheckpoint({ expected, checkpoint: JSON.parse(wire.toString("utf8")),
          identity: receiverIdentity, dataDir: this.dir });
        // Only a successful exclusive restore owns the checkout. Never delete a colliding revision or file.
        const slot = dirname(restored.cwd);
        const file = join(slot, "portable.json");
        let written = false;
        try {
          const receipt = verifyCheckpointReceipt(restored.receipt, expected);
          written = await writeOwnerBytes(file, wire, true);
          if (!written) unavailable();
          if (this.now() >= expires) fenced();
          await commit({ ...v, receipt });
        } catch (error) {
          if (written) await unlink(file);
          await rm(restored.cwd, { recursive: true, force: true });
          await rmdir(slot).catch(e => { if (e.code !== "ENOTEMPTY") throw e; });
          throw error;
        }
      });
    };
  }
}
