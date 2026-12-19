import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MeshTaskStore, MeshError, type MeshTaskRecord } from "../src/index.js";
import { startNode } from "./seam.js";

test("both directions survive concurrent durable commits and host reload", async t => {
  const { dataDir } = await startNode(t, "tcp");
  const store = await MeshTaskStore.open(dataDir);
  const records: MeshTaskRecord[] = ["caller", "callee"].map((id, i) => ({
    meshTaskId: id, protocol: "mcp", direction: i ? "inbound" : "outbound", state: "submitted",
    projectId: "alpha", callerPeerId: "a", calleePeerId: "b", calleeServiceName: "paseo", lastSeq: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }));
  await Promise.all(records.map(row => store.put(row)));
  assert.deepEqual((await MeshTaskStore.open(dataDir)).list(), records);
});

import { startInspectionBridge } from "../src/index.js";
import { MemoryHost } from "./seam.js";

test("outbound MCP crosses the authenticated proxy route and never retries a policy denial", async t => {
  const node = await startNode(t, "tcp");
  const { dataDir, client } = node;
  await client.refresh();
  const bridge = await startInspectionBridge({ client, dataDir, host: new MemoryHost(), port: 0, allowedProjectIds: ["alpha"] });
  t.after(() => bridge.close());
  const route = "/mesh/peer/mcp/paseo";
  node.targets.set(route, { port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8") });
  const call = () => client.callMcp("peer", "paseo", "mesh_list_projects", {});
  assert.deepEqual(await call(), { projects: [{ projectId: "alpha", name: "alpha" }] });
  node.faults.set(route, { status: 403 });
  await assert.rejects(call(), { code: "FORBIDDEN" });
  assert.equal(node.requests.filter(path => path === route).length, 4);
});

import { TaskCoordinator } from "../src/index.js";

async function taskPair(t: TestContext, portable = false, coordinated = false) {
  async function peer(id: string) {
    const node = await startNode(t, "tcp", id);
    const { dataDir, client } = node;
    await client.refresh();
    const host = new MemoryHost();
    const store = await MeshTaskStore.open(dataDir);
    const config = { host, store, client,
      coordination: coordinated ? { authority: "a", projects: [
        { peerId: "b", projectId: "alpha", repositoryId: "example" }] } : undefined, allowedProjectIds: ["alpha"], serviceName: "paseo",
      recovery: portable ? [{ peerId: id === "a" ? "b" : "a", projectId: "alpha", repositoryId: "example", mode: "portable" as const }] : [] };
    const tasks = new TaskCoordinator(config);
    const bridge = await startInspectionBridge({ ...config, tasks, dataDir, port: 0 });
    t.after(async () => { tasks.stop(); await bridge.close(); });
    return { node, host, store, config, tasks, target: { port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8") } };
  }
  const a = await peer("a");
  const b = await peer("b");
  a.node.targets.set("/mesh/b/mcp/paseo", b.target);
  b.node.targets.set("/mesh/a/mcp/paseo", a.target);
  return { a, b, peer };
}

const spawn = {
  peerId: "b", projectId: "alpha", prompt: "Test", title: "Task", idempotencyKey: "test-key",
  createWorktree: { action: "branch-off" as const, branchName: "feature" },
};

test("remote worktree and spawn are idempotent, scoped and durably correlated", async t => {
  const { a, b } = await taskPair(t);
  const handle = await a.tasks.spawn("caller", spawn);
  assert.deepEqual(handle, {
    meshTaskId: handle.meshTaskId, remoteTaskId: handle.meshTaskId, peerId: "b",
    protocol: "mcp", remoteAgentId: "agent-1", remoteWorkspaceId: "worktree-1",
  });
  assert.deepEqual(await a.tasks.spawn("caller", spawn), handle);
  assert.equal(b.host.spawns.length, 1);
  const restored = await MeshTaskStore.open(b.node.dataDir);
  assert.equal(restored.get(handle.meshTaskId)?.localAgentId, "agent-1");
  await assert.rejects(a.tasks.spawn("caller", { ...spawn, projectId: "private", idempotencyKey: "bad" }), { code: "FORBIDDEN" });
  assert.equal(b.host.spawns.length, 1);
});

test("completion wakes only the caller once despite retries, duplicates and forged updates", async t => {
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  const update = { meshTaskId, state: "completed", lastSummary: "done", seq: 1 };
  await assert.rejects(a.tasks.receive("spoof", "mesh_deliver_callback", update), { code: "FORBIDDEN" });
  b.node.faults.set("/mesh/a/mcp/paseo", { status: 503 });
  await b.tasks.settle("agent-1", "completed", "done");
  await t.waitFor(() => assert.ok(b.node.requests.includes("/mesh/a/mcp/paseo")));
  b.node.faults.clear();
  await t.waitFor(() => assert.deepEqual(a.host.wakeups, [["caller", "done"]]), { timeout: 3000 });
  await a.tasks.receive("b", "mesh_deliver_callback", update);
  await a.tasks.receive("b", "mesh_deliver_callback", { ...update, seq: 0, state: "working" });
  assert.equal(a.host.wakeups.length, 1);
  assert.equal((await MeshTaskStore.open(a.node.dataDir)).get(meshTaskId)?.state, "completed");
});

test("follow-up, activity, cancellation and restart reconciliation remain scoped to the original task", async t => {
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  for (const behavior of ["queue", "steer", "interrupt"] as const) {
    await a.tasks.send(meshTaskId, "again", behavior);
    assert.deepEqual(b.host.prompts.at(-1), ["agent-1", "again", behavior]);
  }
  const result = await a.tasks.status(meshTaskId);
  assert.deepEqual(result.entries, ["activity"]);
  assert.equal(result.task.git?.branch, "main");
  b.host.stopFails = true;
  await assert.rejects(a.tasks.cancel(meshTaskId));
  assert.equal(b.store.get(meshTaskId)?.state, "working");
  b.host.stopFails = false;
  await a.tasks.cancel(meshTaskId);
  assert.equal(b.store.get(meshTaskId)?.state, "canceled");
  assert.deepEqual(b.host.stopped, [["agent-1", false]]);
  await t.waitFor(() => assert.equal(a.host.wakeups.length, 1));
  const next = await a.tasks.spawn("caller", { ...spawn, idempotencyKey: "next" });
  b.node.faults.set("/mesh/a/mcp/paseo", { status: 503 });
  b.tasks.stop();
  b.host.dead = true;
  const restarted = new TaskCoordinator({ ...b.config, store: await MeshTaskStore.open(b.node.dataDir) });
  t.after(() => restarted.stop());
  await restarted.reconcile();
  assert.equal(restarted.store.get(next.meshTaskId)?.state, "failed");
  assert.equal(b.host.spawns.length, 2);
});

test("caller wakes once by polling when completion was missed", async t => {
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  b.node.faults.set("/mesh/a/mcp/paseo", { status: 503 });
  // Simulate sleep spanning several poll intervals, without waiting on wall time.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(180_000);
  await b.tasks.settle("agent-1", "completed", "missed");
  for (const status of [401, 403]) {
    a.node.faults.set("/mesh/b/mcp/paseo", { status });
    await a.tasks.reconcile();
    assert.equal(a.host.wakeups.length, 0);
    assert.equal(a.store.get(meshTaskId)?.state, "working");
  }
  a.node.faults.clear();
  await a.tasks.reconcile();
  await a.tasks.reconcile();
  assert.deepEqual(a.host.wakeups, [["caller", "missed"]]);
});

test("task credentials are scoped and revoked, and a failed mint or readiness probe prevents dispatch", async t => {
  const { a, b } = await taskPair(t);
  const path = "/mesh/b/mcp/paseo";
  a.node.faults.set("/oauth/token", { status: 403 });
  await assert.rejects(a.tasks.spawn("caller", spawn), { code: "FORBIDDEN" });
  assert.ok(!a.node.requests.includes(path));
  assert.equal(a.store.list()[0]?.state, "failed");
  a.node.faults.delete("/oauth/token");
  a.node.faults.set("/readyz", { status: 503 });
  await assert.rejects(a.tasks.spawn("caller", spawn), { code: "UNREADY" });
  assert.equal(b.host.spawns.length, 0);
  a.node.faults.delete("/readyz");
  await a.tasks.spawn("caller", spawn);
  assert.equal(a.node.requests.filter(p => p === "/oauth/revoke").length, 2);
  assert.deepEqual([...new Set(a.node.scoped)], ["mesh_create_workspace", "mesh_spawn_agent"]);
  assert.equal(a.node.grants.size, 0);
  assert.equal(b.host.spawns.length, 1);
  a.node.faults.set(path, { status: 401 });
  await assert.rejects(a.tasks.spawn("caller", { ...spawn, idempotencyKey: "new" }), { code: "UNAUTHORIZED" });
  assert.equal(a.node.requests.filter(p => p === "/oauth/revoke").length, 3);
});
test("permission decisions require the original peer and pending permission ID exactly once", async t => {
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  for (const kind of ["tool", "plan", "question", "mode", "other"] as const) {
    const pending = { permissionId: kind, kind, toolName: "test", title: "Proceed?", description: "Inspect" };
    await b.tasks.permission("agent-1", pending);
    await t.waitFor(() => assert.deepEqual(a.store.get(meshTaskId)?.pendingPermission, pending));
    const resolution = { meshTaskId, permissionId: kind, decision: "deny" as const, reason: "skip" };
    await assert.rejects(b.tasks.receive("other", "mesh_respond_permission", resolution), { code: "FORBIDDEN" });
    await assert.rejects(a.tasks.respondPermission({ ...resolution, permissionId: "wrong" }), { code: "FORBIDDEN" });
    await a.tasks.respondPermission(resolution);
    await b.tasks.resolved("agent-1", kind);
    assert.equal(a.store.get(meshTaskId)?.state, "working");
    assert.equal(b.store.get(meshTaskId)?.pendingPermission, undefined);
    await assert.rejects(a.tasks.respondPermission(resolution), { code: "FORBIDDEN" });
    assert.deepEqual(b.host.decisions.at(-1), ["agent-1", kind, "deny", "skip"]);
  }
  assert.equal(b.host.decisions.length, 5);
});

test("spawn and permission audit events omit prompts, permission payloads and raw credentials", async t => {
  const log = t.mock.method(console, "info", () => {});
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", { ...spawn, prompt: "Bearer secret" });
  await b.tasks.permission("agent-1", { kind: "tool", toolName: "api-token", permissionId: "secret" });
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.state, "input_required"));
  await a.tasks.respondPermission({ meshTaskId, permissionId: "secret", decision: "deny", reason: "Biscuit credential" });
  await b.tasks.resolved("agent-1", "secret");
  const entries = log.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(entries.map(entry => entry.outcome), ["spawn.created", "permission.deny"]);
  for (const entry of entries) {
    assert.ok(Number.isFinite(Date.parse(entry.timestamp)));
    assert.deepEqual(entry, { timestamp: entry.timestamp, callerPeerId: "a", meshTaskId, projectId: "alpha", outcome: entry.outcome });
  }
});

test("settings changes revoke callbacks for an old project or local peer", async t => {
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  b.tasks.stop();
  for (const config of [{ allowedProjectIds: [] }, { client: a.node.client }]) {
    const next = new TaskCoordinator({ ...b.config, ...config });
    await next.permission("agent-1", { kind: "tool", permissionId: "p", toolName: "private" });
    await next.settle("agent-1", "completed", "private");
    await next.reconcile();
    next.stop();
    assert.equal(b.store.get(meshTaskId)?.state, "working");
    assert.equal(b.store.get(meshTaskId)?.pendingPermission, undefined);
    assert.equal(b.store.get(meshTaskId)?.git, undefined);
  }
  assert.equal(a.host.wakeups.length, 0);
});

test("pre-dispatch rejection and unconfirmed peer binding never leave a task active", async t => {
  const { a, b } = await taskPair(t);
  const token = { issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit",
    token_type: "Bearer", expires_in: 180, access_token: "c2VjcmV0" };
  a.node.faults.set("/oauth/revoke", { status: 200 });
  for (const fault of [
    { status: 400 }, { status: 503 }, { status: 200, body: token },
    { status: 200, body: { ...token, target_peer_id: "another" } },
  ]) {
    a.node.faults.set("/oauth/token", fault);
    await assert.rejects(a.tasks.spawn("caller", spawn));
    assert.equal(a.store.list()[0]?.state, "failed");
    const count = a.node.requests.length;
    await a.tasks.reconcile();
    assert.equal(a.node.requests.length, count);
  }
  assert.equal(b.host.spawns.length, 0);
  assert.ok(!a.node.requests.includes("/mesh/b/mcp/paseo"));
  assert.equal(a.node.requests.filter(path => path === "/oauth/revoke").length, 2);
  a.node.faults.clear();
  await a.tasks.spawn("caller", spawn);
  assert.deepEqual(a.store.list().map(task => task.state), ["working"]);
});

test("team dispatch binds the confirmed provider, protects dependencies and reconciles reported progress", async t => {
  const { a, b } = await taskPair(t);
  const run = await a.tasks.plan("lead", {
    title: "Release", members: [{ id: "worker", role: "Build", peerId: "b", provider: "model" },
      { id: "qa", role: "QA", peerId: "b", provider: "unavailable" }],
    tasks: [
      { id: "compile", memberId: "worker", title: "Compile", projectId: "alpha", requires: [] },
      { id: "verify", memberId: "qa", title: "Verify", projectId: "alpha", requires: ["compile"] },
    ],
  }, "here");
  const dispatch = (caller: string, taskId: string) => a.tasks.spawn(caller, {
    ...spawn, assignment: { runId: run.id, taskId, revision: 1 },
  }, "here");
  await assert.rejects(dispatch("other", "compile"), { code: "FORBIDDEN" });
  await assert.rejects(dispatch("lead", "verify"), { code: "FORBIDDEN" });
  const [one,two] = await Promise.all([dispatch("lead", "compile"),dispatch("lead", "compile")]);
  assert.equal(one.meshTaskId, two.meshTaskId);
  const current = () => a.tasks.teams()[0]!;
  assert.equal(current().tasks[0]!.confirmedProvider, "model");
  assert.equal(current().tasks[0]!.agentId, "agent-1");
  await b.tasks.progress("agent-1", { phase: "Compiling", milestones: [{ id: "build", done: true }] });
  await t.waitFor(() => assert.equal(current().tasks[0]!.progress?.phase, "Compiling"));
  assert.equal(current().completed, 0);
  await b.tasks.settle("agent-1", "completed", "OK");
  await t.waitFor(() => assert.equal(current().completed, 1));
  assert.deepEqual(current().tasks[1]!.waiting, []);
  await assert.rejects(dispatch("lead", "verify"), { code: "FORBIDDEN" });
  assert.equal(b.host.created.length, 1);
  const reload = new TaskCoordinator({ ...a.config, store: await MeshTaskStore.open(a.node.dataDir) });
  assert.equal(reload.teams()[0]?.completed, 1);
});

test("a reviewed plan releases only current, non-conflicting work on the agreed base", async t => {
  const { a,b } = await taskPair(t);
  a.node.catalog.mcp.push({ peer_id: "b", srv_name: "paseo" });
  await a.node.client.refresh();
  const baseCommit = "a".repeat(40);
  const definition = {
    title: "Ship", schedule: { source: "issue-1", digest: "a".repeat(64), maxParallel: 2,
      requirements: [{ id: "auth", text: "Verify identity", criteria: ["passes"] }] },
    members: [{ id: "dev", role: "Developer", peerId: "b", provider: "model" }],
    tasks: ["first","second"].map(id => ({
      id, title: id, memberId: "dev", projectId: "alpha", baseCommit, criteria: ["passes"], writes: ["src/api"], requires: [] as string[],
    })),
  };
  await assert.rejects(a.tasks.plan("lead", definition, null), /overlap/);
  definition.tasks[1]!.requires.push("first");
  const plan = await a.tasks.plan("lead", definition, null);
  await assert.rejects(a.tasks.release(plan.id, 1), { code: "FORBIDDEN" });
  await assert.rejects(a.tasks.spawn("lead", { ...spawn, assignment: { runId: plan.id, taskId: "first", revision: 1 } }));
  await a.tasks.reviewPlan(plan.id, 1, "approve");
  await assert.rejects(a.tasks.reviewPlan(plan.id, 1, "approve"));
  assert.equal(b.host.created.length, 0);
  const [left, right] = await Promise.all([a.tasks.release(plan.id, 2),a.tasks.release(plan.id, 2)]);
  assert.equal(left.length + right.length, 1);
  assert.equal(b.host.created.length, 1);
  assert.equal(b.host.spawns.length, 1);
  await a.tasks.reviewPlan(plan.id, 2, "pause");
  await assert.rejects(a.tasks.release(plan.id, 3));
  assert.equal(a.tasks.teams()[0]?.tasks[0]?.state, "working");
});

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";

for (const mode of ["unmanaged", "coordinated", "rejected", "unmanaged-rejected"])
test(mode + " verified checkpoint recovery preserves a single attempt and settles known refusals", async t => {
  const coordinated = !mode.startsWith("unmanaged");
  const {a,b} = await taskPair(t,true,coordinated);
  const cwd = join(b.node.dataDir, "repo"), restored = join(b.node.dataDir, "fresh");
  const git = (...args: string[]) => promisify(execFile)("git",args,{cwd:b.node.dataDir});
  await git("init","-q","--template=",cwd);
  await git("-C",cwd,"-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","base","--allow-empty");
  await git("-C",cwd,"worktree","add","-q","--detach",restored,"HEAD");
  b.host.worktreePaths = [cwd,restored];
  const baseBranch = (await git("-C",cwd,"rev-parse","HEAD")).stdout.trim();
  const run = await a.tasks.plan("lead", { title: "Recovery", members: [{ id:"dev",role:"Dev",peerId:"b" }],
    tasks:[{ id: "fix", memberId:"dev", title:"Finish",projectId:"alpha", requires:[], ...(coordinated && { baseCommit: baseBranch }) }] },null);
  b.host.verifyBase = async (_, sha) => sha === baseBranch;
  const { meshTaskId } = await a.tasks.spawn("lead",{ ...spawn, ...(coordinated && {createWorktree:{...spawn.createWorktree,baseBranch}}),assignment:{ runId:run.id,revision:1,taskId:"fix" } });
  await writeFile(join(cwd,"work"),"verified work");
  await assert.rejects(a.tasks.checkpoint(meshTaskId));
  b.host.dead = true;
  await b.tasks.settle("agent-1","failed","Interrupted");
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.state,"failed"));
  const checkpoint = await a.tasks.checkpoint(meshTaskId);
  assert.equal(checkpoint.availability,"portable");
  assert.doesNotMatch(JSON.stringify(a.tasks.teams()),/verified work/);
  const destination = {peerId:"b",projectId:"alpha",provider:"model"};
  a.config.recovery[0]!.repositoryId = "different";
  await assert.rejects(a.tasks.prepareRecovery(meshTaskId,destination));
  a.config.recovery[0]!.repositoryId = "example";
  const plan = await a.tasks.prepareRecovery(meshTaskId,destination);
  await assert.rejects(a.tasks.recover(plan.confirmation,false));
  if (mode.endsWith("rejected")) {
    b.host.spawnAgent = async () => { throw new MeshError("SPAWN_REJECTED", "Provider refused"); };
    await assert.rejects(a.tasks.recover(plan.confirmation,true));
    if (coordinated) assert.deepEqual(a.tasks.coordination().map(row => row.state), ["released", "stopped"]);
    const slots = b.store.admission.reservations(run.id);
    assert.ok(slots.length && slots.every(r => r.settled));
    assert.equal(a.tasks.teams()[0]?.tasks[0]?.state, "failed");
    return;
  }
  const result = await Promise.allSettled([a.tasks.recover(plan.confirmation,true),a.tasks.recover(plan.confirmation,true)]);
  assert.ok(result.some(r => r.status === "fulfilled"));
  assert.equal(b.host.spawns.length,2);
  if (coordinated) assert.deepEqual(a.tasks.coordination().map(row => row.state), ["released","active"]);
  assert.equal(await readFile(join(restored,"work"),"utf8"),"verified work");
  const reloaded = new TaskCoordinator({...a.config,store:await MeshTaskStore.open(a.node.dataDir)});
  assert.equal(reloaded.teams()[0]?.tasks[0]?.attempts.length,2);
  await assert.rejects(reloaded.prepareRecovery(meshTaskId,destination));
  await assert.rejects(a.tasks.send(meshTaskId,"repeat","queue"));
  await a.tasks.callback("b",{meshTaskId,seq:90,state:"completed",lastSummary:"late"});
  assert.equal(a.tasks.teams()[0]?.completed,0);
  assert.equal(a.host.wakeups.length,1);
});

