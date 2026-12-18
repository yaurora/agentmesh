import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import * as core from "../src/index.js";

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
  "-c", "user.name=Worker", "-c", "user.email=worker@example.invalid", "-c", "commit.gpgSign=false",
  "-c", "core.hooksPath=/dev/null", ...args,
], { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "checkpoint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "producer");
  const identity = await core.InstallationIdentity.open(source);
  const receiver = await core.InstallationIdentity.open(join(root, "receiver"));
  const cwd = join(source, "work");
  await mkdir(join(cwd, "src"), { recursive: true });
  await git(cwd, "init", "-b", "main");
  const commit = async (name: string, content: string) => {
    await writeFile(join(cwd, name), content);
    await git(cwd, "add", "-A");
    await git(cwd, "commit", "-m", "update");
    return git(cwd, "rev-parse", "HEAD");
  };
  const baseCommit = await commit("README", "base");
  const headSha = await commit("src/main.ts", "export const sum = 3;");
  const goalId = randomUUID(), taskId = randomUUID(), attemptId = randomUUID();
  const repoId = "example.org/team/math", writeScope = ["src"];
  const goal = core.goalRecordSchema.parse({ goalId, repoId, baseCommit, objective: "Add small numbers",
    acceptanceCriteria: ["sum is 3"], guardrails: { allowedEffectClasses: ["A"] }, status: "active", createdAt: 100, updatedAt: 200 });
  const epoch = 1, seq = 1;
  const latestMilestone = { attemptId, epoch, seq, headSha, baseSha: baseCommit, bundleDigest: "a".repeat(64),
    ref: `refs/agentmesh/attempts/${goalId}/${taskId}/${attemptId}`, pushedAt: 200 };
  const task = core.taskRecordSchema.parse({ goalId, taskId, repoId, baseCommit, dependsOn: [], writeScope,
    effectClass: "A", requirements: {}, state: "leased", currentEpoch: epoch, activeAttemptId: attemptId,
    latestMilestone, attemptCount: 1, createdAt: 100, updatedAt: 200 });
  const attempt = core.attemptRecordSchema.parse({ goalId, taskId, attemptId, workerPeerId: "producer", epoch,
    leaseId: randomUUID(), leaseExpiresAt: 120100, startedAt: 100, lastHeartbeatAt: 200, milestoneSeq: seq,
    latestHeadSha: headSha, latestBundleDigest: latestMilestone.bundleDigest, status: "running" });
  const bytes = Buffer.alloc(1_700_000, 65);
  const input = { identity, domain: "host-a", worker: { cwd, goal, task, attempt }, parent: null,
    taskSummary: "Implemented addition", decisions: [{ decision: "Use integers", rationale: "Exact results" }],
    checks: [{ input: "1 + 2", result: "3" }], nextStep: "Check overflow",
    artifacts: [{ name: "checks.txt", digest: sha(bytes), bytes }] };
  const pins = { goalId, taskId, attemptId, repoId, baseCommit, headSha, writeScope, epoch, seq, parent: null,
    producer: { peerId: "producer", publicKey: identity.publicKey, domain: "host-a" }, anchorDomain: "host-b",
    receiver: { peerId: "replica", publicKey: receiver.publicKey, domain: "host-c" } };
  return { input, source, pins, receiver, commit, dataDir: join(root, "recovered") };
}

