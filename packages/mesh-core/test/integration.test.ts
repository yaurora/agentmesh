import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { integrateChanges } from "../src/delivery/integration.js";
import { MemoryHost, startNode } from "./seam.js";
import { MeshTaskStore, TaskCoordinator } from "../src/index.js";

async function repository(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "mesh-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", "-c", "user.email=test@example.org", "-c", "user.name=test", ...args], { cwd: dir })).stdout.trim();
  async function commit(file: string, value: string) {
    await writeFile(join(dir, file), value);
    await git("add", file);
    await git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  }
  await git("init", "-q", "-b", "main");
  const base = await commit("api", "v1");
  const first = await commit("api", "v2");
  await git("switch", "-qc", "second", base);
  const other = await commit("api", "different");
  await git("switch", "-qc", "third", base);
  const client = await commit("ui", "v2");
  await writeFile(join(dir, "api"), "dirty");
  const task = { projectId: "app", base, head: first, taskId: "api", requires: [] as string[], paths: ["api"],
    current: true, verified: true, exportAllowed: true };
  const tasks = [task, { ...task, taskId: "client", head: other, requires: ["api"] }];
  const host = Object.assign(new MemoryHost(), {
    async listProjects() { return [{ projectId: "app", rootPath: dir, name: "app" }]; },
    async approvedChanges() { return tasks; },
  });
  return { dir, git, host, tasks, client, base };
}

test("concurrent writes stop integration with contributing tasks and leave the source checkout alone", async t => {
  const { dir, git, client, host } = await repository(t);
  await assert.rejects(integrateChanges(host, "run"), /conflict.*api.*client/i);
  assert.equal(await git("rev-parse", "HEAD"), client);
  assert.equal(await readFile(join(dir, "api"), "utf8"), "dirty");
  assert.equal((await git("worktree", "list", "--porcelain")).match(/^worktree /gm)?.length, 1);
});

test("integration checks the declared writes and returns an ordered combined candidate for QA", async t => {
  const { git, host, tasks, client } = await repository(t);
  tasks.reverse();
  tasks[0]!.head = client;
  await assert.rejects(integrateChanges(host, "run"), /undeclared write/i);
  tasks[0]!.paths = ["ui"];
  const result = await integrateChanges(host, "run");
  assert.deepEqual(result.orderedTaskIds, ["api", "client"]);
  const head = result.repositories[0]!.head;
  assert.equal(await git("show", head + ":api"), "v2");
  assert.equal(await git("show", head + ":ui"), "v2");
  tasks[0]!.requires = ["other"];
  await assert.rejects(integrateChanges(host, "run"), /prerequisite/);
  tasks[0]!.requires = ["api"];
  tasks[0]!.base = client;
  await assert.rejects(integrateChanges(host, "run"), /bases differ/);
  tasks[0]!.base = tasks[1]!.base;
  tasks[0]!.projectId = "attacker";
  await assert.rejects(integrateChanges(host, "run"), /mapping/);
});

test("integration withholds a clean candidate if approvals changed while the trees were combined", async t => {
  const { host, tasks, client, dir } = await repository(t);
  tasks[1]!.head = client;
  tasks[1]!.paths = ["ui"];
  let current = true;
  host.approvedChanges = async () => {
    const snapshot = tasks.map(row => ({ ...row, current }));
    current = false;
    return snapshot;
  };
  await assert.rejects(integrateChanges(host, "run"), /changed/i);
  assert.equal(await readFile(join(dir, "api"), "utf8"), "dirty");
});

test("a persisted Repository Delivery plan stays inspectable and cancelable but cannot restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-retired-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = new MemoryHost();
  const { client } = await startNode(t, "tcp", "lead");
  await client.refresh();
  const open = async () => new TaskCoordinator({ client, host, store: await MeshTaskStore.open(dir),
    allowedProjectIds: ["app"], serviceName: "paseo" });
  const tasks = await open();
  const run = await tasks.plan("owner", { title: "Historical", members: [{ id: "dev", role: "Dev", peerId: "remote" }],
    tasks: [{ id: "app", title: "Check", memberId: "dev", projectId: "app", criteria: ["Check"], requires: [] }] }, null);
  const file = join(dir, "runs.json");
  const [old] = JSON.parse(await readFile(file, "utf8"));
  old.members[0].provider = "codex";
  old.tasks[0].baseCommit = "c".repeat(40);
  old.schedule = { source: "Delivery · Core", digest: "a".repeat(64), maxParallel: 1,
    requirements: [{ id: "r1", text: "Check", criteria: ["Check"] }],
    delivery: { fingerprint: "b".repeat(64), teamId: "core", revision: "1" } };
  await writeFile(file, JSON.stringify([old]));
  const reopened = await open();
  assert.equal(reopened.teams()[0]?.id, run.id);
  await assert.rejects(reopened.reviewPlan(run.id, old.revision, "approve"), /was removed/);
  await assert.rejects(reopened.release(run.id, old.revision), /was removed/);
  assert.equal(await reopened.cancelPlan(run.id, old.revision), true);
});