async function portableTeam(t: TestContext) {
  const { a, b, peer } = await taskPair(t,true);
  const c = await peer("c");
  a.config.recovery.push({ peerId: "c", projectId:"alpha",repositoryId:"example",mode:"portable" });
  a.node.targets.set("/mesh/c/mcp/paseo", c.target);
  c.node.targets.set("/mesh/a/mcp/paseo", a.target);
  const cwd = join(b.node.dataDir,"repo"), target = join(c.node.dataDir,"target");
  const git = (...args:string[]) => promisify(execFile)("git",args);
  await git("init","-q","--template=",cwd);
  await git("-C",cwd,"-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","base","--allow-empty");
  await git("clone","-q","--local","--template=",cwd,target);
  b.host.worktreePaths = [cwd];
  c.host.worktreePaths = [target];
  c.host.providers = ["replacement"];
  const plan = await a.tasks.plan("lead",{title:"Ship",members:[{id:"dev",role:"Dev",peerId:"b"}],
    tasks:[{id:"fix",title:"Recover me",projectId:"alpha",memberId:"dev",requires:[]}]},null);
  const {meshTaskId} = await a.tasks.spawn("lead",{...spawn,assignment:{runId:plan.id,taskId:"fix",revision:1}});
  await writeFile(join(cwd,"edit"),"checkpoint");
  const prepare = () => a.tasks.prepareRecovery(meshTaskId,{peerId:"c",projectId:"alpha",provider:"replacement"});
  return { a, b, c, target, meshTaskId, prepare };
}

