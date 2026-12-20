import { recoverySchema } from "./handoff.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import type { CredentialMode } from "../client/credentials.js";
import { MeshError } from "../client/errors.js";
import {
  anchorPeerIdSchema, DEFAULT_ANCHOR_CHUNK_BYTES, type InstallationIdentity, leaseTokenSchema,
  MAX_ANCHOR_CHUNK_BYTES, publicKeySchema, sha256Schema, signAnchorEnvelope, verifyAnchorReply,
} from "./envelope.js";
import { DEFAULT_MAX_ANCHOR_TRANSFER_BYTES, getChunkSchema, putChunkSchema } from "./git-mirror.js";
import type { completion, goalKey, heartbeat, plan, push, resolveInput, submit, verdictInput, verifyEpoch } from "./kernel.js";
import { attemptRecordSchema, escalationRecordSchema, goalRecordSchema, milestoneSchema, taskRecordSchema, verificationVerdictSchema } from "./ledger.js";
import { workerListSchema } from "./workers.js";
import type { listInput, register, remove } from "./service.js";

export interface AnchorRpcOptions {
  client: AgentMeshClient;
  identity: InstallationIdentity;
  anchorPeerId: string;
  anchorPublicKey: string;
  serviceName?: string;
  credentialMode?: CredentialMode;
  now?: () => number;
}

const count = z.int().nonnegative();
const listReply = z.strictObject({
  goals: z.array(goalRecordSchema.pick({ goalId: true, repoId: true, baseCommit: true, status: true,
    createdAt: true, updatedAt: true }).extend({
    objectivePreview: z.string().max(240), openEscalationCount: count,
    taskCounts: z.strictObject({ pending: count, leased: count, verifying: count, repairing: count,
      completed: count, escalated: count, failed: count, canceled: count }),
  })).max(100),
  openEscalations: z.array(escalationRecordSchema).max(100),
  recentFailovers: z.array(attemptRecordSchema.pick({ attemptId: true, goalId: true, taskId: true, workerPeerId: true,
    epoch: true, lastHeartbeatAt: true }).extend({ status: z.enum(["lease_expired", "fenced"]) })).max(50),
});
const assignment = z.strictObject({
  task: taskRecordSchema, attempt: attemptRecordSchema, leaseToken: leaseTokenSchema,
});
const noWork = z.strictObject({ task: z.null() });
const verificationReply = z.union([noWork, assignment]);
const claimReply = z.union([noWork, assignment.extend({
  latestMilestone: milestoneSchema.nullable(), anchorHasBaseCommit: z.boolean(),
})]);
const errorReply = z.strictObject({
  code: z.enum(["CONFLICT", "KEY_MISMATCH", "EPOCH_FENCED", "INCOMPATIBLE_VERSION", "IDENTITY_MISMATCH",
    "PERMISSIONS", "INVALID_TOKEN", "UNREACHABLE", "UNREADY", "UNAUTHORIZED", "FORBIDDEN", "HTTP_ERROR",
    "INVALID_RESPONSE", "TLS_ERROR", "WORK_CONFLICT", "SPAWN_REJECTED", "DECLINED"]),
  status: z.int().min(400).max(599), message: z.string().min(1).max(512).optional(),
});
const maxChunk = z.int().min(1).max(MAX_ANCHOR_CHUNK_BYTES);
const maxTransfer = z.int().min(1).max(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES);
const digestOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function invalid(): never { throw new MeshError("INVALID_RESPONSE", "Invalid anchor reply or transfer bounds.", 400); }

export type AnchorGoalList = z.infer<typeof listReply>;
export type AnchorClaim = z.infer<typeof claimReply>;
export type AnchorVerificationClaim = z.infer<typeof verificationReply>;
export type AnchorWorkerList = z.infer<typeof workerListSchema>;

export class AnchorRpcClient {
  private readonly client: AgentMeshClient;
  private readonly identity: InstallationIdentity;
  private readonly anchorPeerId: string;
  private readonly anchorPublicKey: string;
  private readonly serviceName: string;
  private readonly credentialMode: CredentialMode;
  private readonly now: () => number;

  constructor(options: AnchorRpcOptions) {
    this.client = options.client;
    this.identity = options.identity;
    this.anchorPeerId = anchorPeerIdSchema.parse(options.anchorPeerId);
    this.anchorPublicKey = publicKeySchema.parse(options.anchorPublicKey);
    this.serviceName = z.string().regex(/^[\w-][\w.-]{0,127}$/).refine(s => !s.includes("..")).default("anchor").parse(options.serviceName);
    this.credentialMode = z.enum(["stock-v04", "peer-bound-tar"]).default("stock-v04").parse(options.credentialMode);
    this.now = options.now ?? Date.now;
  }

