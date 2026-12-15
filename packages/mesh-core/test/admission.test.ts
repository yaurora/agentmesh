import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { TeamRun } from "../src/tasks/runs.js";
import { AdmissionBook, assessImpact } from "../src/delivery/admission.js";
import { MemoryHost, startNode } from "./seam.js";

const request = {
  runId: randomUUID(), taskId: "api", peerId: "builder", meshTaskId: "claim1", provider: "codex",
  projectId: "alpha", baseCommit: "a".repeat(40),
};
const next = { ...request, taskId: "client", meshTaskId: "claim2" };

test("a receiving host admits one claim per slot, holds uncertain work across restart and requires confirmed retirement", async t => {
  const { dataDir } = await startNode(t, "tcp", "builder");
  const host = new class extends MemoryHost {
    available = true;
    limits() { return this.available ? { capacity: 1 } : undefined; }
  }();
  const verify = () => host.limits();
  const book = await AdmissionBook.open(dataDir);
  const competing = { ...next, runId: randomUUID() };
  const outcomes = await Promise.allSettled([book.reserve(request, verify), book.reserve(competing, verify)]);
  assert.equal(outcomes[0]?.status, "fulfilled");
  assert.equal(outcomes[1]?.status, "rejected");
  assert.equal(await book.reserve(request, verify), false);
  const restarted = await AdmissionBook.open(dataDir);
  await assert.rejects(restarted.reserve(competing, verify), /capacity/i);
  await assert.rejects(restarted.settle(request.meshTaskId, () => undefined));
  await assert.rejects(restarted.reserve(competing, verify), /capacity/i);
  await restarted.settle(request.meshTaskId, () => ({ terminal: true }));
  host.available = false;
  await assert.rejects(restarted.reserve(competing, verify));
  host.available = true;
  assert.equal(await restarted.reserve(competing, verify), true);
  assert.equal(await restarted.reserve(request, verify), false);
});

test("a run reserves the enforced ceiling across peers and only verified charges free money", async t => {
  const { dataDir } = await startNode(t, "tcp");
  const book = await AdmissionBook.open(dataDir);
  const first = { ...request, maxCostMicrosUSD: 70 };
  const other = { ...next, peerId: "ops", maxCostMicrosUSD: 70 };
  const verify = () => ({ capacity: 2, runBudgetMicrosUSD: 100, enforcedMaxMicrosUSD: 70 });
  await assert.rejects(book.reserve(first, () => ({ capacity: 2 })), /budget/i);
  await assert.rejects(book.reserve(first, () => ({ ...verify(), enforcedMaxMicrosUSD: 71 })), /budget/i);
  await assert.rejects(book.reserve(request, verify), /budget/i);
  assert.equal(await book.reserve(first, verify), true);
  await assert.rejects(book.reserve(other, verify), /budget/i);
  await assert.rejects(book.settle(first.meshTaskId, () => ({ terminal: true, chargedMicrosUSD: 71 })));
  await book.settle(first.meshTaskId, () => ({ terminal: true, chargedMicrosUSD: 30 }));
  const resumed = await AdmissionBook.open(dataDir);
  assert.equal(await resumed.reserve(other, verify), true);
  await resumed.settle(other.meshTaskId, () => ({ terminal: true }));
  const third = { ...other, taskId: "qa", meshTaskId: "claim3", maxCostMicrosUSD: 1 };
  await assert.rejects(resumed.reserve(third, () => ({ ...verify(), enforcedMaxMicrosUSD: 1 })), /budget/i);
  await assert.rejects(resumed.reserve({ ...next, taskId: "other", meshTaskId: "claim4" },
    () => ({ capacity: 2 })), /budget/i);
  assert.equal(resumed.reservations(first.runId).length, 2);
});

test("revision-bound impact reports expose only authorized dependencies and show incomplete project coverage", async t => {
  const { client } = await startNode(t, "tcp");
  await client.refresh();
  const [api, ui] = await new MemoryHost().listProjects();
  const baseCommit = request.baseCommit;
  const run: TeamRun = {
    id: request.runId, owner: "local", workspaceId: null, title: "Auth", lead: "dev", revision: 1,
    members: [{ id: "team", peerId: "builder", role: "Developer" }],
    tasks: [
      { id: "api", projectId: api!.projectId, memberId: "team", title: "Contract", baseCommit, requires: [] },
      { id: "ui", projectId: ui!.projectId, memberId: "team", title: "App", baseCommit, requires: ["api"] },
    ],
  };
  const contract = { projectId: "beta", baseCommit, source: "interface", dependencies: [{ taskId: "ui", requires: "api" }] };
  const manifest = { projectId: "alpha", baseCommit, source: "manifest", dependencies: [] };
  const stale = { ...manifest, baseCommit: "b".repeat(40) };
  assert.deepEqual(assessImpact(run, [contract, stale]), {
    gaps: ["alpha"], dependencies: [{ taskId: "ui", requires: "api", source: "interface" }],
  });
  const restricted = { ...manifest, dependencies: [{ taskId: "api", requires: "secret" }] };
  const incomplete = assessImpact(run, [contract, restricted, { ...manifest, projectId: "hidden" }]);
  assert.deepEqual(incomplete.gaps, ["alpha"]);
  assert.doesNotMatch(JSON.stringify(incomplete), /secret|hidden/);
  assert.deepEqual(assessImpact(run, [contract, manifest]).gaps, []);
  run.tasks[1]!.requires = [];
  assert.throws(() => assessImpact(run, [contract, manifest]), /prerequisite/);
});
