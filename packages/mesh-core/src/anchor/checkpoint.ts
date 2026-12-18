import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { briefNotes, containsSecret, sensitiveFile } from "../tasks/brief.js";
import { artifactChunkSchema, assembleArtifactChunks, DEFAULT_ARTIFACT_CHUNK_BYTES, type ArtifactChunk } from "../tasks/transfer.js";
import {
  anchorPeerIdSchema, canonicalJson, type InstallationIdentity, payloadDigest, publicKeySchema, sha256Schema,
  signPayload, verifySignedPayload,
} from "./envelope.js";
import { DEFAULT_MAX_ANCHOR_TRANSFER_BYTES as maxBytes } from "./git-mirror.js";
import { anchorRepoIdSchema, commitSchema, goalRecordSchema, taskRecordSchema } from "./ledger.js";
import { ensureOwnerDirectory, writeOwnerBytes, writeOwnerFile } from "./storage.js";
import type { WorkerAttempt } from "./worker-client.js";
import { checkMilestoneContent, checkWriteScope, cleanHead, createMilestoneBundle, unbundleMilestone, workerGit } from "./worker-git.js";

const checkpointTag = "am.checkpoint.v1";
const receiptTag = "am.checkpoint.receipt.v1";
const chunkBytes = DEFAULT_ARTIFACT_CHUNK_BYTES;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const positive = z.int().positive();
const domain = z.string().regex(/^[a-z0-9_-]{1,128}$/);
export const participant = z.strictObject({ peerId: anchorPeerIdSchema, publicKey: publicKeySchema, domain });
const position = z.strictObject({ attemptId: z.uuid(), epoch: positive, seq: positive, headSha: commitSchema });
const parent = position.extend({ revision: sha256Schema }).nullable();
const binding = position.extend({
  producer: participant, goalId: z.uuid(), taskId: z.uuid(), repoId: anchorRepoIdSchema, baseCommit: commitSchema,
  writeScope: taskRecordSchema.shape.writeScope.min(1), parent,
});
const pins = binding.extend({ revision: sha256Schema, receiver: participant, anchorDomain: domain });
const blob = z.strictObject({ digest: sha256Schema, size: positive.max(maxBytes) });
const artifact = blob.extend({ name: z.string().regex(/^[\w-][\w.-]{0,127}$/) });
const notes = briefNotes.pick({ decisions: true, checks: true }).extend({
  taskSummary: briefNotes.shape.nextAction, nextStep: briefNotes.shape.nextAction,
});
const manifestSchema = binding.extend({
  ...notes.shape, goal: goalRecordSchema.pick({ objective: true, acceptanceCriteria: true }),
  dependsOn: taskRecordSchema.shape.dependsOn, pushedAt: z.int().nonnegative(),
  milestoneDigest: sha256Schema, bundle: blob, artifacts: z.array(artifact).max(64),
  remaining: z.strictObject({ attempts: z.int().nonnegative(), repairRounds: z.int().nonnegative(), wallClockMs: z.int().nonnegative() }),
});
const signature = z.string().regex(/^[\w-]{86}$/);
const chunks = z.array(artifactChunkSchema.extend({
  dataBase64: z.string().max(4 * Math.ceil(chunkBytes / 3)),
})).min(1).max(Math.ceil(maxBytes / chunkBytes));
const portable = z.strictObject({
  manifest: manifestSchema, revision: sha256Schema, signature, bundle: chunks, artifacts: z.array(chunks).max(64),
});
export const receiptSchema = pins.extend({ stage: z.literal("recoverable"), signature });
export type PortableCheckpoint = z.infer<typeof portable>;
export type CheckpointPins = z.infer<typeof pins>;
export type CheckpointReceipt = z.infer<typeof receiptSchema>;
export type CheckpointInput = z.infer<typeof notes> & {
  identity: InstallationIdentity;
  domain: string;
  worker: Pick<WorkerAttempt, "goal" | "task" | "attempt" | "cwd">;
  parent: CheckpointPins["parent"];
  artifacts: { name: string; digest: string; bytes: Buffer }[];
};

function reject(): never {
  throw new MeshError("FORBIDDEN", "Invalid checkpoint, incomplete content or mismatched recovery pins.", 403);
}

function split(bytes: Buffer, digest: string): ArtifactChunk[] {
  const parts: ArtifactChunk[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const part = bytes.subarray(offset, offset + chunkBytes);
    parts.push({ digest, offset, totalSize: bytes.length, dataBase64: part.toString("base64"),
      chunkDigest: hash(part), done: offset + part.length === bytes.length });
  }
  return parts;
}

function assemble(meta: z.infer<typeof blob>, parts: ArtifactChunk[]) {
  if (parts.length !== Math.ceil(meta.size / chunkBytes)) reject();
  for (const [index, part] of parts.entries()) {
    const bytes = Buffer.from(part.dataBase64, "base64");
    if (part.offset !== index * chunkBytes || part.totalSize !== meta.size ||
        part.done !== (index === parts.length - 1) || bytes.toString("base64") !== part.dataBase64 ||
        bytes.length !== Math.min(chunkBytes, meta.size - part.offset)) reject();
  }
  return assembleArtifactChunks(meta.digest, parts);
}

