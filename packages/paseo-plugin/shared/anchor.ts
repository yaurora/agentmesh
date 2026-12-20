import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const uuid = z.uuid();
const timestamp = z.int().nonnegative();
const count = z.int().nonnegative();
const text = (max: number) => z.string().min(1).max(max);
const evidence = z.array(text(256)).max(64);
const effect = z.enum(["A", "B"]);
const anchorPeerId = z.string().regex(/^[\w-]{1,128}$/);
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{59}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const anchorRepoId = text(256)
  .regex(/^[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/)
  .refine(value => !value.includes("..") && !value.endsWith(".git"));
const scopePath = text(512)
  .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine(path => path.split("/").every(part => !part.endsWith(".") && part.toLowerCase() !== ".git"));

export const anchorRoleSchema = z.enum(["cockpit", "worker"]);
export const anchorStatusSchema = z.enum(["disabled", "unconfigured", "ready", "unreachable"]);

export const anchorGuardrailsSchema = z.strictObject({
  maxAttempts: z.int().min(1).max(20).default(3),
  maxRepairRounds: z.int().min(0).max(10).default(2),
  maxWallClockMs: z.int().min(60_000).max(86_400_000).default(3_600_000),
  leaseTtlMs: z.int().min(30_000).max(300_000).default(120_000),
  leaseGraceMs: z.int().min(1_000).max(60_000).default(15_000),
  allowedEffectClasses: z.array(effect).min(1).max(2)
    .refine(items => new Set(items).size === items.length)
    .default(["A"]),
  allowedEgress: z.array(text(256)).max(64).default([]),
});

const checkId = z.string().regex(/^[\w-]{1,64}$/);
const checkFields = { id: checkId, label: text(160), kind: z.enum(["command", "agent_review"]) };
const independence = z.enum(["different_peer", "same_peer_fresh_worktree"]);
const verificationEvidenceRefs = z.array(sha256).max(64);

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
  ...checkFields,
  status: z.enum(["passed", "failed", "error"]),
  exitCode: z.int().min(-1).max(255).optional(),
  summary: text(2048),
  evidenceRef: sha256.optional(),
});

export const verificationVerdictSchema = z.strictObject({
  verdictId: uuid,
  goalId: uuid,
  taskId: uuid,
  verificationAttemptId: uuid,
  candidateAttemptId: uuid,
  candidateHeadSha: commit,
  verifierPeerId: anchorPeerId,
  independence,
  epoch: z.int().positive(),
  repairRound: z.int().nonnegative(),
  passed: z.boolean(),
  checks: z.array(verificationCheckResultSchema).max(32),
  summary: text(2048),
  repairHint: text(2048).optional(),
  evidenceRefs: verificationEvidenceRefs,
  submittedAt: timestamp,
});

export const verificationFailureSchema = z.strictObject({
  verdictId: uuid,
  failedHeadSha: commit,
  repairRound: z.int().nonnegative(),
  summary: text(2048),
  failedCheckIds: z.array(checkId).max(32),
  repairHint: text(2048).optional(),
  evidenceRefs: verificationEvidenceRefs,
  recordedAt: timestamp,
});

export const anchorGoalRecordSchema = z.strictObject({
  goalId: uuid,
  repoId: anchorRepoId,
  baseCommit: commit,
  createdAt: timestamp,
  updatedAt: timestamp,
  objective: text(4096),
  acceptanceCriteria: z.array(text(1024)).max(64),
  guardrails: anchorGuardrailsSchema,
  status: z.enum(["active", "completed", "escalated", "failed", "canceled"]),
  verification: verificationPolicySchema.optional(),
  operatorGuidance: text(2048).optional(),
  strategyRef: z.unknown().optional(),
});

const names = z.array(text(128)).max(64);
export const anchorRequirementsSchema = z.strictObject({
  os: text(64).optional(),
  arch: text(64).optional(),
  providers: names.optional(),
  tools: names.optional(),
  labels: names.optional(),
  pinnedPeerId: anchorPeerId.optional(),
});

export const anchorMilestoneSchema = z.strictObject({
  attemptId: uuid,
  epoch: z.int().positive(),
  seq: z.int().positive(),
  headSha: commit,
  baseSha: commit,
  bundleDigest: sha256,
  ref: text(512).regex(/^refs\/agentmesh\/(attempts|fenced)\/[\w-]+\/[\w-]+\/[\w-]+$/),
  checksSummary: text(2048).optional(),
  nextStep: text(2048).optional(),
  pushedAt: timestamp,
});