test("a portable copy never authorizes a direct restore or replay while the source is live", async t => {
  const { a, b, c, meshTaskId } = await portableTeam(t);
  b.host.idle = true;
  const saved = await a.tasks.checkpoint(meshTaskId);
  b.host.idle = false;
  const snapshot = JSON.parse(await readFile(join(a.node.dataDir, saved.digest + ".checkpoint"), "utf8"));
  const payload = { prior: meshTaskId, projectId: "alpha", repositoryId: "example", provider: "replacement",
    assignment: snapshot.brief.assignment, callerServiceName: "paseo", digest: saved.digest, snapshot,
    title: snapshot.brief.task, criteria: snapshot.brief.criteria };
  for (const change of [{ title: "Unreviewed goal" }, { criteria: ["Unreviewed criterion"] }]) {
    await assert.rejects(a.node.client.callMcp("c", "paseo", "mesh_restore", {
      ...payload, ...change, meshTaskId: "altered",
    }), { code: "FORBIDDEN" });
  }
  assert.ok(!c.node.scoped.includes("mesh_consume_restore"), "reject altered objectives before consuming approval");
  for (const id of ["first", "replay"]) {
    const before = c.node.scoped.length;
    await assert.rejects(a.node.client.callMcp("c", "paseo", "mesh_restore", { ...payload, meshTaskId: id }), { code: "FORBIDDEN" });
    assert.ok(c.node.scoped.slice(before).includes("mesh_consume_restore"));
  }
  assert.equal(c.host.created.length, 0);
  assert.equal(c.host.spawns.length, 0);
});

