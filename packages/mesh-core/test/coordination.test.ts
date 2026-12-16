import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MeshTaskStore, startInspectionBridge, TaskCoordinator } from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

const base = "a".repeat(40);
const coordination = {
  authority: "registry",
  projects: [
    { peerId: "left", projectId: "alpha", repositoryId: "checkout" },
    { peerId: "right", projectId: "beta", repositoryId: "checkout" },
  ],
};

async function network(t: TestContext, secondRepository = "checkout", scheduledCapacity = 4) {
  async function peer(id: string) {
    const node = await startNode(t, "tcp", id);
    const { dataDir, client } = node;
    await client.refresh();
    const host = new MemoryHost();
    const config = { client, host, store: await MeshTaskStore.open(dataDir),
      coordination: { ...coordination, projects: coordination.projects.map(p =>
        p.peerId === "right" ? { ...p, repositoryId: secondRepository } : p) }, scheduledCapacity, serviceName: "paseo", allowedProjectIds: ["alpha", "beta"] };
    const tasks = new TaskCoordinator(config);
    const bridge = await startInspectionBridge({ ...config, tasks, dataDir, port: 0 });
    t.after(async () => { tasks.stop(); await bridge.close(); });
    return { id, tasks, node, host, config,
      target: { port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8") } };
  }
  const all = await Promise.all(["registry", "one", "two", "left", "right"].map(peer));
  for (const a of all) for (const b of all) a.node.targets.set("/mesh/" + b.id + "/mcp/paseo", b.target);
  const [registry, one, two, left, right] = all as [typeof all[number], typeof all[number], typeof all[number], typeof all[number], typeof all[number]];
  const dispatch = (lead: typeof one, worker: typeof left, key: string, writes: string[], contracts: string[] = []) => {
    const request = { peerId: worker.id, projectId: worker === left ? "alpha" : "beta",
      title: "Change", prompt: "Implement", idempotencyKey: key, writes, contracts,
      createWorktree: { action: "branch-off" as const, baseBranch: base } };
    return lead.tasks.spawn("session-" + lead.id, request);
  };
  return { registry, one, two, left, right, dispatch };
}

test("independent sessions racing on different clones admit one writer and allow unrelated work", async t => {
  const { registry, one, two, left, right, dispatch } = await network(t);
  const race = await Promise.allSettled([
    dispatch(one, left, "a", ["src/auth"]),
    dispatch(two, right, "b", ["src/auth/login.ts"]),
  ]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(left.host.created.length + right.host.created.length, 1);
  await dispatch(one, right, "c", ["src/author"]);
  assert.equal(left.host.spawns.length + right.host.spawns.length, 2);
  const related = registry.tasks.coordination().filter(r => r.state === "active");
  assert.deepEqual(related[0]?.related, [related[1]?.attempt]);
  assert.doesNotMatch(JSON.stringify(related), /goalDigest|requestDigest|Implement/);
});

test("changed scope cannot reuse a successful request and failed admission leaves unrelated resources free", async t => {
  const { one, two, left, right, dispatch } = await network(t);
  await dispatch(one, left, "first", ["auth"], ["migration:checkout"]);
  await assert.rejects(dispatch(one, left, "first", ["billing"]));
  await assert.rejects(dispatch(two, right, "other", ["ui"], ["environment:qa", "migration:checkout"]));
  await dispatch(two, right, "independent", ["ui"], ["environment:qa"]);
  await assert.rejects(dispatch(one, left, "wildcard", []));
  await assert.rejects(dispatch(one, left, "escape", ["src/../api"]));
  assert.equal(left.host.created.length, 1);
  assert.equal(right.host.created.length, 1);
});

test("waiting work survives a restart, and neither cancellation nor a stale review transfers ownership", async t => {
  const { one, two, left, right, registry, dispatch } = await network(t);
  const first = await dispatch(one, left, "first", ["auth"]);
  await assert.rejects(dispatch(two, right, "second", ["auth"]), { code: "WORK_CONFLICT" });
  const reopened = await MeshTaskStore.open(registry.node.dataDir);
  const owner = new TaskCoordinator({ ...registry.config, store: reopened });
  const [held, waiting] = owner.coordination();
  assert.equal(held?.state, "active");
  assert.equal(waiting?.state, "blocked");
  assert.equal(waiting?.blockedBy[0], first.meshTaskId);
  await registry.tasks.decideWork({ attempt: waiting!.attempt, version: waiting!.version, action: "queue" });
  await one.tasks.cancel(first.meshTaskId);
  await left.tasks.reconcile();
  assert.equal(registry.tasks.coordination()[0]?.state, "active");
  await assert.rejects(registry.tasks.decideWork({ attempt: held!.attempt, version: held!.version, action: "release", base }));
  left.host.dead = true;
  await left.tasks.reconcile();
  const stopped = registry.tasks.coordination()[0]!;
  assert.equal(stopped.state, "stopped");
  await assert.rejects(registry.tasks.decideWork({ attempt: held!.attempt, version: held!.version, action: "release", base }));
  await registry.tasks.decideWork({ attempt: stopped.attempt, version: stopped.version, action: "release", base });
  await dispatch(two, right, "reviewed", ["auth"]);
  await assert.rejects(one.tasks.send(first.meshTaskId, "stale", "queue"));
  assert.equal(left.host.prompts.length, 0);
});

test("a refused base releases the unused hold and a missing authority cannot be bypassed", async t => {
  const { registry, one, left, right, dispatch } = await network(t);
  await assert.rejects(one.tasks.spawn("session", { peerId: "left", projectId: "alpha", title: "Test", prompt: "Check",
    createWorktree: { action: "branch-off", baseBranch: "b".repeat(40) }, writes: ["auth"] }));
  assert.equal(registry.tasks.coordination()[0]?.state, "unused");
  await dispatch(one, right, "next", ["auth"]);
  left.node.faults.set("/mesh/registry/mcp/paseo", { status: 403 });
  await assert.rejects(dispatch(one, left, "denied", ["other"]));
  assert.equal(left.host.spawns.length, 0);
  assert.equal(left.host.created.length, 1);
});

import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";

test("an external rename outside the approved scope holds the writer and preserves both paths", async t => {
  const { one, left, registry, two, right, dispatch } = await network(t);
  const cwd = join(left.node.dataDir, "checkout");
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["-C",cwd,...args])).stdout.trim();
  await promisify(execFile)("git",["init","--template=","-q",cwd]);
  await writeFile(join(cwd,"auth"),"existing work");
  await git("add","auth");
  await git("-c","user.name=Test","-c","user.email=test@example.org","commit","-qm","base");
  const sha = await git("rev-parse","HEAD");
  left.host.verifyBase = async (_, commit) => commit === sha;
  left.host.worktreePaths.push(cwd);
  const task = await one.tasks.spawn("session", { peerId: "left", projectId: "alpha", title: "Test", prompt: "Check",
    createWorktree: { action: "branch-off", baseBranch: sha }, writes: ["auth"] });
  await git("mv", "auth", "billing");
  await left.tasks.reconcile();
  assert.equal(registry.tasks.coordination()[0]?.state, "drift");
  await assert.rejects(dispatch(two, right, "billing", ["billing"]), { code: "WORK_CONFLICT" });
  await assert.rejects(one.tasks.send(task.meshTaskId, "continue", "queue"));
  await left.tasks.settle("agent-1", "completed", "Done");
  await t.waitFor(() => assert.equal(one.tasks.store.get(task.meshTaskId)?.state, "failed"));
  left.host.dead = true;
  await left.tasks.reconcile();
  await assert.rejects(dispatch(two, right, "billing-again", ["billing"]), { code: "WORK_CONFLICT" });
  assert.equal(await readFile(join(cwd,"billing"),"utf8"),"existing work");
  assert.equal(await git("status","--short"),"R  auth -> billing");
});

test("the lead verifies the destination mapping before dispatch and scheduled plans compete across runs", async t => {
  const { registry, one, two, left, right, dispatch } = await network(t);
  const untrusted = new TaskCoordinator({ ...one.config, coordination: { ...coordination,
    projects: [{ peerId: "left", projectId: "alpha", repositoryId: "wrong" }] } });
  await assert.rejects(untrusted.spawn("caller", { peerId: "left", projectId: "alpha", title: "Test",
    prompt: "Check", createWorktree: { action: "branch-off", baseBranch: base } }));
  assert.equal(left.host.created.length, 0);
  async function schedule(lead: typeof one, worker: typeof left) {
    lead.node.catalog.mcp.push({ peer_id: worker.id, srv_name: "paseo" });
    await lead.node.client.refresh();
    const plan = await lead.tasks.plan("lead", {
      title: "Fix", schedule: { source: "issue", digest: "a".repeat(64), maxParallel: 1,
        requirements: [{ id: "api", text: "Fix", criteria: ["works"] }] },
      members: [{ id: "dev", role: "Dev", peerId: worker.id, provider: "model" }],
      tasks: [{ id: "work", memberId: "dev", projectId: worker === left ? "alpha" : "beta",
        title: "Change", writes: ["api"], contracts: ["contract:checkout"], baseCommit: base, requires: [], criteria: ["works"] }],
    }, null);
    await lead.tasks.reviewPlan(plan.id, 1, "approve");
    return lead.tasks.release(plan.id, 2);
  }
  const results = (await Promise.all([schedule(one, left), schedule(two, right)])).flat();
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal([one,two].filter(lead => lead.tasks.teams()[0]?.tasks[0]?.state === "blocked").length, 1);
  await assert.rejects(dispatch(one, left, "third", ["api"]));
  assert.equal(registry.tasks.coordination().filter(row => row.state === "blocked").length, 2);
  assert.equal(left.host.created.length + right.host.created.length, 1);
});

test("standalone writers use the host capacity and return only confirmed unused reservations", async t => {
  const { one, left, registry, dispatch } = await network(t, "checkout", 1);
  await dispatch(one, left, "first", ["src/api"]);
  await assert.rejects(dispatch(one, left, "second", ["src/mobile"]));
  assert.equal(left.host.created.length, 1);
  assert.deepEqual(registry.tasks.coordination().map(row => row.state), ["active", "unused"]);
});

test("global environment and deployment targets serialize distinct repositories", async t => {
  const { one, two, left, right, registry, dispatch } = await network(t, "other");
  await dispatch(one, left, "api", [], ["deployment:staging", "environment:qa"]);
  await assert.rejects(dispatch(two, right, "web", [], ["deployment:staging"]), { code: "WORK_CONFLICT" });
  await assert.rejects(dispatch(two, right, "qa", [], ["environment:qa"]), { code: "WORK_CONFLICT" });
  await dispatch(two, right, "disjoint", [], ["environment:other"]);
  assert.equal(right.host.created.length, 1);
});

test("a queued cross-repository consumer needs the approved producer receipt and a fresh decision", async t => {
  const { one, two, left, right, registry, dispatch } = await network(t, "ui");
  const owner = await dispatch(one, left, "producer", ["api"], ["contract:auth"]);
  const consume = (idempotencyKey: string, workReceipts: string[]) => two.tasks.spawn("consumer", {
    peerId: right.id, projectId: "beta", title: "Handle auth", prompt: "Implement", idempotencyKey,
    writes: ["client"], contracts: ["contract:auth"], createWorktree: { action: "branch-off", baseBranch: base }, workReceipts,
  });
  await assert.rejects(consume("pending", []));
  const pending = registry.tasks.coordination()[1]!;
  const proposal = await registry.tasks.decideWork({ action: "queue", attempt: pending.attempt, version: pending.version });
  await assert.rejects(consume("early", [proposal.version]));
  await one.tasks.cancel(owner.meshTaskId);
  left.host.dead = true;
  await left.tasks.reconcile();
  const stopped = registry.tasks.coordination()[0]!;
  const accepted = await registry.tasks.decideWork({ action: "release", attempt: stopped.attempt, version: stopped.version, base });
  await assert.rejects(consume("stale", [pending.version, accepted.version]));
  await assert.rejects(consume("no-input", [proposal.version]));
  await consume("approved", [proposal.version, accepted.version]);
  assert.equal(right.host.created.length, 1);
  assert.equal(right.host.spawns.length, 1);
});

test("authority operators see a matching title during plan review without reserving the preview", async t => {
  const { one, left, registry, dispatch } = await network(t);
  await dispatch(one, left, "first", ["api"]);
  await registry.tasks.plan("lead", { title: "New plan", members: [{ id: "dev", role: "Dev", peerId: "left" }],
    tasks: [{ id: "work", memberId: "dev", projectId: "alpha", title: "change", writes: ["other"],
      baseCommit: base, requires: [] }] }, null);
  assert.equal(registry.tasks.teams()[0]?.tasks[0]?.similarGoal, true);
  assert.equal(registry.tasks.coordination().length, 1);
  assert.equal(left.host.spawns.length, 1);
});

test("a lost standalone launch reply preserves one reservation after a restart", async t => {
  const { one, left, registry, dispatch } = await network(t);
  left.host.loseSpawnReply = true;
  await assert.rejects(dispatch(one, left, "uncertain", ["api"]));
  left.host.loseSpawnReply = false;
  const resumed = new TaskCoordinator({ ...one.config, store: await MeshTaskStore.open(one.node.dataDir) });
  await assert.rejects(dispatch({ ...one, tasks: resumed }, left, "uncertain", ["api"]));
  assert.equal(left.host.created.length, 1);
  assert.equal(left.host.spawns.length, 1);
  assert.deepEqual(registry.tasks.coordination().map(row => row.state), ["active"]);
});