export const anchorTaskRecordSchema = z.strictObject({
  goalId: uuid,
  repoId: anchorRepoId,
  baseCommit: commit,
  createdAt: timestamp,
  updatedAt: timestamp,
  taskId: uuid,
  dependsOn: z.array(uuid).max(64),
  writeScope: z.array(scopePath).max(256),
  effectClass: effect,
  requirements: anchorRequirementsSchema,
  state: z.enum(["pending", "leased", "verifying", "repairing", "escalated", "completed", "failed", "canceled"]),
  currentEpoch: z.int().positive(),
  activeAttemptId: uuid.optional(),
  latestMilestone: anchorMilestoneSchema.optional(),
  candidateAttemptId: uuid.optional(),
  candidateHeadSha: commit.optional(),
  candidateBundleDigest: sha256.optional(),
  candidateRef: text(512).regex(/^refs\/agentmesh\/attempts\/[\w-]+\/[\w-]+\/[\w-]+$/).optional(),
  candidateWorkerPeerId: anchorPeerId.optional(),
  repairRound: z.int().nonnegative().optional(),
  roundAttemptCount: z.int().nonnegative().optional(),
  verificationAttemptCount: z.int().nonnegative().optional(),
  latestVerdictId: uuid.optional(),
  lastVerificationFailure: verificationFailureSchema.optional(),
  operatorGuidance: text(2048).optional(),
  acceptedRef: text(512).regex(/^refs\/agentmesh\/accepted\/[\w-]+\/[\w-]+$/).optional(),
  acceptedHeadSha: commit.optional(),
  attemptCount: z.int().nonnegative(),
});

export const anchorAttemptRecordSchema = z.strictObject({
  attemptId: uuid,
  taskId: uuid,
  goalId: uuid,
  workerPeerId: anchorPeerId,
  epoch: z.int().positive(),
  leaseId: uuid,
  leaseExpiresAt: timestamp,
  startedAt: timestamp,
  lastHeartbeatAt: timestamp,
  milestoneSeq: z.int().nonnegative(),
  latestHeadSha: commit.optional(),
  latestBundleDigest: sha256.optional(),
  role: z.enum(["execution", "verification"]).optional(),
  independence: independence.optional(),
  status: z.enum(["running", "completed", "failed", "lease_expired", "fenced", "canceled"]),
  evidenceRefs: evidence.optional(),
  usage: z.record(text(64), z.number().nonnegative()).optional(),
});

export const anchorResolutionSchema = z.strictObject({
  epoch: z.int().positive().optional(),
  decision: text(128),
  approvedHeadSha: commit.optional(),
  actionDigest: sha256.optional(),
  note: text(2048).optional(),
});

export const anchorEscalationRecordSchema = z.strictObject({
  escalationId: uuid,
  goalId: uuid,
  taskId: uuid.optional(),
  kind: z.enum(["business_ambiguity", "budget_exhausted", "policy_conflict", "class_b_approval", "result_review"]),
  summary: text(2048),
  evidenceRefs: evidence,
  status: z.enum(["open", "resolved"]),
  createdAt: timestamp,
  resolvedAt: timestamp.optional(),
  resolvedBy: anchorPeerId.optional(),
  resolution: anchorResolutionSchema.optional(),
});

const repositoryIdSchema = z.string().min(3).max(256).refine(
  v => /^[a-z0-9.-]+\/[a-z0-9._/-]+$/.test(v) && !v.startsWith("/") && !v.includes("..") && !v.includes("@"),
  "Use a normalized repository ID (host/owner/repo) without local paths or credentials.",
);

const providerCapabilitySchema = z.strictObject({
  id: z.string().regex(/^[\w.-]{1,64}$/),
  ready: z.boolean(),
  models: z.array(z.string().regex(/^[\w.:/-]{1,128}$/)).max(128),
  modes: z.array(z.string().regex(/^[\w.-]{1,64}$/)).max(32),
  defaultModel: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
});

export const anchorWorkerManifestSchema = z.strictObject({
  peerId: anchorPeerId,
  os: z.string().regex(/^[\w.-]{1,64}$/),
  arch: z.string().regex(/^[\w.-]{1,64}$/),
  hardware: z.array(z.string().min(1).max(64)).max(32).default([]),
  providers: z.array(providerCapabilitySchema).max(32),
  tools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(128).default([]),
  skills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(128).default([]),
  repositories: z.array(repositoryIdSchema).max(256).default([]),
  load: z.strictObject({
    active: z.int().min(0).max(1024),
    max: z.int().min(1).max(1024),
  }),
  allowClone: z.boolean().default(false),
  updatedAt: timestamp,
  labels: z.array(text(128)).max(64).optional(),
});