  /** @internal Bind both endpoints before using this connection for an independent replica. */
  assertRoute(local: { peerId: string; publicKey: string }, anchor: { peerId: string; publicKey: string }) {
    const status = this.client.status();
    if (!status.ready) throw new MeshError("UNREADY", "Wait for mesh discovery.", 503);
    if (this.identity.publicKey !== local.publicKey || status.localPeerId !== local.peerId ||
        this.anchorPeerId !== anchor.peerId || this.anchorPublicKey !== anchor.publicKey) {
      throw new MeshError("FORBIDDEN", "Unexpected checkpoint route.", 403);
    }
  }

  private async call<T>(operation: string, payload: unknown, schema: z.ZodType<T>, requestId?: string,
    lease?: { epoch: number; leaseId: string }): Promise<T> {
    const status = this.client.status();
    if (!status.ready) throw new MeshError("UNREADY", "Wait for mesh discovery.", 503);
    const envelope = signAnchorEnvelope(this.identity, {
      senderPeerId: status.localPeerId, targetPeerId: this.anchorPeerId, anchorPeerId: this.anchorPeerId,
      operation, payload, now: this.now(), ...(requestId !== undefined ? { requestId } : {}),
      ...(lease ? { epoch: lease.epoch, leaseId: lease.leaseId } : {}),
    });
    const raw = await this.client.callMcp(this.anchorPeerId, this.serviceName, operation, envelope, undefined, this.credentialMode);
    const reply = verifyAnchorReply(raw, {
      expectedSenderPeerId: this.anchorPeerId, expectedSenderPublicKey: this.anchorPublicKey,
      expectedTargetPeerId: status.localPeerId, expectedRequestId: envelope.requestId, now: this.now(),
    });
    if (!reply.ok) {
      const error = errorReply.safeParse(reply.payload);
      if (!error.success) invalid();
      const { code, message, status } = error.data;
      throw new MeshError(code, message ?? "Anchor rejected " + operation + " (" + code + ").", status);
    }
    const parsed = schema.safeParse(reply.payload);
    if (!parsed.success) invalid();
    return parsed.data;
  }

  registerWorker(input: z.input<typeof register>, requestId?: string) {
    return this.call("anchor_register_worker", input, z.strictObject({ peerId: anchorPeerIdSchema, registeredAt: count }), requestId);
  }
  readmitWorker(input: z.input<typeof register>, requestId?: string) {
    return this.call("anchor_readmit_worker", input, z.strictObject({ peerId: anchorPeerIdSchema, readmittedAt: count }), requestId);
  }
  removeWorker(input: z.input<typeof remove>, requestId?: string) {
    return this.call("anchor_remove_worker", input, z.strictObject({ peerId: anchorPeerIdSchema, by: anchorPeerIdSchema, removedAt: count }), requestId);
  }
  submitGoal(input: z.input<typeof submit>, requestId?: string) {
    return this.call("anchor_submit_goal", input, goalRecordSchema, requestId);
  }
  planTasks(input: z.input<typeof plan>, requestId?: string) {
    return this.call("anchor_plan_tasks", input, z.strictObject({ goalId: z.uuid(), taskIds: z.array(z.uuid()).max(1024) }), requestId);
  }
  resolveEscalation(input: z.input<typeof resolveInput>, requestId?: string) {
    return this.call("anchor_resolve_escalation", input, escalationRecordSchema, requestId);
  }
  cancelGoal(input: z.input<typeof goalKey>, requestId?: string) {
    return this.call("anchor_cancel_goal", input, z.strictObject({ goalId: z.uuid(), status: z.literal("canceled") }), requestId);
  }
  listGoals(input: z.input<typeof listInput> = {}) {
    return this.call("anchor_list_goals", input, listReply);
  }
  listWorkers() {
    return this.call("anchor_list_workers", {}, workerListSchema);
  }
  workerHeartbeat(input: z.input<typeof heartbeat>, requestId?: string) {
    return this.call("anchor_worker_heartbeat", input, z.strictObject({
      lastHeartbeatAt: count, leaseTokens: z.array(leaseTokenSchema).max(64),
    }), requestId);
  }
  claimWork(requestId?: string) {
    return this.call("anchor_claim_work", {}, claimReply, requestId);
  }
  claimVerification(requestId?: string) {
    return this.call("anchor_claim_verification", {}, verificationReply, requestId);
  }
  submitVerdict(input: z.input<typeof verdictInput>, requestId?: string) {
    return this.call("anchor_submit_verdict", input, z.strictObject({
      verdictId: z.uuid(), task: taskRecordSchema, goalStatus: goalRecordSchema.shape.status,
    }), requestId, input);
  }
  pushMilestone(input: z.input<typeof push>, requestId?: string) {
    return this.call("anchor_push_milestone", input, z.strictObject({
      latestMilestone: milestoneSchema, leaseToken: leaseTokenSchema,
    }), requestId, input);
  }
  completeAttempt(input: z.input<typeof completion>, requestId?: string) {
    return this.call("anchor_complete_attempt", input, z.strictObject({
      task: taskRecordSchema, goalStatus: goalRecordSchema.shape.status,
    }), requestId, input);
  }
  getGoalState(input: z.input<typeof goalKey>) {
    return this.call("anchor_get_goal_state", input, z.strictObject({
      goal: goalRecordSchema, tasks: z.array(taskRecordSchema).max(1024),
      attempts: z.array(attemptRecordSchema).max(4096), escalations: z.array(escalationRecordSchema).max(1024),
      recovery: recoverySchema.optional(),
      verdicts: z.array(verificationVerdictSchema).max(4096).default([]),
    }));
  }
  verifyEpoch(input: z.input<typeof verifyEpoch>) {
    return this.call("anchor_verify_epoch", input, z.strictObject({ valid: z.literal(true), epoch: z.int().positive() }));
  }
  putArtifactChunk(input: z.input<typeof putChunkSchema>, requestId?: string) {
    return this.call("anchor_put_artifact_chunk", putChunkSchema.parse(input),
      z.strictObject({ digest: sha256Schema, complete: z.boolean() }), requestId);
  }
  getArtifactChunk(input: z.input<typeof getChunkSchema>) {
    return this.call("anchor_get_artifact_chunk", getChunkSchema.parse(input), putChunkSchema.omit({ goalId: true, taskId: true }));
  }

