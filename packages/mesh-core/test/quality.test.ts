import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { QualityGates, type QualityCandidate, type QualityResult } from "../src/delivery/quality.js";
import { MemoryHost, startNode } from "./seam.js";

async function signIn(t: TestContext) {
  const node = await startNode(t, "tcp");
  await node.client.refresh();
  const worker = new MemoryHost();
  const projectId = (await worker.listProjects())[0]!.projectId;
  const candidate: QualityCandidate = {
    runId: "sign-in", planRevision: 1, stage: "integration", orderedTaskIds: ["auth"],
    repositories: [{ projectId, base: "a".repeat(40), head: "b".repeat(40) }], dependencies: { auth: "1.0" },
    contributors: [{ peerId: "builder", principalId: "author", provider: "codex", model: "m1" }],
    criteria: [{ id: "login", cells: ["desktop", "invalidation", "mobile"].map(id => ({
      id, required: true, kind: "test" as const, checkId: "sign-in", peerId: "ops",
      taskId: "qa", attemptId: "1", environment: { platform: id === "mobile" ? "ios" : "linux" },
    })) }],
  };
  const host = {
    candidateApproved: (input: QualityCandidate) => input.runId === "sign-in",
    verifyResult(peerId: string, result: QualityResult) {
      const snapshot = node.client.snapshot();
      if (!snapshot.ready || !snapshot.peers.some(p => p.peerId === peerId)) return;
      return { peerId, principalId: "qa" };
    },
  };
  const gates = await QualityGates.open(node.dataDir, host);
  return { node, candidate, gates, host };
}

function check(candidateDigest: string, cellId: string, outcome: QualityResult["outcome"]): QualityResult {
  return {
    version: 1, runId: "sign-in", taskId: "qa", attemptId: "1", criterionId: "login", checkId: "sign-in",
    cellId, candidateDigest, sequence: 1, executionId: "exec-" + cellId, environment: { platform: "linux" },
    outcome, startedAt: 100, finishedAt: 110,
  };
}

test("a failed check and untested mobile remain visible beside a passing desktop check after restart", async t => {
  const { node, candidate, gates, host } = await signIn(t);
  const { candidateDigest } = await gates.begin(candidate);
  await gates.record("ops", check(candidateDigest, "desktop", "passed"));
  await gates.record("ops", check(candidateDigest, "invalidation", "failed"));
  const restored = (await QualityGates.open(node.dataDir, host)).snapshot(candidate.runId)!;
  assert.equal(restored.ready, false);
  assert.equal(restored.criteria[0]?.status, "failed");
  assert.deepEqual(restored.criteria[0]?.cells.map(c => c.status), ["passed", "failed", "untested"]);
});

test("review requires an independent verified execution and loses authority after revocation", async t => {
  const { candidate, gates, host } = await signIn(t);
  const review = candidate.criteria[0]!.cells[0]!;
  candidate.criteria[0]!.cells = [Object.assign(review, {
    kind: "review" as const, differentProvider: true, differentModel: true, isolated: true,
  })];
  let producer = { peerId: "ops", principalId: "qa", provider: "other", model: "m2", readOnly: true, isolated: true };
  candidate.contributors.push({ peerId: "ops", principalId: "coauthor", provider: "codex", model: "m1" });
  const { candidateDigest } = await gates.begin(candidate);
  const result = check(candidateDigest, "desktop", "passed");
  host.verifyResult = () => producer;
  await assert.rejects(gates.record("builder", result), { code: "FORBIDDEN" });
  await assert.rejects(gates.record("ops", { ...result, attemptId: "superseded" }), { code: "FORBIDDEN" });
  await assert.rejects(gates.record("ops", { ...result, environment: { platform: "win32" } }), { code: "FORBIDDEN" });
  for (const invalid of [{ principalId: "coauthor" }, { model: "" }, { model: "m1" },
    { provider: "codex" }, { readOnly: false }, { isolated: false }]) {
    const original = producer;
    producer = { ...producer, ...invalid };
    await assert.rejects(gates.record("ops", result), { code: "FORBIDDEN" });
    producer = original;
  }
  assert.equal((await gates.record("ops", result)).ready, true);
  host.verifyResult = () => undefined;
  assert.equal(gates.snapshot("sign-in")!.ready, false);
  assert.equal(gates.snapshot("sign-in")!.criteria[0]?.status, "stale");
});

