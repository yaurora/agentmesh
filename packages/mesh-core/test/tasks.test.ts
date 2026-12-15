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
  assert.equal(a.host.wakeups.length, 1);
  assert.equal((await MeshTaskStore.open(a.node.dataDir)).get(meshTaskId)?.state, "completed");
});