function checkPosition({ epoch, seq, attemptId, baseCommit, headSha, parent }: z.infer<typeof binding>, revision: string) {
  if (baseCommit === headSha) reject();
  if (!parent) {
    if (epoch !== 1 || seq !== 1) reject();
    return;
  }
  if (seq === 1
    ? parent.epoch >= epoch || parent.attemptId === attemptId
    : parent.epoch !== epoch || parent.attemptId !== attemptId || parent.seq + 1 !== seq) reject();
  if (parent.headSha === baseCommit || parent.revision === revision) reject();
}

async function checkHistory(cwd: string, { baseCommit, headSha, parent }: z.infer<typeof binding>) {
  if (!parent) return;
  if ((await workerGit(cwd, ["rev-parse", "--verify", parent.headSha + "^{commit}"])).trim() !== parent.headSha) reject();
  await workerGit(cwd, ["merge-base", "--is-ancestor", baseCommit, parent.headSha]);
  await workerGit(cwd, ["merge-base", "--is-ancestor", parent.headSha, headSha]);
}

function checkMetadata(manifest: PortableCheckpoint["manifest"]) {
  if (containsSecret(canonicalJson(manifest)) || manifest.artifacts.some(a => sensitiveFile(a.name)) ||
      new Set(manifest.artifacts.map(a => a.name)).size !== manifest.artifacts.length ||
      manifest.artifacts.reduce((sum, a) => sum + a.size, 0) > maxBytes) reject();
}

/** Capture only the last acknowledged Class A milestone. No lease or private key travels with the revision. */
export async function createPortableCheckpoint(input: CheckpointInput): Promise<PortableCheckpoint> {
  const { identity, domain, worker: { cwd } } = input;
  const { goal, task, attempt } = structuredClone({
    goal: input.worker.goal, task: input.worker.task, attempt: input.worker.attempt,
  });
  const context = notes.strip().parse(input);
  const previous = parent.parse(input.parent);
  const m = task.latestMilestone;
  if (!m || task.effectClass !== "A" || m.attemptId !== attempt.attemptId || m.headSha !== attempt.latestHeadSha ||
      m.epoch !== attempt.epoch || m.seq !== attempt.milestoneSeq || m.bundleDigest !== attempt.latestBundleDigest ||
      task.goalId !== goal.goalId || task.repoId !== goal.repoId || task.baseCommit !== goal.baseCommit ||
      task.taskId !== attempt.taskId || attempt.goalId !== goal.goalId || task.currentEpoch !== m.epoch ||
      m.ref !== `refs/agentmesh/attempts/${goal.goalId}/${task.taskId}/${attempt.attemptId}` ||
      attempt.role === "verification" || m.baseSha !== goal.baseCommit) reject();
  // Never re-read caller-owned buffers after validation or after the first await.
  if (!Array.isArray(input.artifacts) || input.artifacts.length > 64) reject();
  let total = 0;
  const evidence = input.artifacts.map(({ name, bytes, digest }) => {
    if (!Buffer.isBuffer(bytes) || !bytes.length) reject();
    total += bytes.length;
    if (total > maxBytes) reject();
    const snapshot = Buffer.from(bytes);
    if (hash(snapshot) !== digest || containsSecret(snapshot.toString("utf8")) || sensitiveFile(name)) reject();
    return { meta: { name, digest, size: snapshot.length }, parts: split(snapshot, digest) };
  });
  if (await cleanHead(cwd) !== m.headSha) reject();
  await checkWriteScope(cwd, goal.baseCommit, task.writeScope);
  await checkMilestoneContent(cwd, goal.baseCommit, m.headSha, task.writeScope, true);
  const bundle = await createMilestoneBundle(cwd, goal.baseCommit, m.headSha, { includeBase: true });
  const manifest = manifestSchema.parse({
    producer: { peerId: attempt.workerPeerId, publicKey: identity.publicKey, domain },
    goalId: goal.goalId, goal: { objective: goal.objective, acceptanceCriteria: goal.acceptanceCriteria },
    repoId: goal.repoId, baseCommit: goal.baseCommit, taskId: task.taskId, dependsOn: task.dependsOn,
    ...context, writeScope: task.writeScope,
    attemptId: m.attemptId, epoch: m.epoch, seq: m.seq, headSha: m.headSha, parent: previous,
    milestoneDigest: m.bundleDigest, pushedAt: m.pushedAt,
    remaining: {
      attempts: Math.max(0, goal.guardrails.maxAttempts - (task.roundAttemptCount ?? task.attemptCount)),
      repairRounds: Math.max(0, goal.guardrails.maxRepairRounds - (task.repairRound ?? 0)),
      wallClockMs: Math.max(0, goal.createdAt + goal.guardrails.maxWallClockMs - m.pushedAt),
    },
    bundle: { digest: bundle.digest, size: bundle.size }, artifacts: evidence.map(a => a.meta),
  });
  checkMetadata(manifest);
  const revision = payloadDigest(manifest);
  checkPosition(manifest, revision);
  await checkHistory(cwd, manifest);
  return { manifest, revision, signature: signPayload(identity, checkpointTag, manifest),
    bundle: split(bundle.bytes, bundle.digest), artifacts: evidence.map(a => a.parts) };
}