test("MS07-07: an independent replica restores a signed milestone, context and multi-chunk evidence offline", async t => {
  const { input, source, pins, receiver, dataDir } = await fixture(t);
  const checkpoint = await core.createPortableCheckpoint(input);
  const expected = { ...pins, revision: checkpoint.revision };
  assert.ok(checkpoint.artifacts[0]!.length > 3);
  assert.ok(checkpoint.artifacts[0]!.every(part => Buffer.from(part.dataBase64, "base64").length < 512 * 1024));
  const wire = JSON.stringify(checkpoint);
  assert.ok(!wire.includes(input.worker.attempt.leaseId));
  await rm(source, { recursive: true });
  const restored = await core.restorePortableCheckpoint({ checkpoint: JSON.parse(wire), dataDir, expected, identity: receiver });
  assert.equal(await git(restored.cwd, "rev-parse", "HEAD"), pins.headSha);
  assert.equal(await git(restored.cwd, "show", pins.baseCommit + ":README"), "base");
  assert.equal(await readFile(join(restored.cwd, "src/main.ts"), "utf8"), "export const sum = 3;");
  assert.equal(restored.manifest.goal.objective, "Add small numbers");
  assert.equal(restored.manifest.taskSummary, input.taskSummary);
  assert.deepEqual(restored.manifest.decisions, input.decisions);
  assert.deepEqual(restored.manifest.checks, input.checks);
  assert.deepEqual(restored.manifest.remaining, { attempts: 2, repairRounds: 2, wallClockMs: 3599900 });
  assert.equal(restored.manifest.nextStep, "Check overflow");
  assert.deepEqual(await readFile(restored.artifacts[0]!.path), input.artifacts[0]!.bytes);
  assert.equal(core.verifyCheckpointReceipt(restored.receipt, expected).stage, "recoverable");
  assert.equal(await git(restored.cwd, "for-each-ref", "refs/agentmesh/accepted"), "");
  assert.ok(!("leaseToken" in restored));
});

test("MS07-04: a receipt requires independent pinned domains, keys and the exact restored revision", async t => {
  const { input, pins, receiver, dataDir } = await fixture(t);
  const checkpoint = await core.createPortableCheckpoint(input);
  const expected = { ...pins, revision: checkpoint.revision };
  const restore = (overrides: Partial<core.CheckpointPins>, identity = receiver) =>
    core.restorePortableCheckpoint({ checkpoint, dataDir, identity, expected: { ...expected, ...overrides } });
  for (const domain of [pins.producer.domain, pins.anchorDomain]) {
    await assert.rejects(restore({ receiver: { ...pins.receiver, domain } }), { code: "FORBIDDEN" });
  }
  await assert.rejects(restore({ receiver: { ...pins.receiver, publicKey: pins.producer.publicKey } }, input.identity),
    { code: "FORBIDDEN" });
  await assert.rejects(restore({ receiver: { ...pins.receiver, peerId: pins.producer.peerId } }), { code: "FORBIDDEN" });
  await assert.rejects(restore({}, input.identity), { code: "FORBIDDEN" });
  for (const change of [{ producer: { ...pins.producer, publicKey: receiver.publicKey } }, { goalId: randomUUID() },
    { taskId: randomUUID() }, { epoch: 2 }, { headSha: pins.baseCommit }, { writeScope: ["docs"] }, { revision: "f".repeat(64) }]) {
    await assert.rejects(restore(change), { code: "FORBIDDEN" });
  }
  const { receipt } = await restore({});
  assert.throws(() => core.verifyCheckpointReceipt(receipt, { ...expected, revision: "f".repeat(64) }));
  assert.throws(() => core.verifyCheckpointReceipt({ ...receipt, stage: "verified" }, expected));
  assert.throws(() => core.verifyCheckpointReceipt({ ...receipt, signature: checkpoint.signature }, expected));
});

