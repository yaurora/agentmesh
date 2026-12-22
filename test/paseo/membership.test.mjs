import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { MeshTaskStore, TaskCoordinator, startInspectionBridge } from "@agentmesh/core";
import { MemoryHost, startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

async function fixture(t) {
  const remote = await startNode(t, "tcp", "builder");
  await remote.client.refresh();
  const host = new MemoryHost();
  const { dataDir, client } = remote;
  const config = { dataDir, client, host, allowedProjectIds: ["alpha"] };
  const tasks = new TaskCoordinator({ ...config, store: await MeshTaskStore.open(dataDir), serviceName: "coding" });
  const bridge = await startInspectionBridge({ ...config, tasks, port: 0 });
  t.after(async () => { tasks.stop(); await bridge.close(); });
  const node = await startNode(t, "tcp", "sender");
  node.a2a.set("/mesh/builder/a2a/coding", {
    port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8"),
  });
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port };
  const paseo = { agents: { ref: () => ({ send: async () => {} }) } };
  const server = await serverHost(t, node.dataDir, { settings, paseo });
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
  const { tools } = await server.open();
  const execute = async (name, args, agent = { id: "local-agent", workspaceId: "work" }) => {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, name);
    return tool.execute(tool.input.parse(args), { agent, paseo });
  };
  assert.ok(!tools.some(t => ["mesh_bind_a2a", "mesh_plan_run", "mesh_propose_run"].includes(t.name)));
  const delegate = async () => {
    const reply = await execute("mesh_call_a2a", { peerId: "builder", serviceName: "coding", projectId: "alpha", prompt: "Review" });
    assert.equal(reply.isError, false, reply.text);
    return reply.structuredContent.meshTaskId;
  };
  return { tasks, delegate, host, server };
}

test("standalone A2A delegation needs no team and offers no membership operations", async t => {
  const { tasks, delegate, host, server } = await fixture(t);
  const snapshots = [];
  t.after(await server.subscribe("mesh.events", value => snapshots.push(value)));
  const id = await delegate();
  await tasks.settle("agent-1", "completed", "Ready");
  await t.waitFor(() => assert.equal(snapshots.at(-1).tasks.find(row => row.meshTaskId === id)?.state, "completed"));
  assert.deepEqual(snapshots.at(-1).runs, []);
  assert.equal(host.spawns.length, 1);
});