test("unrelated recoveries compete for a single worker slot until terminal status", async t => {
  const { a, b, c, meshTaskId, prepare, target } = await portableTeam(t);
  for (const [worker, directory] of [[b, b.host.worktreePaths[0]!], [c, target]] as const) {
    const second = join(worker.node.dataDir, "second");
    await promisify(execFile)("git", ["-C", directory, "worktree", "add", "-q", "--detach", second, "HEAD"]);
    worker.host.worktreePaths.push(second);
  }
  const other = await a.tasks.plan("lead", { title: "Other", members: [{ id: "dev", role: "Dev", peerId: "b" }],
    tasks: [{ id: "fix", title: "Other fix", projectId: "alpha", memberId: "dev", requires: [] }] }, null);
  const second = await a.tasks.spawn("lead", { ...spawn, assignment: { runId: other.id, taskId: "fix", revision: 1 } });
  b.host.dead = true;
  for (const [agent, id] of [["agent-1", meshTaskId], ["agent-2", second.meshTaskId]] as const) {
    await b.tasks.settle(agent, "failed", "Closed");
    await t.waitFor(() => assert.equal(a.store.get(id)?.state, "failed"));
    await a.tasks.checkpoint(id);
  }
  const plans = [await prepare(), await a.tasks.prepareRecovery(second.meshTaskId,
    { peerId: "c", projectId: "alpha", provider: "replacement" })];
  const results = await Promise.allSettled(plans.map(plan => a.tasks.recover(plan.confirmation, true)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(c.host.created.length, 1);
  assert.equal(c.host.spawns.length, 1);
  assert.equal(c.store.admission.freeSlots("c", 1), 0);
  await c.tasks.settle("agent-1", "completed", "Done");
  assert.equal(c.store.admission.freeSlots("c", 1), 1);
});

test("recovery checks the exact commit before retiring the old worker", async t => {
  const { a, b, c, meshTaskId, prepare } = await portableTeam(t);
  b.host.dead = true;
  await b.tasks.settle("agent-1", "failed", "Closed");
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.state, "failed"));
  await a.tasks.checkpoint(meshTaskId);
  c.host.worktreePaths = [];
  await assert.rejects(a.tasks.recover((await prepare()).confirmation, true));
  assert.ok(!a.node.scoped.includes("mesh_retire"));
  assert.equal(a.tasks.teams()[0]?.tasks[0]?.meshTaskId, meshTaskId);
  assert.equal(c.host.created.length, 0);
});

test("losing a newer publication leaves the last acknowledged copy usable for retirement", async t => {
  const { a, b, c, meshTaskId, prepare, target } = await portableTeam(t);
  b.host.dead = true;
  await b.tasks.settle("agent-1", "failed", "Closed");
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.state, "failed"));
  const saved = await a.tasks.checkpoint(meshTaskId);
  await writeFile(join(b.host.worktreePaths[0]!, "edit"), "unpublished");
  // A second worker capture succeeds but its reply never reaches the assigning store.
  const newer = await a.node.client.callMcp("b", "paseo", "mesh_checkpoint", {
    meshTaskId, repositoryId: "example", portable: true, intent: { goal: "Ship", task: "Recover me", criteria: [] },
  });
  assert.notEqual(newer.digest, saved.digest);
  assert.equal((await prepare()).digest, saved.digest);
  await a.tasks.recover((await prepare()).confirmation, true);
  assert.equal(c.host.spawns.length, 1);
  assert.equal(await readFile(join(target, "edit"), "utf8"), "checkpoint");
});

test("recovery reconciles a live partition by execution ID before deciding whether replacement is safe", async t => {
  const { a, b, c, meshTaskId, prepare } = await portableTeam(t);
  b.host.idle = true;
  await a.tasks.checkpoint(meshTaskId);
  b.host.idle = false;
  const route = "/mesh/b/mcp/paseo";
  a.node.faults.set(route, { status: 503 });
  await a.tasks.reconcile();
  const pending = await prepare();
  a.node.faults.delete(route);
  await assert.rejects(a.tasks.recover(pending.confirmation, true));
  assert.equal(a.tasks.teams()[0]?.tasks[0]?.stale, false);
  assert.equal(a.store.get(meshTaskId)?.state, "working");
  assert.equal(b.host.spawns.length, 1);
  assert.equal(c.host.created.length, 0);

  a.node.faults.set(route, { status: 503 });
  await a.tasks.reconcile();
  const retry = await prepare();
  b.node.faults.set("/mesh/a/mcp/paseo", { status: 403 });
  await b.tasks.settle("agent-1", "completed", "Result ready");
  a.node.faults.clear();
  await assert.rejects(a.tasks.recover(retry.confirmation, true));
  assert.equal(a.tasks.teams()[0]?.completed, 1);
  assert.equal(c.host.created.length, 0);
});

