import { constants } from "node:fs";
import { lstat, mkdir, open, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { checkOwnerOnly } from "../windows-acl.js";
import { anchorPeerIdSchema, canonicalJson, DEFAULT_LEASE_GRACE_MS, DEFAULT_LEASE_TTL_MS, payloadDigest, sha256Schema } from "./envelope.js";
import { ensureOwnerDirectory, readOwnerFile, writeOwnerFile } from "./storage.js";

const id = z.uuid();
const time = z.int().nonnegative();
const text = (max: number) => z.string().min(1).max(max);
const evidence = z.array(text(256)).max(64);
const effect = z.enum(["A", "B"]);
export const anchorRepoIdSchema = text(256).regex(/^[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/)
  .refine(value => !value.includes("..") && !value.endsWith(".git"));
export const commitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const guardrailsSchema = z.strictObject({
  maxAttempts: z.int().min(1).max(20).default(3),
  maxRepairRounds: z.int().min(0).max(10).default(2),
  maxWallClockMs: z.int().min(60_000).max(86_400_000).default(3_600_000),
  leaseTtlMs: z.int().min(30_000).max(300_000).default(DEFAULT_LEASE_TTL_MS),
  leaseGraceMs: z.int().min(1_000).max(60_000).default(DEFAULT_LEASE_GRACE_MS),
  allowedEffectClasses: z.array(effect).min(1).max(2).refine(items => new Set(items).size === items.length),
  allowedEgress: z.array(text(256)).max(64).default([]),
});
const checkId = z.string().regex(/^[\w-]{1,64}$/);
const checkFields = { id: checkId, label: text(160), kind: z.enum(["command", "agent_review"]) };
const independence = z.enum(["different_peer", "same_peer_fresh_worktree"]);
const evidenceRefs = z.array(sha256Schema).max(64);
export const verificationCheckSchema = z.strictObject({
  ...checkFields,
  argv: z.array(text(256).regex(/^[^\x00-\x1f\x7f]+$/)).min(1).max(32).optional(),
  criterion: text(1024).optional(),
  required: z.boolean().default(true),
  timeoutMs: z.int().min(5_000).max(600_000).default(120_000),
}).refine(check => check.kind === "command"
  ? !!check.argv && check.criterion === undefined
  : !!check.criterion && check.argv === undefined);
export const verificationPolicySchema = z.strictObject({
  mode: z.enum(["self_check_allowed", "independent_required"]).default("independent_required"),
  independence: z.enum(["prefer_different_peer", "strict_different_peer"]).default("prefer_different_peer"),
  executor: z.enum(["hybrid", "command_only", "agent_only"]).default("hybrid"),
  requireHumanResultReview: z.boolean().default(false),
  checks: z.array(verificationCheckSchema).max(32).default([]),
}).superRefine(({ checks, executor }, ctx) => {
  const ids = new Set<string>();
  checks.forEach(({ id, kind }, i) => {
    if (ids.has(id)) ctx.addIssue({ code: "custom", path: ["checks", i, "id"], message: "Duplicate check ID." });
    ids.add(id);
    if ((executor === "command_only" && kind !== "command") || (executor === "agent_only" && kind !== "agent_review")) {
      ctx.addIssue({ code: "custom", path: ["checks", i, "kind"], message: "Check incompatible with executor." });
    }
  });
});
export const verificationCheckResultSchema = z.strictObject({
  ...checkFields, status: z.enum(["passed", "failed", "error"]), exitCode: z.int().min(-1).max(255).optional(),
  summary: text(2048), evidenceRef: sha256Schema.optional(),
});
export const verificationVerdictSchema = z.strictObject({
  verdictId: id, goalId: id, taskId: id, verificationAttemptId: id, candidateAttemptId: id,
  candidateHeadSha: commitSchema, verifierPeerId: anchorPeerIdSchema, independence, epoch: z.int().positive(),
  repairRound: z.int().nonnegative(), passed: z.boolean(), checks: z.array(verificationCheckResultSchema).max(32),
  summary: text(2048), repairHint: text(2048).optional(), evidenceRefs, submittedAt: time,
});
export const verificationFailureSchema = z.strictObject({
  verdictId: id, failedHeadSha: commitSchema, repairRound: z.int().nonnegative(), summary: text(2048),
  failedCheckIds: z.array(checkId).max(32), repairHint: text(2048).optional(), evidenceRefs, recordedAt: time,
});
export type VerificationCheck = z.infer<typeof verificationCheckSchema>;
export type VerificationPolicy = z.infer<typeof verificationPolicySchema>;
export type VerificationCheckResult = z.infer<typeof verificationCheckResultSchema>;
export type VerificationVerdict = z.infer<typeof verificationVerdictSchema>;
export type VerificationFailure = z.infer<typeof verificationFailureSchema>;

const base = { goalId: id, repoId: anchorRepoIdSchema, baseCommit: commitSchema, createdAt: time, updatedAt: time };
export const goalRecordSchema = z.strictObject({
  ...base, objective: text(4096), acceptanceCriteria: z.array(text(1024)).max(64), guardrails: guardrailsSchema,
  status: z.enum(["active", "completed", "escalated", "failed", "canceled"]),
  verification: verificationPolicySchema.optional(), operatorGuidance: text(2048).optional(),
  strategyRef: z.unknown().refine(value => Buffer.byteLength(canonicalJson(value)) <= 4096).optional(),
});
const names = z.array(text(128)).max(64);
const requirements = z.strictObject({
  os: text(64).optional(), arch: text(64).optional(), providers: names.optional(), tools: names.optional(),
  labels: names.optional(), pinnedPeerId: anchorPeerIdSchema.optional(),
});
const scopePath = text(512).regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine(path => path.split("/").every(part => !part.endsWith(".") && part.toLowerCase() !== ".git"));
export const milestoneSchema = z.strictObject({
  attemptId: id, epoch: z.int().positive(), seq: z.int().positive(), headSha: commitSchema, baseSha: commitSchema,
  bundleDigest: sha256Schema, ref: text(512).regex(/^refs\/agentmesh\/(attempts|fenced)\/[\w-]+\/[\w-]+\/[\w-]+$/),
  checksSummary: text(2048).optional(), nextStep: text(2048).optional(), pushedAt: time,
});
export const taskRecordSchema = z.strictObject({
  ...base, taskId: id, dependsOn: z.array(id).max(64), writeScope: z.array(scopePath).max(256),
  effectClass: effect, requirements,
  state: z.enum(["pending", "leased", "verifying", "repairing", "escalated", "completed", "failed", "canceled"]),
  currentEpoch: z.int().positive(), activeAttemptId: id.optional(), latestMilestone: milestoneSchema.optional(),
  candidateAttemptId: id.optional(), candidateHeadSha: commitSchema.optional(), candidateBundleDigest: sha256Schema.optional(),
  candidateRef: text(512).regex(/^refs\/agentmesh\/attempts\/[\w-]+\/[\w-]+\/[\w-]+$/).optional(),
  candidateWorkerPeerId: anchorPeerIdSchema.optional(), repairRound: z.int().nonnegative().optional(),
  roundAttemptCount: z.int().nonnegative().optional(), verificationAttemptCount: z.int().nonnegative().optional(),
  latestVerdictId: id.optional(), lastVerificationFailure: verificationFailureSchema.optional(),
  operatorGuidance: text(2048).optional(),
  acceptedRef: text(512).regex(/^refs\/agentmesh\/accepted\/[\w-]+\/[\w-]+$/).optional(),
  acceptedHeadSha: commitSchema.optional(), attemptCount: z.int().nonnegative(),
});
export const attemptRecordSchema = z.strictObject({
  attemptId: id, taskId: id, goalId: id, workerPeerId: anchorPeerIdSchema, epoch: z.int().positive(),
  leaseId: id, leaseExpiresAt: time, startedAt: time, lastHeartbeatAt: time, milestoneSeq: z.int().nonnegative(),
  latestHeadSha: commitSchema.optional(), latestBundleDigest: sha256Schema.optional(),
  role: z.enum(["execution", "verification"]).optional(), independence: independence.optional(),
  status: z.enum(["running", "completed", "failed", "lease_expired", "fenced", "canceled"]),
  evidenceRefs: evidence.optional(), usage: z.record(text(64), z.number().nonnegative()).optional(),
});
export const resolutionSchema = z.strictObject({
  epoch: z.int().positive().optional(), decision: text(128), approvedHeadSha: commitSchema.optional(), actionDigest: sha256Schema.optional(), note: text(2048).optional(),
});
export const escalationRecordSchema = z.strictObject({
  escalationId: id, goalId: id, taskId: id.optional(),
  kind: z.enum(["business_ambiguity", "budget_exhausted", "policy_conflict", "class_b_approval", "result_review"]),
  summary: text(2048), evidenceRefs: evidence, status: z.enum(["open", "resolved"]), createdAt: time,
  resolvedAt: time.optional(), resolvedBy: anchorPeerIdSchema.optional(), resolution: resolutionSchema.optional(),
});
export const ledgerStateSchema = z.strictObject({
  handoffId: sha256Schema.optional(),
  version: z.literal(1), goals: z.array(goalRecordSchema).max(256), tasks: z.array(taskRecordSchema).max(1024),
  attempts: z.array(attemptRecordSchema).max(4096), escalations: z.array(escalationRecordSchema).max(1024),
  verdicts: z.array(verificationVerdictSchema).max(4096).default([]),
}).refine(state => [state.goals.map(g => g.goalId), state.tasks.map(t => t.taskId), state.attempts.map(a => a.attemptId),
  state.escalations.map(e => e.escalationId), state.verdicts.map(v => v.verdictId)].every(ids => new Set(ids).size === ids.length));
export type GoalRecord = z.infer<typeof goalRecordSchema>;
export type MilestoneRecord = z.infer<typeof milestoneSchema>;
export type TaskRecord = z.infer<typeof taskRecordSchema>;
export type AttemptRecord = z.infer<typeof attemptRecordSchema>;
export type EscalationRecord = z.infer<typeof escalationRecordSchema>;
export type LedgerState = z.infer<typeof ledgerStateSchema>;

export interface AnchorStorage {
  load(): Promise<LedgerState>;
  mutate<T>(fn: (draft: LedgerState) => T | Promise<T>): Promise<T>;
  appendAudit(event: Record<string, unknown>): Promise<void>;
  stop(): Promise<void>;
}

const maxBytes = 16 * 1024 * 1024;
const auditSchema = z.object({
  event: z.enum(["mutation", "lease_expired", "fenced", "watchdog_error"]).catch("mutation"),
  at: time, goalId: id.optional(), taskId: id.optional(), attemptId: id.optional(),
  requestId: id.optional(), epoch: z.int().positive().optional(),
});

export class FileAnchorStorage implements AnchorStorage {
  private queue = Promise.resolve();
  private stopped = false;
  private constructor(private dir: string, private state: LedgerState) {}

  static async snapshot(dir: string): Promise<LedgerState> {
    return await readOwnerFile(join(dir, "ledger.json"), ledgerStateSchema, maxBytes) ??
      { version: 1, goals: [], tasks: [], attempts: [], escalations: [], verdicts: [] };
  }

  static async open(dir: string) {
    await ensureOwnerDirectory(dir);
    const lock = join(dir, "anchor.lock");
    try { await mkdir(lock, { mode: 0o700 }); }
    catch { throw new MeshError("CONFLICT", "Anchor lock unavailable. Verify exclusive ownership.", 409); }
    try {
      const state = await this.snapshot(dir);
      // A lost or pre-management ledger must not silently bootstrap an unguarded issuer.
      const pinned = await readOwnerFile(join(dir, "managed-authority.json"), sha256Schema);
      if (pinned !== state.handoffId) throw new MeshError("UNREADY", "Managed ledger binding is missing or stale.", 503);
      return new FileAnchorStorage(dir, state);
    } catch (error) {
      await rmdir(lock);
      throw error;
    }
  }

  async load() {
    await this.queue;
    return structuredClone(this.state);
  }

  /** @internal Hold the original file lock and write queue through the reservation CAS. */
  withUnchangedBinding(id: string, digest: string, clear: () => Promise<void>) {
    return this.enqueue(async () => {
      if (this.state.handoffId !== id || payloadDigest(this.state) !== digest ||
          await readOwnerFile(join(this.dir, "managed-authority.json"), sha256Schema) !== id ||
          payloadDigest(await FileAnchorStorage.snapshot(this.dir)) !== digest) {
        throw new MeshError("UNREADY", "Cannot confirm the reserved ledger is unchanged.", 503);
      }
      await clear();
    });
  }

  private enqueue<T>(fn: () => Promise<T>) {
    if (this.stopped) return Promise.reject(new MeshError("UNREADY", "Anchor storage stopped.", 503));
    const next = this.queue.then(fn);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  mutate<T>(fn: (draft: LedgerState) => T | Promise<T>) {
    return this.enqueue(async () => {
      const draft = structuredClone(this.state);
      const result = await fn(draft);
      const next = ledgerStateSchema.parse(draft);
      if (Buffer.byteLength(JSON.stringify(next)) > maxBytes) throw new MeshError("UNREADY", "Ledger capacity exceeded.", 503);
      if (next.handoffId !== this.state.handoffId && (this.state.handoffId || !next.handoffId ||
          !await writeOwnerFile(join(this.dir, "managed-authority.json"), next.handoffId, true))) {
        throw new MeshError("CONFLICT", "Managed authority is already pinned.", 409);
      }
      await writeOwnerFile(join(this.dir, "ledger.json"), next);
      this.state = structuredClone(next);
      return result;
    });
  }

  appendAudit(event: Record<string, unknown>) {
    return this.enqueue(async () => {
      const line = JSON.stringify(auditSchema.parse({ at: Date.now(), ...event })) + "\n";
      try {
        await ensureOwnerDirectory(this.dir);
        const path = join(this.dir, "audit.jsonl");
        const before = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
        if (before && !before.isFile()) throw new Error();
        const fh = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW |
          constants.O_NONBLOCK | (before ? 0 : constants.O_EXCL), 0o600);
        try {
          const stat = await fh.stat();
          if (!stat.isFile() || stat.nlink !== 1 || (before && (stat.ino !== before.ino || stat.dev !== before.dev))) throw new Error();
          if (process.platform === "win32") await checkOwnerOnly([path], before ? "verify" : "initialize");
          else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) throw new Error();
          if ((await fh.write(line)).bytesWritten !== Buffer.byteLength(line)) throw new Error();
          await fh.sync();
        } finally { await fh.close(); }
      } catch { throw new MeshError("PERMISSIONS", "Cannot append owner-only audit record.", 403); }
    });
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    await this.queue;
    await rmdir(join(this.dir, "anchor.lock"));
  }
}