  async uploadBlob({ bytes, chunkBytes = DEFAULT_ANCHOR_CHUNK_BYTES, ...scope }: {
    goalId: string; taskId?: string; bytes: Buffer; chunkBytes?: number;
  }) {
    if (!Buffer.isBuffer(bytes) || !maxTransfer.safeParse(bytes.length).success || !maxChunk.safeParse(chunkBytes).success) invalid();
    const totalChunks = Math.ceil(bytes.length / chunkBytes);
    if (totalChunks > 1024) invalid();
    const metadata = { digest: digestOf(bytes), totalBytes: bytes.length, totalChunks };
    for (let index = 0; index < totalChunks; index++) {
      const dataBase64 = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString("base64");
      const result = await this.putArtifactChunk({ ...scope, ...metadata, index, dataBase64 });
      if (result.digest !== metadata.digest || (index === totalChunks - 1 && !result.complete)) invalid();
      if (result.complete) break;
    }
    return metadata;
  }

  async downloadBlob({ digest, chunkBytes = DEFAULT_ANCHOR_CHUNK_BYTES, maxBytes = DEFAULT_MAX_ANCHOR_TRANSFER_BYTES, ...scope }: {
    goalId?: string; digest: string; chunkBytes?: number; maxBytes?: number;
  }): Promise<Buffer> {
    if (!sha256Schema.safeParse(digest).success || !maxChunk.safeParse(chunkBytes).success || !maxTransfer.safeParse(maxBytes).success) invalid();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let totalChunks = 1;
    for (let index = 0; index < totalChunks; index++) {
      const part = await this.getArtifactChunk({ ...scope, digest, index, chunkBytes });
      if (index === 0) {
        totalBytes = part.totalBytes;
        totalChunks = part.totalChunks;
        if (totalBytes > maxBytes || totalChunks > 1024 || totalChunks !== Math.ceil(totalBytes / chunkBytes)) invalid();
      }
      const bytes = Buffer.from(part.dataBase64, "base64");
      if (part.digest !== digest || part.index !== index || part.totalBytes !== totalBytes || part.totalChunks !== totalChunks ||
          bytes.length !== Math.min(chunkBytes, totalBytes - index * chunkBytes) || bytes.toString("base64") !== part.dataBase64) invalid();
      chunks.push(bytes);
    }
    const result = Buffer.concat(chunks);
    if (result.length !== totalBytes || digestOf(result) !== digest) invalid();
    return result;
  }
}
