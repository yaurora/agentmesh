import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MeshTaskStore, type MeshTaskRecord } from "../src/index.js";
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

async function taskPair(t: TestContext) {
  async function peer(id: string) {
    const node = await startNode(t, "tcp", id);
    const { dataDir, client } = node;
    await client.refresh();
    const host = new MemoryHost();
    const store = await MeshTaskStore.open(dataDir);
    const config = { host, store, client, allowedProjectIds: ["alpha"], serviceName: "paseo" };
    const tasks = new TaskCoordinator(config);
    const bridge = await startInspectionBridge({ ...config, tasks, dataDir, port: 0 });
    t.after(async () => { tasks.stop(); await bridge.close(); });
    return { node, host, store, config, tasks, target: { port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8") } };
  }
  const a = await peer("a");
  const b = await peer("b");
  a.node.targets.set("/mesh/b/mcp/paseo", b.target);
  b.node.targets.set("/mesh/a/mcp/paseo", a.target);
  return { a, b };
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