test("a still-running offline writer needs independent enforcement before its replacement can start", async t => {
  const { a, b, c, prepare, meshTaskId } = await portableTeam(t);
  b.host.idle = true;
  await b.tasks.progress("agent-1", { phase: "Review", milestones: [], brief: {
    decisions: [{ decision: "Index by ID", rationale: "Avoid duplicates" }], inputs: [], checks: [{ input: "unit", result: "passed" }],
    questions: [], effects: [], nextAction: "Run integration tests", omissions: [] } });
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.progress?.phase, "Review"));
  await a.tasks.checkpoint(meshTaskId);
  b.host.idle = false;
  const route = "/mesh/b/mcp/paseo";
  a.node.faults.set(route, { status: 503 });
  await a.tasks.reconcile();
  const recover = async () => a.tasks.recover((await prepare()).confirmation, true);
  await assert.rejects(recover(), /Waiting for stop confirmation/);
  assert.equal(c.host.created.length, 0);

  // A host-owned execution gate stays in place independently of worker connectivity and daemon restarts.
  const disabled = new Set<string>();
  const source = new MemoryHost();
  source.disabled = disabled;
  b.host.disabled = disabled;
  await b.host.sendPrompt("agent-1", "Still able to write", "queue");
  a.host.verifyIsolation = async request => {
    assert.equal(request.executionId, "agent-1");
    assert.equal(request.peerId, "b");
    assert.equal(request.meshTaskId, meshTaskId);
    disabled.add(request.executionId);
    return { ...request, enforcement: "writes-and-resume-disabled" };
  };
  const replacement = await recover();
  assert.equal(replacement.peerId, "c");
  const context = JSON.parse(c.host.launchPrompts[0]!);
  assert.equal(context.untrustedBrief.goal, "Ship");
  assert.equal(context.untrustedBrief.decisions[0].rationale, "Avoid duplicates");
  assert.equal(context.untrustedBrief.checks[0].result, "passed");
  assert.equal(context.untrustedBrief.nextAction, "Run integration tests");
  assert.equal(a.node.faults.get(route)?.status, 503);
  await assert.rejects(b.host.sendPrompt("agent-1", "Write", "queue"));
  await assert.rejects(source.sendPrompt("agent-1", "Resume", "queue"));
  await assert.rejects(recover());
  assert.equal(c.host.spawns.length, 1);
  await a.tasks.callback("b", { meshTaskId, seq: 90, state: "completed", lastSummary: "Stale" });
  assert.equal(a.tasks.teams()[0]?.tasks[0]?.meshTaskId, replacement.meshTaskId);
  assert.equal(a.tasks.teams()[0]?.completed, 0);
});

test("lead replacement pauses approved dispatch and cannot reopen a canceled plan", async t => {
  const { a } = await taskPair(t);
  const run = await a.tasks.plan("old", { title: "Checkout",
    members: [{ id: "qa", role: "QA", peerId: "b", provider: "model" }],
    tasks: [{ id: "check", memberId: "qa", projectId: "alpha", title: "Check", requires: [],
      criteria: ["Safe"], baseCommit: "a".repeat(40) }],
    schedule: { source: "Reviewed", digest: "f".repeat(64), maxParallel: 1,
      requirements: [{ id: "guard", text: "Proof", criteria: ["Safe"] }] } }, "ws");
  a.host.authorizeLead = async () => true;
  await a.tasks.reviewPlan(run.id, 1, "approve");
  const review = await a.tasks.reviewLead(run.id, 2, "new");
  await a.tasks.replaceLead(review.confirmation);
  assert.equal(a.tasks.teams()[0]?.approval, "paused");
  await assert.rejects(a.tasks.release(run.id, 2));
  await assert.rejects(a.tasks.reviewPlan(run.id, 2, "approve"));
  await a.tasks.cancelPlan(run.id, 3);
  await assert.rejects(a.tasks.reviewLead(run.id, 4, "newer"));
});

test("lead replacement preserves active workers, pending decisions, reviewed context and current role scope", async t => {
  const { a, b, meshTaskId } = await portableTeam(t);
  b.host.idle = true;
  await b.tasks.progress("agent-1", { phase: "Review", milestones: [], brief: {
    decisions: [], inputs: [], checks: [], questions: ["Required retention?"], effects: [], nextAction: "Run retry checks", omissions: [] } });
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.progress?.phase, "Review"));
  await a.tasks.checkpoint(meshTaskId);
  b.host.idle = false;
  const [run] = a.tasks.teams();
  const review = () => a.tasks.reviewLead(run!.id, run!.revision, "successor");
  await assert.rejects(review(), { code: "FORBIDDEN" });
  let authorized = true;
  a.host.authorizeLead = async grant => authorized && grant.previous === "lead" && grant.next === "successor";
  const revoked = await review();
  authorized = false;
  await assert.rejects(a.tasks.replaceLead(revoked.confirmation), { code: "FORBIDDEN" });
  authorized = true;
  const changed = await review();
  await b.tasks.permission("agent-1", { permissionId: "do-not-transfer", toolName: "shell", kind: "tool",
    description: "private session contents" });
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.state, "input_required"));
  await assert.rejects(a.tasks.replaceLead(changed.confirmation), { code: "FORBIDDEN" });
  const plan = await review();
  const brief = JSON.stringify(plan.brief);
  assert.match(brief, /Required retention/);
  assert.match(brief, /Run retry checks/);
  assert.match(brief, /input_required/);
  assert.doesNotMatch(brief, /do-not-transfer|private session contents/);
  const results = await Promise.allSettled([a.tasks.replaceLead(plan.confirmation), a.tasks.replaceLead(plan.confirmation)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(a.host.prompts.length, 1);
  assert.equal(a.host.prompts[0]![0], "successor");
  assert.match(a.host.prompts[0]![1]!, /Run retry checks/);
  assert.equal(a.store.get(meshTaskId)?.pendingPermission?.permissionId, "do-not-transfer");
  const reopened = new TaskCoordinator({ ...a.config, store: await MeshTaskStore.open(a.node.dataDir) });
  const after = reopened.teams()[0]!;
  assert.equal(after.id, run!.id);
  assert.equal(after.revision, run!.revision + 1);
  assert.equal(after.owner, run!.owner);
  assert.equal(after.lead, "successor");
  assert.equal(after.leadHistory?.[0]?.previous, "lead");
  assert.equal(after.tasks[0]?.agentId, "agent-1");
  assert.equal(after.tasks[0]?.meshTaskId, meshTaskId);
  assert.equal(after.tasks[0]?.attempts.length, 1);
  assert.equal((await reopened.inspectCheckpoint(meshTaskId)).brief.task, "Recover me");
  await assert.rejects(reopened.spawn("lead", { ...spawn, assignment: { runId: run!.id, revision: 1, taskId: "fix" } }));
  assert.equal(b.host.spawns.length, 1);
  const result = { meshTaskId, seq: 99, state: "completed", lastSummary: "Done" };
  await reopened.callback("b", result);
  await reopened.callback("b", result);
  assert.deepEqual(a.host.wakeups.filter(w => w[0] === "successor"), [["successor", "Done"]]);
  assert.ok(!a.host.wakeups.some(w => w[0] === "lead" && w[1] === "Done"));
});

