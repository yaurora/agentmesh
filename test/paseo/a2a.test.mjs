import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MeshTaskStore, TaskCoordinator, startInspectionBridge } from "@agentmesh/core";
import { MemoryHost, startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

async function delegate(t) {
  const remote = await startNode(t, "tcp", "builder");
  await remote.client.refresh();
  const host = new MemoryHost();
  const config = { client: remote.client, dataDir: remote.dataDir, host, allowedProjectIds: ["alpha"] };
  const tasks = new TaskCoordinator({ ...config, store: await MeshTaskStore.open(remote.dataDir), serviceName: "coding" });
  const bridge = await startInspectionBridge({ ...config, tasks, port: 0 });
  t.after(() => bridge.close());
  t.after(() => tasks.stop());
  const sender = await startNode(t, "tcp", "sender");
  sender.a2a.set("/mesh/builder/a2a/coding", {
    port: bridge.address.port, token: await readFile(join(remote.dataDir, "bridge.token"), "utf8"),
  });
  const calls = [];
  const paseo = { agents: { ref: id => ({ send: async (...args) => { calls.push([id, ...args]); } }) } };
  const plugin = await serverHost(t, sender.dataDir, {
    paseo, settings: { nodeTransport: "tcp", nodePort: sender.server.address().port },
  });
  await t.waitFor(async () => assert.ok((await plugin.rpc("mesh.status")).ready));
  const tool = (await plugin.open()).tools.find(item => item.name === "mesh_call_a2a");
  assert.ok(tool);
  const reply = await plugin.execute(tool, { peerId: "builder", serviceName: "coding", projectId: "alpha", prompt: "Review" });
  assert.equal(reply.isError, false);
  assert.equal(reply.structuredContent.protocol, "a2a");
  assert.equal(reply.structuredContent.remoteTaskId, tasks.store.list()[0].meshTaskId);
  assert.deepEqual(calls, []);
  return { plugin, host, tasks, calls, sender, meshTaskId: reply.structuredContent.meshTaskId };
}

test("mesh_call_a2a registers, returns a durable handle and queues a single completion with Git metadata", async t => {
  const { plugin, tasks, calls } = await delegate(t);
  const updates = [];
  const stop = await plugin.subscribe("mesh.events", ({ tasks }) => updates.push(tasks[0]));
  const git = { branch: "review", headSha: "abcdef1234", dirty: true, diffStat: "1 file changed" };
  await tasks.settle("agent-1", "completed", "Approved", git);
  await t.waitFor(() => assert.deepEqual(updates.at(-1).git, git));
  await stop();
  await t.waitFor(() => assert.deepEqual(calls, [["local-agent", "Approved", { activeTurnBehavior: "queue" }]]));
});

test("mesh.task-action cancels the linked A2A task once and rejects MCP-only activity", async t => {
  const { plugin, host, meshTaskId, calls } = await delegate(t);
  const snapshots = [];
  const stop = await plugin.subscribe("mesh.events", ({ tasks }) => snapshots.push(tasks[0]));
  await t.waitFor(() => assert.equal(snapshots.at(-1).state, "working"));
  const action = action => plugin.rpc("mesh.task-action", { meshTaskId, action });
  await assert.rejects(action("activity"));
  try {
    assert.deepEqual(await action("cancel"), { entries: [] });
  } catch (error) {
    await plugin.dispose();
    throw error;
  }
  await t.waitFor(() => assert.equal(snapshots.at(-1).state, "canceled"));
  await assert.rejects(action("cancel"));
  assert.deepEqual(host.stopped, [["agent-1", false]]);
  assert.equal(calls.length, 1);
  assert.equal(plugin.alerts.length, 1);
  await stop();
});

test("a persisted A2A task resumes after the node was unready on restart", async t => {
  const { plugin, tasks, calls, sender, host } = await delegate(t);
  sender.faults.set("/readyz", { status: 503 });
  await plugin.update({ nodeTransport: "tcp", nodePort: sender.server.address().port });
  await t.waitFor(async () => assert.equal((await plugin.rpc("mesh.status")).error?.code, "UNREADY"));
  await tasks.settle("agent-1", "completed", "Recovered");
  sender.faults.clear();
  await plugin.rpc("mesh.doctor");
  await t.waitFor(() => assert.deepEqual(calls, [["local-agent", "Recovered", { activeTurnBehavior: "queue" }]]),
    { timeout: 4000 });
  assert.equal(host.spawns.length, 1);
});