test("forged or corrupt artifacts cannot authorize delivery, and pending checks are candidate-bound", async t => {
  const { node, candidate, host } = await signIn(t);
  const testCell = candidate.criteria[0]!.cells[0]!;
  candidate.criteria[0]!.cells = [testCell];
  testCell.artifactTypes = ["report"];
  let report: Buffer | undefined = Buffer.from("hello");
  const gates = await QualityGates.open(node.dataDir, { ...host, readArtifact: () => report });
  const { candidateDigest } = await gates.begin(candidate);
  const result = check(candidateDigest, "desktop", "passed");
  result.artifacts = [{ id: "report", kind: "report", size: 5, digest: "0".repeat(64) }];
  await assert.rejects(gates.record("ops", result), { code: "FORBIDDEN" });
  result.artifacts[0]!.digest = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  const green = await gates.record("ops", result);
  assert.equal(green.ready, true);
  assert.deepEqual(await gates.record("ops", result), green);
  assert.equal(green.firstAssessment?.passed, true);
  assert.ok(green.approvedAt);
  report = undefined;
  assert.equal(gates.snapshot("sign-in")!.ready, false);
  candidate.repositories[0]!.head = "c".repeat(40);
  const next = await gates.begin(candidate);
  assert.notEqual(next.candidateDigest, candidateDigest);
  assert.equal(next.ready, false);
  assert.equal(next.criteria[0]?.invalidated, true);
  assert.equal(next.criteria[0]?.cells[0]?.result, undefined);
  assert.equal((await QualityGates.open(node.dataDir, host)).snapshot("sign-in")?.criteria[0]?.invalidated, true);
  await assert.rejects(gates.record("ops", result), { code: "FORBIDDEN" });
});

test("a green retry cannot erase a failure and a new blocking finding reopens a previously passed candidate", async t => {
  const { gates, candidate } = await signIn(t);
  candidate.criteria[0]!.cells = [candidate.criteria[0]!.cells[0]!];
  const { candidateDigest } = await gates.begin(candidate);
  const failed = check(candidateDigest, "desktop", "failed");
  await gates.record("ops", failed);
  const green = { ...check(candidateDigest, "desktop", "passed"), sequence: 2, executionId: "second" };
  await assert.rejects(gates.record("ops", green), { code: "FORBIDDEN" });
  green.triage = { executionId: failed.executionId, reason: "Verified bad test fixture" };
  const accepted = await gates.record("ops", green);
  assert.equal(accepted.ready, true);
  assert.equal(accepted.firstAssessment?.passed, false);
  assert.deepEqual(await gates.record("ops", failed), accepted);
  const audit = { ...check(candidateDigest, "desktop", "passed"), sequence: 3, executionId: "third" };
  audit.findings = [{ id: "leak", severity: "high", blocking: true, location: "login", behavior: "Logs identifier", reproduction: "Sign in" }];
  assert.equal((await gates.record("ops", audit)).ready, false);
  const fourth = { ...check(candidateDigest, "desktop", "passed"), sequence: 4, executionId: "fourth" };
  assert.equal((await gates.record("ops", fourth)).ready, false);
});

test("only a reproducible failure can use a repair grant and a lost reply cannot charge or dispatch twice", async t => {
  const { node, candidate, host } = await signIn(t);
  const worker = new MemoryHost();
  const repairHost = {
    ...host,
    async dispatchRepair() {
      await worker.createWorkspace({ projectId: "alpha" });
      throw new Error("Lost response");
    },
  };
  const gates = await QualityGates.open(node.dataDir, repairHost);
  candidate.repair = {
    taskId: "qa", projectId: "alpha", paths: ["src/auth.ts"], count: 1, expiresAt: Date.now() + 60000,
    timeoutMs: 10000, maxCostUnits: 8,
  };
  const { candidateDigest } = await gates.begin(candidate);
  const unavailable = { ...check(candidateDigest, "desktop", "blocked"), reason: "Runner offline" };
  await gates.record("ops", unavailable);
  await assert.rejects(gates.repair(candidate.runId, candidateDigest, unavailable.executionId), { code: "FORBIDDEN" });
  assert.deepEqual(worker.created, []);
  const failure = { ...check(candidateDigest, "desktop", "failed"), sequence: 2, executionId: "repro", reproducible: true };
  await gates.record("ops", failure);
  const first = await gates.repair(candidate.runId, candidateDigest, failure.executionId);
  assert.equal(first.state, "unknown");
  const restored = await QualityGates.open(node.dataDir, repairHost);
  const recovered = await restored.repair(candidate.runId, candidateDigest, failure.executionId);
  assert.equal(first.claimId, recovered.claimId);
  assert.deepEqual(worker.created, ["alpha"]);
  assert.equal(restored.snapshot(candidate.runId)?.repairs.length, 1);
});