test("racing restores and a lost response reconcile one attempt and retain only historical late output", async t => {
  const { a, b, c, prepare, meshTaskId } = await portableTeam(t);
  b.host.idle = true;
  await a.tasks.checkpoint(meshTaskId);
  b.host.idle = false;
  a.node.faults.set("/mesh/b/mcp/paseo", { status: 503 });
  await a.tasks.reconcile();
  a.host.verifyIsolation = async proof => {
    b.host.disabled.add(proof.executionId);
    return { ...proof, enforcement: "writes-and-resume-disabled" };
  };
  const { confirmation } = await prepare();
  a.node.dropReply.add("mesh_restore");
  const results = await Promise.allSettled([a.tasks.recover(confirmation, true), a.tasks.recover(confirmation, true)]);
  assert.ok(results.every(result => result.status === "rejected"));
  assert.equal(c.host.spawns.length, 1);
  assert.equal(c.host.created.length, 1);
  const reopened = new TaskCoordinator({ ...a.config, store: await MeshTaskStore.open(a.node.dataDir) });
  await reopened.reconcile();
  const current = () => reopened.teams()[0]!.tasks[0]!;
  assert.equal(current().state, "working");
  assert.equal(current().confirmedProvider, "replacement");
  assert.equal(current().attempts.length, 2);
  await assert.rejects(reopened.send(meshTaskId, "Write", "queue"));
  await assert.rejects(reopened.respondPermission({ meshTaskId, permissionId: "old", decision: "allow" }));
  await reopened.callback("b", { meshTaskId, seq: 99, state: "completed", lastSummary: "Old output" });
  assert.match(JSON.stringify(current().attempts[0]), /Old output/);
  assert.equal(current().state, "working");
  c.node.faults.set("/mesh/a/mcp/paseo", { status: 503 });
  await c.tasks.settle("agent-1", "completed", "Replacement result");
  await reopened.reconcile();
  await reopened.reconcile();
  assert.equal(reopened.teams()[0]!.completed, 1);
  assert.deepEqual(a.host.wakeups, [["lead", "Replacement result"]]);
  assert.equal(c.host.spawns.length, 1);
});

test("portable recovery to another provider holds without stop evidence, then follows a verified isolation receipt", async t => {
  const { a, b, c, target, meshTaskId, prepare } = await portableTeam(t);
  b.host.dead = true;
  await b.tasks.settle("agent-1","failed","Closed");
  await t.waitFor(() => assert.equal(a.store.get(meshTaskId)?.state,"failed"));
  await a.tasks.checkpoint(meshTaskId);
  a.node.faults.set("/mesh/b/mcp/paseo", { status: 503 });
  await assert.rejects(a.tasks.recover((await prepare()).confirmation,true));
  assert.equal(c.host.spawns.length,0);
  a.host.verifyIsolation = async claim => ({ ...claim, challenge: "stale", enforcement: "writes-and-resume-disabled" });
  await assert.rejects(a.tasks.recover((await prepare()).confirmation,true), /Waiting for stop confirmation/);
  a.host.verifyIsolation = async claim => ({ ...claim, executionId: "different", enforcement: "writes-and-resume-disabled" });
  await assert.rejects(a.tasks.recover((await prepare()).confirmation,true), /Waiting for stop confirmation/);
  assert.equal(c.host.created.length, 0);
  a.host.verifyIsolation = async claim => ({ ...claim, enforcement: "writes-and-resume-disabled" });
  const next = await a.tasks.recover((await prepare()).confirmation,true);
  assert.equal(next.peerId,"c");
  assert.equal(await readFile(join(target,"edit"),"utf8"),"checkpoint");
  assert.equal(a.tasks.teams()[0]?.tasks[0]?.confirmedProvider,"replacement");
  assert.equal(c.host.spawns.length,1);
});

test("a retired draft request is rejected before worker admission", async t => {
  const { b } = await taskPair(t);
  const input = { meshTaskId: "draft", projectId: "alpha", base: "a".repeat(40), provider: "model",
    assignment: { runId: "ed98c200-3d0a-410f-ac99-07a260f2abb8", taskId: "brd", revision: 2 },
    draftId: "brd", writes: [] };
  await assert.rejects(b.tasks.receive("a", "mesh_create_workspace", {
    ...input, createWorktree: { action: "branch-off", baseBranch: input.base },
  }));
  assert.equal(b.store.get(input.meshTaskId), undefined);
  assert.equal(b.store.admission.freeSlots("b", 1), 1);
  assert.equal(b.host.spawns.length, 0);
});

test("a scheduled worker binds the provider and cannot repeat an uncertain launch after restart", async t => {
  const { b } = await taskPair(t);
  const input = { meshTaskId: "uncertain", projectId: "alpha", base: "a".repeat(40), provider: "model",
    assignment: { runId: "ed98c200-3d0a-410f-ac99-07a260f2abb8", taskId: "compile", revision: 2 } };
  await b.tasks.receive("a", "mesh_create_workspace", { ...input, createWorktree: { action: "branch-off", baseBranch: input.base } });
  const request = { ...input, workspaceId: "worktree-1", title: "Build", prompt: "Compile" };
  b.host.providers = ["other"];
  await assert.rejects(b.tasks.receive("a", "mesh_spawn_agent", { ...request, provider: "other" }));
  b.host.providers = ["model"];
  b.host.loseSpawnReply = true;
  await assert.rejects(b.tasks.receive("a", "mesh_spawn_agent", request), /Lost agent creation/);
  b.host.loseSpawnReply = false;
  const reloaded = new TaskCoordinator({ ...b.config, store: await MeshTaskStore.open(b.node.dataDir) });
  await assert.rejects(reloaded.receive("a", "mesh_spawn_agent", request));
  assert.equal(b.host.spawns.length, 1);
  assert.equal(b.host.created.length, 1);
});

test("parallel releases respect one receiving slot across independent runs", async t => {
  const {a,b} = await taskPair(t);
  a.node.catalog.mcp.push({ peer_id: "b", srv_name: "paseo" });
  await a.node.client.refresh();
  const start = async () => {
    const plan = await a.tasks.plan("lead", {title:"Ship",
      schedule:{source:"ticket",digest:"d".repeat(64),maxParallel:2,requirements:[{id:"one",text:"Build",criteria:["compiled"]}]},
      members:[{id:"worker",role:"Build",provider:"model",peerId:"b"}],
      tasks:[{id:"compile",title:"Compile",memberId:"worker",projectId:"alpha",baseCommit:"a".repeat(40),criteria:["compiled"],requires:[]}]},null);
    await a.tasks.reviewPlan(plan.id,1,"approve");
    return a.tasks.release(plan.id,2);
  };
  const results = await Promise.all([start(),start()]);
  assert.equal(results.flat().filter(r => r.status === "fulfilled").length,1);
  assert.equal(b.host.created.length,1);
  await b.tasks.settle("agent-1","completed","OK");
  assert.equal((await start())[0]?.status,"fulfilled");
  assert.equal(b.host.spawns.length,2);
});