export const anchorGoalSummarySchema = anchorGoalRecordSchema.pick({
  goalId: true,
  repoId: true,
  baseCommit: true,
  status: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  objectivePreview: z.string().max(240),
  openEscalationCount: count,
  taskCounts: z.strictObject({
    pending: count,
    leased: count,
    verifying: count,
    repairing: count,
    completed: count,
    escalated: count,
    failed: count,
    canceled: count,
  }),
});

export const anchorActiveWorkerAttemptSchema = z.strictObject({
  agentId: text(256),
  attemptId: uuid,
  taskId: uuid,
  goalId: uuid,
  epoch: z.int().positive(),
  leaseExpiresAt: timestamp,
  lastPushedHeadSha: commit,
});

export const anchorActiveVerificationSchema = z.strictObject({
  attemptId: uuid,
  taskId: uuid,
  goalId: uuid,
  epoch: z.int().positive(),
  leaseExpiresAt: timestamp,
  candidateHeadSha: commit,
  independence,
});

export const anchorRecentFailoverSchema = anchorAttemptRecordSchema.pick({
  attemptId: true,
  goalId: true,
  taskId: true,
  workerPeerId: true,
  epoch: true,
  lastHeartbeatAt: true,
}).extend({
  status: z.enum(["lease_expired", "fenced"]),
});

export const anchorNodeNetworkSchema = z.strictObject({
  status: z.enum(["healthy", "degraded", "detached", "unsupported"]),
  staleAnnouncedCount: count,
  staleDirectoryCount: count,
  concreteListenCount: count,
  attachedRouterCount: count,
  hasRelayCircuit: z.boolean(),
  summary: text(240),
});

export const anchorEventSchema = z.strictObject({
  streamId: uuid,
  revision: count,
  anchorStatus: anchorStatusSchema,
  role: anchorRoleSchema,
  goals: z.array(anchorGoalSummarySchema).max(100),
  openEscalations: z.array(anchorEscalationRecordSchema).max(100),
  activeWorkerAttempts: z.array(anchorActiveWorkerAttemptSchema).max(64),
  activeVerifications: z.array(anchorActiveVerificationSchema).max(64),
  recentFailovers: z.array(anchorRecentFailoverSchema).max(50),
  nodeNetwork: anchorNodeNetworkSchema.optional(),
});

export const anchorWorkerRecordSchema = z.strictObject({
  peerId: anchorPeerId,
  publicKey,
  manifest: anchorWorkerManifestSchema,
  registeredAt: timestamp,
  readmittedAt: timestamp.optional(),
  lastHeartbeatAt: timestamp,
  fresh: z.boolean(),
});

export const anchorWorkerRemovalSchema = z.strictObject({
  peerId: anchorPeerId,
  by: anchorPeerId,
  removedAt: timestamp,
});

const plannedTaskInputSchema = z.strictObject({
  taskId: uuid,
  dependsOn: z.array(uuid).max(64).default([]),
  writeScope: z.array(scopePath).max(256),
  effectClass: effect,
  requirements: anchorRequirementsSchema.default({}),
});

export const anchorIdentityRpc = defineRpc({
  name: "mesh.anchor.identity",
  input: z.strictObject({}),
  output: z.strictObject({
    peerId: z.string().nullable(),
    publicKey: z.string(),
    role: anchorRoleSchema,
    anchorConfigured: z.boolean(),
    anchorPeerId: z.string().nullable(),
  }),
});

export const anchorSubmitGoalRpc = defineRpc({
  name: "mesh.anchor.submit-goal",
  input: z.strictObject({
    goalId: uuid.optional(),
    repoId: anchorRepoId,
    baseCommit: commit,
    objective: text(4096),
    acceptanceCriteria: z.array(text(1024)).max(64),
    guardrails: anchorGuardrailsSchema.optional(),
    verification: verificationPolicySchema.optional(),
    tasks: z.array(plannedTaskInputSchema).max(1024).optional(),
  }),
  output: z.strictObject({
    goalId: uuid,
    status: anchorGoalRecordSchema.shape.status,
    taskIds: z.array(uuid).max(1024),
  }),
});

export const anchorGoalRecoverySchema = z.strictObject({
  taskId: uuid,
  authority: z.literal("raft-2-of-3"),
  checkpoint: z.enum(["recoverable", "unconfirmed"]),
});

export const anchorGoalStateRpc = defineRpc({
  name: "mesh.anchor.goal-state",
  input: z.strictObject({ goalId: uuid }),
  output: z.strictObject({
    goal: anchorGoalRecordSchema,
    tasks: z.array(anchorTaskRecordSchema).max(1024),
    attempts: z.array(anchorAttemptRecordSchema).max(4096),
    escalations: z.array(anchorEscalationRecordSchema).max(1024),
    verdicts: z.array(verificationVerdictSchema).max(4096),
    recovery: anchorGoalRecoverySchema.optional(),
  }).refine(
    ({ goal, tasks, recovery }) => !recovery || tasks.some(
      task => task.taskId === recovery.taskId && task.goalId === goal.goalId && task.effectClass === "A",
    ),
    "Recovery status must match a Class A task in this goal.",
  ),
});