test("MS07-02: export refuses sensitive evidence, metadata and secrets or out-of-scope edits hidden in history", async t => {
  const { input, commit } = await fixture(t);
  const secret = Buffer.from("Authorization: Bearer never-transfer-this");
  for (const [name, bytes] of [["output.txt", secret], [".env", Buffer.from("value")]] as const) {
    await assert.rejects(core.createPortableCheckpoint({ ...input, artifacts: [{ name, digest: sha(bytes), bytes }] }));
  }
  await assert.rejects(core.createPortableCheckpoint({ ...input, artifacts: [{ ...input.artifacts[0]!, digest: "0".repeat(64) }] }));
  input.worker.goal.objective = secret.toString();
  await assert.rejects(core.createPortableCheckpoint(input));
  input.worker.goal.objective = "Safe";
  const pointAt = (head: string) => {
    input.worker.task.latestMilestone!.headSha = head;
    input.worker.attempt.latestHeadSha = head;
  };
  await commit("README", "outside");
  pointAt(await commit("README", "base"));
  await assert.rejects(core.createPortableCheckpoint(input), { code: "FORBIDDEN" });
  const other = await fixture(t);
  await other.commit("src/main.ts", secret.toString());
  const head = await other.commit("src/main.ts", "clean now");
  other.input.worker.task.latestMilestone!.headSha = head;
  other.input.worker.attempt.latestHeadSha = head;
  await assert.rejects(core.createPortableCheckpoint(other.input), { code: "FORBIDDEN" });
});

test("MS07-03: reject tampering, missing base and unsafe signed content before publishing any replica", async t => {
  const { input, receiver, pins, dataDir } = await fixture(t);
  await mkdir(dataDir, { mode: 0o700 });
  const good = await core.createPortableCheckpoint(input);
  const restore = (checkpoint: core.PortableCheckpoint) => core.restorePortableCheckpoint({
    dataDir, identity: receiver, checkpoint, expected: { ...pins, revision: checkpoint.revision },
  });
  const resign = (copy: core.PortableCheckpoint) => {
    copy.revision = core.payloadDigest(copy.manifest);
    copy.signature = core.signPayload(input.identity, "am.checkpoint.v1", copy.manifest);
    return copy;
  };
  const edited = structuredClone(good);
  edited.manifest.decisions[0]!.decision = "replace";
  await assert.rejects(restore(edited));
  edited.revision = core.payloadDigest(edited.manifest);
  await assert.rejects(restore(edited));
  const incomplete = structuredClone(good);
  incomplete.artifacts[0]!.pop();
  await assert.rejects(restore(incomplete));
  const corrupt = structuredClone(good);
  corrupt.bundle[0]!.dataBase64 = "AAAA";
  await assert.rejects(restore(corrupt));
  const partial = await core.createMilestoneBundle(input.worker.cwd, pins.baseCommit, pins.headSha, { includeBase: false });
  const thin = structuredClone(good);
  thin.manifest.bundle = { digest: partial.digest, size: partial.size };
  thin.bundle = [{ digest: partial.digest, offset: 0, totalSize: partial.size, chunkDigest: partial.digest,
    dataBase64: partial.bytes.toString("base64"), done: true }];
  await assert.rejects(restore(resign(thin)));
  const leaked = structuredClone(good);
  const bytes = Buffer.from("password=do-not-send");
  const digest = sha(bytes);
  leaked.manifest.artifacts = [{ name: "log", digest, size: bytes.length }];
  leaked.artifacts = [[{ digest, offset: 0, totalSize: bytes.length, chunkDigest: digest,
    dataBase64: bytes.toString("base64"), done: true }]];
  await assert.rejects(restore(resign(leaked)));
  assert.deepEqual(await readdir(dataDir), []);
});