function independentPins(value: CheckpointPins) {
  const expected = pins.parse(value);
  checkPosition(expected, expected.revision);
  const { producer, receiver, anchorDomain } = expected;
  if (producer.peerId === receiver.peerId || producer.publicKey === receiver.publicKey ||
      producer.domain === receiver.domain || receiver.domain === anchorDomain) reject();
  return expected;
}

/** Pins must come from the receiver's authenticated assignment and placement records, never from an incoming copy. */
export async function restorePortableCheckpoint(input: {
  dataDir: string; identity: InstallationIdentity; expected: CheckpointPins; checkpoint: unknown;
}) {
  const expected = independentPins(input.expected);
  if (input.identity.publicKey !== expected.receiver.publicKey) reject();
  const restored = await checkoutPortableCheckpoint({ dataDir: input.dataDir, expected, checkpoint: input.checkpoint });
  const fields = { ...expected, stage: "recoverable" as const };
  const receipt = { ...fields, signature: signPayload(input.identity, receiptTag, fields) };
  return { ...restored, receipt };
}

/** @internal Verify and restore without exercising the receiver's signing authority. */
export async function checkoutPortableCheckpoint(input: {
  dataDir: string; expected: CheckpointPins; checkpoint: unknown;
}) {
  const expected = independentPins(input.expected);
  const copy = portable.parse(input.checkpoint);
  const { manifest, revision } = copy;
  const { receiver, anchorDomain, revision: expectedRevision, ...target } = expected;
  if (revision !== expectedRevision || revision !== payloadDigest(manifest) ||
      !verifySignedPayload(target.producer.publicKey, checkpointTag, manifest, copy.signature) ||
      canonicalJson(binding.strip().parse(manifest)) !== canonicalJson(target) ||
      copy.artifacts.length !== manifest.artifacts.length) reject();
  checkMetadata(manifest);
  const bundle = assemble(manifest.bundle, copy.bundle);
  const evidence = manifest.artifacts.map((a, i) => assemble(a, copy.artifacts[i]!));
  if (evidence.some(bytes => containsSecret(bytes.toString("utf8")))) reject();
  await ensureOwnerDirectory(input.dataDir);
  const stage = await mkdtemp(join(input.dataDir, ".restore-"));
  const slot = join(input.dataDir, revision);
  const cwd = join(slot, "worktree");
  try {
    await workerGit(stage, ["init", "--template=", "--object-format=" + (target.headSha.length === 64 ? "sha256" : "sha1")]);
    const ref = "refs/agentmesh/resume/" + target.taskId + "/" + revision;
    await unbundleMilestone(stage, bundle, target.baseCommit, target.headSha);
    // Quarantine has no alternates or preexisting objects. Reject hidden or incomplete history.
    if ((await workerGit(stage, ["fsck", "--full", "--strict", "--unreachable", "--no-reflogs", target.headSha])).trim()) reject();
    await checkHistory(stage, manifest);
    await checkMilestoneContent(stage, target.baseCommit, target.headSha, target.writeScope, true);
    await workerGit(stage, ["update-ref", ref, target.headSha, ""]);
    await workerGit(stage, ["checkout", "--detach", target.headSha]);
    if (await cleanHead(stage) !== target.headSha) reject();
    await checkWriteScope(stage, target.baseCommit, target.writeScope);
    const store = join(".git", "agentmesh");
    await writeOwnerFile(join(stage, store, "checkpoint.json"), { manifest, revision, signature: copy.signature });
    const artifacts = [];
    for (const [index, meta] of manifest.artifacts.entries()) {
      const file = join(store, meta.digest);
      await writeOwnerBytes(join(stage, file), evidence[index]!);
      artifacts.push({ ...meta, path: join(cwd, file) });
    }
    // Reserve the revision exclusively. POSIX rename alone could replace an empty directory.
    try {
      await mkdir(slot, { mode: 0o700 });
      try {
        await rename(stage, cwd);
      } catch (error) {
        await rmdir(slot).catch(() => {});
        throw error;
      }
    } catch (error) {
      if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw new MeshError("CONFLICT", "Checkpoint revision already exists.", 409);
      }
      throw new MeshError("PERMISSIONS", "Cannot publish checkpoint.", 403);
    }
    return { cwd, ref, manifest, artifacts };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export function verifyCheckpointReceipt(raw: unknown, expected: CheckpointPins): CheckpointReceipt {
  const receipt = receiptSchema.parse(raw);
  const { signature, stage, ...actual } = receipt;
  if (canonicalJson(independentPins(expected)) !== canonicalJson(actual) ||
      !verifySignedPayload(actual.receiver.publicKey, receiptTag, { ...actual, stage }, signature)) reject();
  return receipt;
}