export const anchorResolveEscalationRpc = defineRpc({
  name: "mesh.anchor.resolve-escalation",
  input: z.strictObject({
    escalationId: uuid,
    resolution: anchorResolutionSchema.omit({ epoch: true }),
    maxAttempts: z.int().min(1).max(20).optional(),
    maxRepairRounds: z.int().min(0).max(10).optional(),
  }),
  output: anchorEscalationRecordSchema,
});

export const anchorCancelGoalRpc = defineRpc({
  name: "mesh.anchor.cancel-goal",
  input: z.strictObject({ goalId: uuid }),
  output: z.strictObject({
    goalId: uuid,
    status: z.literal("canceled"),
  }),
});

export const anchorRegisterWorkerRpc = defineRpc({
  name: "mesh.anchor.register-worker",
  input: z.strictObject({
    peerId: anchorPeerId,
    publicKey,
    manifest: anchorWorkerManifestSchema,
  }),
  output: z.strictObject({
    peerId: anchorPeerId,
    registeredAt: timestamp,
  }),
});

export const anchorRemoveWorkerRpc = defineRpc({
  name: "mesh.anchor.remove-worker",
  input: z.strictObject({ peerId: anchorPeerId }),
  output: z.strictObject({
    peerId: anchorPeerId,
    by: anchorPeerId,
    removedAt: timestamp,
  }),
});

export const anchorReadmitWorkerRpc = defineRpc({
  name: "mesh.anchor.readmit-worker",
  input: z.strictObject({
    peerId: anchorPeerId,
    publicKey,
    manifest: anchorWorkerManifestSchema,
  }),
  output: z.strictObject({
    peerId: anchorPeerId,
    readmittedAt: timestamp,
  }),
});

export const anchorListWorkersRpc = defineRpc({
  name: "mesh.anchor.list-workers",
  input: z.strictObject({}),
  output: z.strictObject({
    workers: z.array(anchorWorkerRecordSchema).max(256),
    removals: z.array(anchorWorkerRemovalSchema).max(512),
  }),
});

export const anchorGoalEvidenceRpc = defineRpc({
  name: "mesh.anchor.goal-evidence",
  input: z.strictObject({
    goalId: uuid,
    digest: sha256,
  }),
  output: z.strictObject({
    goalId: uuid,
    digest: sha256,
    text: z.string().max(65_536),
    bytes: count,
    truncated: z.boolean(),
    redacted: z.boolean(),
  }),
});

export const anchorEvents = defineSubscription({
  name: "mesh.anchor.events",
  input: z.strictObject({ generation: z.int().nonnegative().optional() }),
  event: anchorEventSchema,
});

export type VerificationCheck = z.output<typeof verificationCheckSchema>;
export type VerificationPolicy = z.output<typeof verificationPolicySchema>;
export type VerificationCheckResult = z.output<typeof verificationCheckResultSchema>;
export type VerificationVerdict = z.output<typeof verificationVerdictSchema>;
export type VerificationFailure = z.output<typeof verificationFailureSchema>;
export type AnchorRole = z.output<typeof anchorRoleSchema>;
export type AnchorStatus = z.output<typeof anchorStatusSchema>;
export type AnchorGoalRecord = z.output<typeof anchorGoalRecordSchema>;
export type AnchorGoalRecovery = z.output<typeof anchorGoalRecoverySchema>;
export type AnchorTaskRecord = z.output<typeof anchorTaskRecordSchema>;
export type AnchorAttemptRecord = z.output<typeof anchorAttemptRecordSchema>;
export type AnchorEscalationRecord = z.output<typeof anchorEscalationRecordSchema>;
export type AnchorGoalSummary = z.output<typeof anchorGoalSummarySchema>;
export type AnchorActiveWorkerAttempt = z.output<typeof anchorActiveWorkerAttemptSchema>;
export type AnchorActiveVerification = z.output<typeof anchorActiveVerificationSchema>;
export type AnchorWorkerRecord = z.output<typeof anchorWorkerRecordSchema>;
export type AnchorWorkerRemoval = z.output<typeof anchorWorkerRemovalSchema>;
export type AnchorRecentFailover = z.output<typeof anchorRecentFailoverSchema>;
export type AnchorNodeNetwork = z.output<typeof anchorNodeNetworkSchema>;
export type AnchorEvent = z.output<typeof anchorEventSchema>;