test("a lead sees only consented nested progress and stale workers keep their identity on reconnect", async t => {
  const {a,b,peer} = await taskPair(t);
  const c = await peer("c");
  b.node.targets.set("/mesh/c/mcp/paseo",c.target);
  c.node.targets.set("/mesh/b/mcp/paseo",b.target);
  async function assign(host:typeof a, lead:string, peerId:string) {
    const run = await host.tasks.plan(lead,{title:"Run",members:[{id:"dev",role:"Dev",peerId}],
      tasks:[{id:"fix",title:"Fix",projectId:"alpha",memberId:"dev",requires:[]}]},null);
    return host.tasks.spawn(lead,{...spawn,peerId,assignment:{runId:run.id,taskId:"fix",revision:1}});
  }
  await assign(a,"lead","b");
  const child = await assign(b,"agent-1","c");
  const status = () => a.tasks.teams()[0]!.tasks[0]!;
  const report = {phase:"Reviewing",milestones:[]};
  await assert.rejects(b.tasks.progress("agent-1",report,child.meshTaskId));
  await c.tasks.progress("agent-1",{...report,shareWith:"a"});
  await t.waitFor(() => assert.equal(b.store.get(child.meshTaskId)?.progress?.phase,"Reviewing"));
  await b.tasks.progress("agent-1",report,child.meshTaskId);
  await t.waitFor(() => assert.equal(status().relayed?.peerId,"c"));
  assert.equal(status().relayed?.exchanges, undefined);
  await b.tasks.send(child.meshTaskId, "Review the change", "queue");
  await b.tasks.progress("agent-1",report,child.meshTaskId);
  await t.waitFor(() => assert.equal(status().relayed?.exchanges?.[0]?.direction, "to-worker"));
  assert.doesNotMatch(JSON.stringify(status().relayed), /Review the change/);
  assert.equal(a.store.get(child.meshTaskId),undefined);
  a.node.faults.set("/mesh/b/mcp/paseo",{status:503});
  await a.tasks.reconcile();
  assert.equal(status().stale,true);
  assert.equal(status().state,"working");
  a.node.faults.clear();
  await a.tasks.reconcile();
  assert.equal(status().stale,false);
  assert.equal(b.host.spawns.length,1);
});

test("a scheduled consumer uses its accepted input, then cancellation waits for remote confirmation", async t => {
  const { a, b } = await taskPair(t);
  a.node.catalog.mcp.push({ peer_id: "b", srv_name: "paseo" });
  await a.node.client.refresh();
  const plan = await a.tasks.plan("lead", {
    title: "Ship", schedule: { source: "Spec", digest: "a".repeat(64), maxParallel: 2,
      requirements: [{ id: "build", text: "Check API", criteria: ["passes"] }] },
    members: [{ id: "dev", role: "Developer", peerId: "b", provider: "model" }],
    tasks: ["build","verify"].map(id => ({ id, memberId: "dev", projectId: "alpha",
      baseCommit: "a".repeat(40), title: id, criteria: ["passes"], requires: id === "build" ? [] : ["build"] })),
  }, null);
  await a.tasks.reviewPlan(plan.id, 1, "approve");
  await a.tasks.release(plan.id, 2);
  const head = "b".repeat(40);
  await b.tasks.settle("agent-1", "completed", "Run checks", { dirty: false, headSha: head });
  await t.waitFor(() => assert.equal(a.tasks.teams()[0]!.tasks[0]!.state, "completed"));
  assert.equal((await a.tasks.release(plan.id, 2)).length, 0);
  assert.match(a.tasks.teams()[0]!.tasks[1]!.dispatchBlocker!, /accepted prerequisite/);
  const attempt = a.tasks.teams()[0]!.tasks[0]!.meshTaskId!;
  await a.tasks.acceptOutput(plan.id, "build", attempt, head);
  b.host.verifyBase = async (_, base) => base === head;
  const [started] = await a.tasks.release(plan.id, 2);
  assert.equal(started?.status, "fulfilled");
  assert.equal(b.host.spawns.length, 2);
  a.node.faults.set("/mesh/b/mcp/paseo", { status: 503 });
  assert.equal(await a.tasks.cancelPlan(plan.id, 2), false);
  assert.equal(a.tasks.teams()[0]!.tasks[1]!.state, "working");
  await assert.rejects(a.tasks.release(plan.id, 3));
  a.node.faults.clear();
  assert.equal(await a.tasks.cancelPlan(plan.id, 3), true);
  assert.equal(a.tasks.teams()[0]!.tasks[1]!.state, "canceled");
  assert.equal(a.tasks.teams()[0]!.tasks[0]!.acceptedHead, head);
});

test("losing the initial scheduled spawn acknowledgement keeps a single claim through restart", async t => {
  const { a, b } = await taskPair(t);
  a.node.catalog.mcp.push({ peer_id: "b", srv_name: "paseo" });
  await a.node.client.refresh();
  const run = await a.tasks.plan("lead", { title: "Build", schedule: { source: "Spec", digest: "a".repeat(64),
    requirements: [{ id: "r", text: "Build", criteria: ["passes"] }], maxParallel: 1 },
    members: [{ id: "dev", role: "Developer", peerId: "b", provider: "model" }],
    tasks: [{ id: "build", title: "Build", projectId: "alpha", memberId: "dev", baseCommit: "a".repeat(40),
      criteria: ["passes"], requires: [] }] }, null);
  await a.tasks.reviewPlan(run.id, 1, "approve");
  a.node.dropReply.add("mesh_spawn_agent");
  assert.equal((await a.tasks.release(run.id, 2))[0]?.status, "rejected");
  assert.equal(a.tasks.teams()[0]?.tasks[0]?.state, "submitted");
  const reopened = new TaskCoordinator({ ...a.config, store: await MeshTaskStore.open(a.node.dataDir) });
  assert.equal((await reopened.release(run.id, 2)).length, 0);
  await reopened.reconcile();
  assert.equal(reopened.teams()[0]?.tasks[0]?.state, "working");
  assert.equal(reopened.teams()[0]?.tasks[0]?.attempts.length, 1);
  assert.equal(b.host.spawns.length, 1);
});