test("MS07-05/06: siblings keep independent refs, a skipped or forged parent cannot be restored", async t => {
  const { input, pins, commit, receiver, dataDir } = await fixture(t);
  const first = await core.createPortableCheckpoint(input);
  const parent = { attemptId: pins.attemptId, epoch: 1, seq: 1, headSha: pins.headSha, revision: first.revision };
  await assert.rejects(core.createPortableCheckpoint({ ...input, parent }));
  const { cwd, task, attempt } = input.worker;
  attempt.milestoneSeq = task.latestMilestone!.seq = 2;
  const candidates = [];
  for (const branch of ["online", "offline"]) {
    await git(cwd, "branch", branch, pins.headSha);
    await git(cwd, "symbolic-ref", "HEAD", "refs/heads/" + branch);
    await git(cwd, "restore", "--source=HEAD", "--staged", "--worktree", "--", "src");
    const headSha = await commit("src/main.ts", branch);
    task.latestMilestone!.headSha = attempt.latestHeadSha = headSha;
    await assert.rejects(core.createPortableCheckpoint(input));
    const checkpoint = await core.createPortableCheckpoint({ ...input, parent });
    const expected = { ...pins, seq: 2, parent, headSha, revision: checkpoint.revision };
    await assert.rejects(core.restorePortableCheckpoint({ checkpoint, dataDir, identity: receiver,
      expected: { ...expected, parent: { ...parent, revision: "0".repeat(64) } } }));
    candidates.push(await core.restorePortableCheckpoint({ checkpoint, dataDir, identity: receiver, expected }));
  }
  assert.notEqual(candidates[0]!.ref, candidates[1]!.ref);
  assert.equal(await git(candidates[0]!.cwd, "show", candidates[0]!.ref + ":src/main.ts"), "online");
  assert.equal(await git(candidates[1]!.cwd, "show", candidates[1]!.ref + ":src/main.ts"), "offline");
});

test("MS07-01: export binds the declared evidence bytes before asynchronous Git work starts", async t => {
  const { input } = await fixture(t);
  const file = input.artifacts[0]!;
  const pending = core.createPortableCheckpoint(input);
  file.bytes.fill(0);
  const copy = await pending;
  assert.equal(sha(core.assembleArtifactChunks(file.digest, copy.artifacts[0]!)), file.digest);
});

test("legacy briefs and portable checkpoints reject credentials but allow the Git SSH user", async t => {
  const { input } = await fixture(t);
  const progress = (nextAction: string) => core.progressSchema.safeParse({
    phase: "handoff", milestones: [], brief: { decisions: [], inputs: [], checks: [], questions: [],
      effects: [], nextAction, omissions: [] },
  }).success;
  for (const value of ["mesh_tok_ExampleCredential", "https://token@example.org/repo", "http://git@example.org",
    "ssh://token@example.org/repo", "git+ssh://git:password@example.org/repo", "-----BEGIN OPENSSH PRIVATE KEY-----"]) {
    assert.equal(progress(value), false);
    await assert.rejects(core.createPortableCheckpoint({ ...input, nextStep: value }));
  }
  for (const value of ["git+ssh://git@github.com/acme/repo.git", "ssh://git@example.org/repo"]) {
    assert.equal(progress(value), true);
    await core.createPortableCheckpoint({ ...input, nextStep: value });
  }
});

test("portable checkpoints block .envrc in nested Git paths", async t => {
  const { input, commit } = await fixture(t);
  const head = await commit("src/.envrc", "export MODE=local");
  input.worker.task.latestMilestone!.headSha = input.worker.attempt.latestHeadSha = head;
  await assert.rejects(core.createPortableCheckpoint(input), { code: "FORBIDDEN" });
});

test("stock credentials never enter a portable checkpoint, even from a signed sender", async t => {
  const { input, pins, receiver, dataDir, commit } = await fixture(t);
  const good = await core.createPortableCheckpoint(input);
  for (const prefix of ["mesh_adm_", "mesh_tok_", "mesh_dev_", "mesh_rtr_"]) {
    const bytes = Buffer.from(prefix + "ExampleCredential");
    await assert.rejects(core.createPortableCheckpoint({ ...input, artifacts: [{ name: "log", bytes, digest: sha(bytes) }] }));
    const copy = structuredClone(good);
    copy.manifest.goal.objective = bytes.toString();
    copy.signature = core.signPayload(input.identity, "am.checkpoint.v1", copy.manifest);
    copy.revision = core.payloadDigest(copy.manifest);
    await assert.rejects(core.restorePortableCheckpoint({ checkpoint: copy, dataDir, identity: receiver,
      expected: { ...pins, revision: copy.revision } }));
  }
  for (const name of ["admin-token", "join-token", "api-token", "agent.db", "agentmesh.db", ".git-credentials", ".gitconfig"]) {
    const bytes = Buffer.from("private");
    await assert.rejects(core.createPortableCheckpoint({ ...input, artifacts: [{ name, bytes, digest: sha(bytes) }] }));
  }
  const head = await commit("src/.gitconfig", "private");
  input.worker.task.latestMilestone!.headSha = input.worker.attempt.latestHeadSha = head;
  await assert.rejects(core.createPortableCheckpoint(input), { code: "FORBIDDEN" });
});

