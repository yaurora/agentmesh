import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryHost, startNode } from "./seam.js";
import { KnowledgeStore } from "../src/delivery/knowledge.js";

class ProjectHost extends MemoryHost {
  operator = "lead";
  accessLevel: "read" | "maintain" | undefined = "maintain";
  digest = "a".repeat(64);
  access(projectId: string) { return projectId === "alpha" ? this.accessLevel : undefined; }
  source(_projectId: string, sourceId: string) {
    return sourceId === "test-1" ? { digest: this.digest, verified: true } : undefined;
  }
}

const lesson = {
  projectId: "alpha", kind: "fix" as const, taskType: "implementation", contract: "auth",
  environment: "linux", revisions: ["abcd1234"], claim: "Reject expired sessions at the service boundary.",
  sources: [{ id: "test-1", digest: "a".repeat(64) }], expiresAt: Date.now() + 60_000,
};

test("maintainer-approved knowledge survives restart and respects fresh project and source access", async t => {
  const { dataDir } = await startNode(t, "unix");
  const host = new ProjectHost();
  const store = await KnowledgeStore.open(dataDir, host);
  const proposed = await store.propose(lesson);
  assert.deepEqual(store.search("alpha"), []);
  host.accessLevel = "read";
  await assert.rejects(store.review(proposed.id, proposed.version, "approve"), { code: "FORBIDDEN" });
  host.accessLevel = "maintain";
  host.operator = "reviewer";
  await store.review(proposed.id, proposed.version, "approve");
  const reopened = await KnowledgeStore.open(dataDir, host);
  assert.equal(reopened.search("alpha", { revision: "abcd1234" })[0]?.reviewer, "reviewer");
  assert.deepEqual(reopened.search("alpha", { environment: "windows" }), []);
  assert.deepEqual(reopened.search("private"), []);
  host.digest = "b".repeat(64);
  assert.deepEqual(reopened.search("alpha"), []);
  assert.equal(reopened.reviewQueue("alpha")[0]?.status, "stale");
  host.accessLevel = undefined;
  assert.deepEqual(reopened.reviewQueue("alpha"), []);
});

test("preview binds the reviewed excerpt to one live attempt, then rechecks export rights and supersession", async t => {
  const { dataDir } = await startNode(t, "unix");
  let permitted = true;
  const target = { taskId: "auth", attemptId: "a1", peerId: "worker" };
  const delivered: string[] = [];
  const host = Object.assign(new ProjectHost(), {
    recipient: (_projectId: string, taskId: string) => permitted && taskId === "auth"
      ? { ...target, revision: "abcd1234", environment: "linux", contract: "auth", taskType: "implementation" }
      : undefined,
    attach: async (excerpt: { claim: string }) => { delivered.push(excerpt.claim); },
  });
  const store = await KnowledgeStore.open(dataDir, host);
  const proposed = await store.propose(lesson);
  const approved = await store.review(proposed.id, 1, "approve");
  const preview = store.preview(approved.id, "auth");
  assert.deepEqual(preview.destination, target);
  assert.deepEqual(preview.sources, lesson.sources);
  await assert.rejects(store.attach({ ...preview, claim: "changed" }), { code: "FORBIDDEN" });
  permitted = false;
  await assert.rejects(store.attach(preview), { code: "FORBIDDEN" });
  permitted = true;
  await store.attach(preview);
  await store.propose({ ...lesson, claim: "Use a shorter session lifetime." }, { id: approved.id, version: approved.version });
  assert.deepEqual(store.search("alpha"), []);
  await assert.rejects(store.attach(preview), { code: "FORBIDDEN" });
  assert.deepEqual(delivered, [lesson.claim]);
  await assert.rejects(store.propose({ ...lesson, claim: "Authorization: Bearer access-credential" }));
  await assert.rejects(store.propose({ ...lesson, expiresAt: Date.now() - 1 }));
});

import { measureOutcomes, type ChangeOutcome } from "../src/delivery/outcomes.js";

const cohort = { projectId: "alpha", from: 0, to: 500, windowMs: 100, currency: "USD" };