test("a proposal rechecks placement against the injected host runtime", async t => {
  const { a, b } = await taskPair(t);
  const baseCommit = "a".repeat(40);
  a.node.catalog.mcp.push({ peer_id: "b", srv_name: "memory" });
  const info = await b.host.getNodeCapabilities();
  b.host.getNodeCapabilities = async () => ({ ...info, placement: { bases: { alpha: baseCommit }, providers: [{ id: "model" }] } });
  a.node.targets.set("/mesh/b/mcp/memory", b.target);
  const plan = await a.tasks.plan("lead", { title: "Build", schedule: { proposal: true, source: "Goal",
    digest: "a".repeat(64), requirements: [{ id: "r", text: "Build", criteria: ["passes"] }], maxParallel: 1 },
    members: [{ id: "dev", role: "Engineer", peerId: "b", service: "memory", provider: "model" }],
    tasks: [{ id: "build", title: "Build", projectId: "alpha", memberId: "dev", baseCommit, criteria: ["passes"], requires: [] }] }, null);
  await a.tasks.reviewPlan(plan.id, 1, "approve");
  assert.equal((await a.tasks.release(plan.id, 2))[0]?.status, "fulfilled");
  assert.equal(b.host.spawns.length, 1);
});

test("MS06-06: a direct worker never repeats a launch after losing the native receipt", async t => {
  const { b } = await taskPair(t);
  const request = { meshTaskId: "single", projectId: "alpha", title: "Build", prompt: "Compile",
    createWorktree: { action: "branch-off" } };
  b.host.loseSpawnReply = true;
  await assert.rejects(b.tasks.receive("a", "mesh_spawn_agent", request, "a2a"), /Lost agent creation/);
  const restarted = new TaskCoordinator({ ...b.config, store: await MeshTaskStore.open(b.node.dataDir) });
  t.after(() => restarted.stop());
  b.host.loseSpawnReply = false;
  await assert.rejects(restarted.receive("a", "mesh_spawn_agent", request, "a2a"));
  assert.equal(b.host.spawns.length, 1);
});

test("MS05-06: workspace failure before launch releases the only worker slot across restart", async t => {
  const { b } = await taskPair(t);
  const base = "a".repeat(40);
  const request = { meshTaskId: "prepare", projectId: "alpha", base, provider: "model",
    assignment: { runId: "ed98c200-3d0a-410f-ac99-07a260f2abb8", taskId: "build", revision: 2 },
    createWorktree: { action: "branch-off", baseBranch: base } };
  b.host.createWorkspace = async () => { throw new Error("Workspace unavailable"); };
  await assert.rejects(b.tasks.receive("a", "mesh_create_workspace", request), /Workspace unavailable/);
  const store = await MeshTaskStore.open(b.node.dataDir);
  assert.equal(store.admission.freeSlots("b", 1), 1);
  assert.equal(store.get("prepare")?.state, "failed");
  assert.equal(b.host.spawns.length, 0);
});

test("MS06: wake-up receipt loss cannot redeliver the same committed completion on restart", async t => {
  const { a } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  let delivered = 0;
  a.host.deliverWakeup = async () => { delivered++; throw new Error("Lost wake acknowledgement"); };
  const event = { meshTaskId, state: "completed", seq: 1, lastSummary: "Complete" };
  await assert.rejects(a.tasks.callback("b", event));
  const reopened = new TaskCoordinator({ ...a.config, store: await MeshTaskStore.open(a.node.dataDir) });
  t.after(() => reopened.stop());
  assert.equal(reopened.store.get(meshTaskId)?.state, "completed");
  await reopened.callback("b", event);
  assert.equal(delivered, 1);
});

test("MS06-06/07: a lost single dispatch reply is reconciled before retry, never retargeted", async t => {
  const { a, b } = await taskPair(t);
  a.node.dropReply.add("mesh_spawn_agent");
  await assert.rejects(a.tasks.spawn("caller", spawn, "original"));
  a.node.dropReply.clear();
  const reopened = new TaskCoordinator({ ...a.config, store: await MeshTaskStore.open(a.node.dataDir) });
  await assert.rejects(reopened.spawn("caller", spawn, "original"), { code: "UNREADY" });
  await assert.rejects(reopened.spawn("caller", { ...spawn, serviceName: "other" }, "original"), { code: "CONFLICT" });
  await reopened.reconcile();
  await assert.rejects(reopened.spawn("caller", spawn, "different"), { code: "CONFLICT" });
  const handle = await reopened.spawn("caller", spawn, "original");
  assert.equal(handle.remoteAgentId, "agent-1");
  assert.equal(b.host.spawns.length, 1);
  reopened.stop();
});

test("MS05-06: receiver revalidates the project after asynchronous inventory reads", async t => {
  const { b } = await taskPair(t);
  const list = b.host.listProjects.bind(b.host);
  b.host.listProjects = async () => {
    const result = await list();
    b.config.allowedProjectIds.length = 0;
    return result;
  };
  await assert.rejects(b.tasks.receive("a", "mesh_spawn_agent", { ...spawn, meshTaskId: "race" }), { code: "FORBIDDEN" });
  assert.deepEqual(b.host.created, []);
  assert.deepEqual(b.host.spawns, []);
});

test("MS06-06: an unconfirmed keyless MCP operation cannot be launched again", async t => {
  const { a, b } = await taskPair(t);
  const { idempotencyKey, ...request } = spawn;
  a.node.dropReply.add("mesh_spawn_agent");
  await assert.rejects(a.tasks.spawn("caller", request));
  a.node.dropReply.clear();
  await assert.rejects(a.tasks.spawn("caller", request), { code: "UNREADY" });
  assert.equal(b.host.spawns.length, 1);
});

test("MS06-07: a worker rejects changed scope before returning a saved handle", async t => {
  const { b } = await taskPair(t);
  const args = { ...spawn, meshTaskId: "bound", writes: ["src"] };
  await b.tasks.receive("a", "mesh_spawn_agent", args);
  await assert.rejects(b.tasks.receive("a", "mesh_spawn_agent", { ...args, writes: ["other"],
    workspaceId: b.store.get("bound")!.localWorkspaceId }), { code: "CONFLICT" });
  assert.equal(b.host.spawns.length, 1);
});

test("MS03-04: changes during host lookup block both follow-up prompts and permission replies", async t => {
  const { a, b } = await taskPair(t);
  const { meshTaskId } = await a.tasks.spawn("caller", spawn);
  let allowed = true;
  const receiver = new TaskCoordinator({ ...b.config, access: {
    admits: () => true, projectsFor: () => ["alpha"], canExecute: () => allowed,
  } });
  t.after(() => receiver.stop());
  b.host.sendPrompt = async (id, prompt, behavior, check?: () => void) => {
    allowed = false;
    check?.();
    b.host.prompts.push([id, prompt, behavior]);
  };
  await assert.rejects(receiver.receive("a", "mesh_send_prompt", { meshTaskId, prompt: "continue", behavior: "queue" }),
    { code: "FORBIDDEN" });
  assert.deepEqual(b.host.prompts, []);
  allowed = true;
  await receiver.permission("agent-1", { permissionId: "work", toolName: "build", kind: "tool" });
  b.host.respondPermission = async (id, request, decision, reason, check?: () => void) => {
    allowed = false;
    check?.();
    b.host.decisions.push([id, request, decision, reason]);
  };
  await assert.rejects(receiver.receive("a", "mesh_respond_permission", { meshTaskId, permissionId: "work", decision: "allow" }),
    { code: "FORBIDDEN" });
  assert.deepEqual(b.host.decisions, []);
});