test("receipt-lineage: a valid replica signature cannot validate impossible causal pins", async t => {
  const { pins, receiver } = await fixture(t);
  const revision = "d".repeat(64);
  const parent = { epoch: 1, seq: 1, attemptId: pins.attemptId, headSha: pins.headSha, revision };
  for (const changes of [{ seq: 2 }, { epoch: 2 }, { headSha: pins.baseCommit }, { seq: 2, parent },
    { seq: 3, parent: { ...parent, revision: "e".repeat(64) } }]) {
    const expected = { ...pins, revision, ...changes };
    const fields = { ...expected, stage: "recoverable" };
    const signature = core.signPayload(receiver, "am.checkpoint.receipt.v1", fields);
    assert.throws(() => core.verifyCheckpointReceipt({ ...fields, signature }, expected), { code: "FORBIDDEN" });
  }
});

test("collision: restoring an existing revision preserves it and never exposes local paths", async t => {
  const { input, pins, dataDir, receiver } = await fixture(t);
  const checkpoint = await core.createPortableCheckpoint(input);
  const request = { checkpoint, dataDir, expected: { ...pins, revision: checkpoint.revision }, identity: receiver };
  const { cwd } = await core.restorePortableCheckpoint(request);
  await writeFile(join(cwd, "local"), "keep");
  await assert.rejects(core.restorePortableCheckpoint(request), (error: unknown) =>
    error instanceof core.MeshError && error.code === "CONFLICT" && error.status === 409 && !error.message.includes(dataDir));
  assert.equal(await readFile(join(cwd, "local"), "utf8"), "keep");
  assert.deepEqual(await readdir(dataDir), [checkpoint.revision]);
});

test("normalized-scope: portable history and worktree gates agree on mixed case and decomposed paths", async t => {
  const { input, pins, commit, receiver, dataDir } = await fixture(t);
  const headSha = await commit("src/cafe\u0301.ts", "export const value = 1;");
  const writeScope = ["Src"];
  input.worker.task.writeScope = writeScope;
  input.worker.task.latestMilestone!.headSha = input.worker.attempt.latestHeadSha = headSha;
  await core.checkWriteScope(input.worker.cwd, pins.baseCommit, writeScope);
  const checkpoint = await core.createPortableCheckpoint(input);
  const expected = { ...pins, headSha, writeScope, revision: checkpoint.revision };
  const { cwd } = await core.restorePortableCheckpoint({ checkpoint, identity: receiver, dataDir, expected });
  assert.equal(await git(cwd, "rev-parse", "HEAD"), headSha);
});

test("batch-headers: Git framing does not consume the expanded object budget", async t => {
  const { input, pins, commit, receiver, dataDir } = await fixture(t);
  const headSha = await commit("src/main.ts", "z".repeat(core.DEFAULT_MAX_ANCHOR_TRANSFER_BYTES - 1024));
  input.worker.task.latestMilestone!.headSha = input.worker.attempt.latestHeadSha = headSha;
  const checkpoint = await core.createPortableCheckpoint(input);
  const expected = { ...pins, headSha, revision: checkpoint.revision };
  const { cwd } = await core.restorePortableCheckpoint({ checkpoint, identity: receiver, dataDir, expected });
  assert.equal(await git(cwd, "rev-parse", "HEAD"), headSha);
});
