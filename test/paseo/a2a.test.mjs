import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MeshTaskStore, TaskCoordinator, startInspectionBridge } from "@agentmesh/core";
import { MemoryHost, startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

test("mesh_call_a2a registers, returns a durable handle and queues a single completion", async t => {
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
  await tasks.settle("agent-1", "completed", "Approved");
  await t.waitFor(() => assert.deepEqual(calls, [["local-agent", "Approved", { activeTurnBehavior: "queue" }]]));
});