test("a pending operation in a legacy journal still fences dependent work after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-effects-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = new MemoryHost();
  const { client } = await startNode(t, "tcp", "lead");
  await client.refresh();
  const open = async () => new TaskCoordinator({ client, host, store: await MeshTaskStore.open(dir),
    allowedProjectIds: ["app", "qa", "docs"], serviceName: "paseo" });
  const tasks = await open();
  const run = await tasks.plan("owner", { title: "Ship", members: [{ id: "dev", role: "Dev", peerId: "remote" }],
    tasks: ["app", "qa", "docs"].map(id => ({ id, title: id, memberId: "dev", projectId: id,
      criteria: ["Review " + id], requires: id === "qa" ? ["app"] : [] })) }, null);
  const digest = "a".repeat(64);
  const row = { operationId: digest, runId: run.id, actionId: "push", projectId: "app", candidateDigest: digest,
    operatorId: "operator", kind: "push", actionDigest: digest, approvalDigest: digest, approvedAt: 1 };
  await writeFile(join(dir, "releases.json"), JSON.stringify([row]));
  const reopened = await open();
  assert.equal(reopened.pendingEffect(run.id, "app")?.operationId, digest);
  assert.equal(reopened.pendingEffect(run.id, "qa")?.owner, "operator");
  assert.equal(reopened.pendingEffect(run.id, "docs"), undefined);
  const now = new Date().toISOString();
  await reopened.store.put({ meshTaskId: "downstream", direction: "outbound", protocol: "mcp", projectId: "qa",
    callerAgentId: "owner", callerPeerId: "lead", calleePeerId: "remote", calleeServiceName: "paseo",
    assignment: { runId: run.id, taskId: "qa", revision: 1 }, lastSeq: 1, state: "input_required",
    pendingPermission: { permissionId: "write", kind: "tool", toolName: "push" }, createdAt: now, updatedAt: now });
  await assert.rejects(reopened.send("downstream", "Retry", "queue"), /original operation/);
  await assert.rejects(reopened.respondPermission({ meshTaskId: "downstream", permissionId: "write", decision: "allow" }),
    /original operation/);
  await writeFile(join(dir, "releases.json"), JSON.stringify([{ ...row,
    receipt: { operationId: digest, id: "receipt", status: "accepted" } }]));
  assert.equal((await open()).pendingEffect(run.id, "qa"), undefined);
});

test("reviewed parallel commits yield one exact consumer base and result until an input changes", async t => {
  const { dir, host, tasks: changes, client: ui, base, git } = await repository(t);
  const { client } = await startNode(t, "tcp", "lead");
  await client.refresh();
  const open = async () => new TaskCoordinator({ client, host, store: await MeshTaskStore.open(dir),
    allowedProjectIds: ["app"], serviceName: "paseo" });
  const tasks = await open();
  const members = ["api", "client", "qa"].map(id => ({ id, peerId: id, provider: "model", role: id }));
  const run = await tasks.plan("owner", { title: "Protect checkout", members,
    schedule: { source: "Issue", digest: "e".repeat(64), maxParallel: 2,
      requirements: members.map(m => ({ id: m.id, text: m.id, criteria: [m.id] })) },
    tasks: members.map(m => ({ id: m.id, title: m.id, memberId: m.id, projectId: "app", baseCommit: base,
      writes: [m.id === "client" ? "ui" : m.id], requires: m.id === "qa" ? ["api", "client"] : [], criteria: [m.id] })) }, null);
  await tasks.reviewPlan(run.id, 1, "approve");
  const now = new Date().toISOString();
  async function complete(id: string, head: string) {
    await tasks.store.put({ direction: "outbound", protocol: "mcp", projectId: "app", meshTaskId: id,
      callerPeerId: "lead", callerAgentId: "owner", calleePeerId: id, calleeServiceName: "paseo", remoteAgentId: "agent",
      assignment: { runId: run.id, taskId: id, revision: 2 }, git: { headSha: head, dirty: false }, state: "completed",
      lastSeq: 1, createdAt: now, updatedAt: now });
    await tasks.acceptOutput(run.id, id, id, head);
  }
  await complete("api", changes[0]!.head);
  await complete("client", ui);
  const review = tasks.teams()[0]!;
  assert.equal(review.tasks[2]?.state, "blocked");
  const selected = review.combinations[0]!;
  await assert.rejects(tasks.combine(run.id, 2, "0".repeat(64)));
  const head = await tasks.combine(run.id, 2, selected.digest);
  assert.equal(await git("show", head + ":api"), "v2");
  assert.equal(await git("show", head + ":ui"), "v2");
  assert.equal(tasks.teams()[0]?.tasks[2]?.dispatchBase, head);
  await complete("qa", head);
  const reloaded = await open();
  assert.equal(reloaded.teams()[0]?.combinations[0]?.head, head);
  await reloaded.store.put({ ...reloaded.store.get("api")!, git: { headSha: base, dirty: false } });
  assert.equal(reloaded.teams()[0]?.combinations.length, 0);
  assert.equal(reloaded.acceptedOutput(run.id, "qa"), undefined);
  assert.equal(reloaded.acceptedOutput(run.id, "client"), ui);
});