test("trusted project history counts a logical change once and distinguishes missing data, waits and open windows", async t => {
  const { dataDir } = await startNode(t, "unix");
  const change: ChangeOutcome = {
    projectId: "alpha", changeId: "sign-in", sequence: 2, observedAt: 490, issueAt: 20, reviewedAt: 270,
    approvedAt: 55, closedAt: 305, integratedAt: 260, rework: true, accepted: true,
    firstAssessment: { at: 235, passed: false, repaired: false },
    releasedAt: 320, defects: [{ id: "D1", at: 380, confirmed: true }, { id: "D1", at: 390, confirmed: true }],
    requirements: [{ id: "login", verified: true }, { id: "logout", verified: false }],
    tasks: [
      { id: "web", completedAt: 250, waits: [{ start: 80, end: 90 }, { start: 85, end: 95 }],
        recovery: "completed", interventions: ["fix", "fix"], approvals: ["allow"] },
      { id: "api", completedAt: 230, waits: [{ start: 85, end: 100 }], interventions: [], recovery: "reconnected" },
    ],
  };
  const changes = [change, { ...change, sequence: 1, rework: false }, change,
    { ...change, projectId: "private", changeId: "secret" }];
  const result = measureOutcomes(changes, cohort);
  assert.equal(result.metrics.length, 9);
  assert.equal(result.elapsedWaitMs, 20);
  assert.equal(result.reconnects, 1);
  assert.equal(result.approvals, 1);
  assert.deepEqual(Object.fromEntries(result.metrics.map(m => [m.id, m.value])), {
    review: 250, wait: 30, acceptance: 0, defects: 1, interventions: 0.5, recovery: 1,
    cost: null, rework: 1, coverage: 0.5,
  });
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  const recent = measureOutcomes([{ ...change, releasedAt: 450 }], cohort);
  assert.equal(recent.metrics.find(metric => metric.id === "defects")?.value, null);
  assert.ok(measureOutcomes([], cohort).metrics.every(metric => metric.value === null));
});

test("session receipts are deduplicated and cross-session or unbound charges stay out of model attribution", () => {
  function billed(changeId: string, amount: number, accepted: boolean): ChangeOutcome {
    const receipt = { id: "r-" + changeId, source: "ledger", attemptId: changeId, sessionId: changeId, sequence: 1,
      currency: "USD", amount, basis: "billed" as const, provider: "lab", requestedModel: "requested",
      servedModel: "actual", tokens: 50, priceVersion: "v1" };
    return { changeId, accepted, sequence: 1, observedAt: 420, projectId: "alpha", closedAt: 295,
      sessions: [{ source: "ledger", attemptId: changeId, sessionId: changeId }], billingComplete: true,
      usage: [receipt, receipt, { ...receipt, sequence: 0, amount: 100 }] };
  }
  const good = billed("good", 7, true), failed = billed("failed", 3, false);
  good.usage!.push({ id: "total", source: "ledger", sequence: 1, currency: "USD", amount: 70, basis: "billed" });
  const report = measureOutcomes([good, failed], cohort);
  assert.equal(report.metrics.find(m => m.id === "cost")?.value, 10);
  assert.equal(report.spend.unallocated, 70);
  assert.equal(report.spend.receipts.length, 2);
  assert.equal(report.spend.receipts[0]?.servedModel, "actual");
  good.sessions![0]!.sessionId = "failed";
  const mismatch = measureOutcomes([good, failed], cohort);
  assert.equal(mismatch.metrics.find(m => m.id === "cost")?.value, null);
  assert.equal(mismatch.spend.receipts.length, 0);
});

import { recommendPlacement } from "../src/delivery/outcomes.js";

test("recommendations require comparable current evidence and can only rank workers admitted by policy", () => {
  const constraints = { taskType: "QA", environment: "linux", policyDigest: "b".repeat(64) };
  function result(workerId: string, amount: number): ChangeOutcome {
    return { projectId: "alpha", changeId: workerId, sequence: 2, observedAt: 400, closedAt: 300, accepted: true,
      integratedAt: 200, rework: false, firstAssessment: { passed: true, repaired: false, at: 250 },
      placement: { ...constraints, workerId }, tasks: [{ id: "test", waits: [] }], billingComplete: true,
      sessions: [{ source: "ledger", sessionId: workerId, attemptId: workerId }],
      usage: [{ id: workerId, source: "ledger", currency: "USD", sequence: 1, amount, basis: "billed",
        provider: "host", servedModel: workerId, attemptId: workerId, sessionId: workerId }] };
  }
  const history = [result("cheap", 1), result("abc", 5), result("def", 8)];
  const policy = { ...constraints, eligible: ["abc", "def"], minimum: 1 };
  const report = recommendPlacement(history, cohort, policy);
  assert.equal(report.recommended, "abc");
  assert.doesNotMatch(JSON.stringify(report), /cheap/);
  assert.equal(recommendPlacement(history, cohort, { ...policy, minimum: 2 }).recommended, null);
  assert.equal(recommendPlacement(history, cohort, { ...policy, environment: "mac" }).recommended, null);
});
