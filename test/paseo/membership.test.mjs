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
  const plan = async (member = {}, job = {}) => {
    const result = await execute("mesh_plan_run", {
      title: "Delivery", members: [{ id: "qa", role: "QA", peerId: "builder", service: "coding", ...member }],
      tasks: [{ id: "dev", memberId: "qa", title: "Implement", projectId: "alpha" },
        { id: "review", memberId: "qa", title: "Review", projectId: "alpha", ...job }],
    });
    assert.equal(result.isError, false, result.text);
    return { runId: result.structuredContent.id, revision: result.structuredContent.revision, taskId: "review" };
  };
  const delegate = async () => {
    const reply = await execute("mesh_call_a2a", { peerId: "builder", serviceName: "coding", projectId: "alpha", prompt: "Review" });
    assert.equal(reply.isError, false, reply.text);
    return reply.structuredContent.meshTaskId;
  };
  return { execute, tasks, delegate, plan, host, node };
}

test("binding an existing A2A service updates the assigned slot without a second dispatch or invented agent", async t => {
  const { tasks, execute, plan, delegate, host, node } = await fixture(t);
  const assignment = await plan();
  const meshTaskId = await delegate();
  const count = node.requests.length;
  const result = await execute("mesh_bind_a2a", { meshTaskId, assignment }).finally(() => tasks.settle("agent-1", "completed", "Ready"));
  assert.equal(result.isError, false, result.text);
  assert.equal(node.requests.length, count);
  const read = async () => (await execute("mesh_run_status", { runId: assignment.runId })).structuredContent.tasks[1];
  const bound = await read();
  assert.equal(bound.meshTaskId, meshTaskId);
  assert.equal(bound.agentId, undefined);
  assert.equal(bound.confirmedProvider, undefined);
  await t.waitFor(async () => assert.equal((await read()).state, "completed"));
  assert.equal((await read()).attempts.length, 1);
  assert.equal(host.spawns.length, 1);
});

test("A2A membership rejects unauthorized, unready, stale and conflicting slots", async t => {
  const { tasks, execute, plan, delegate, host } = await fixture(t);
  const meshTaskId = await delegate();
  await tasks.settle("agent-1", "completed", "Ready");
  const assignment = await plan();
  const bind = (requested, agent) => execute("mesh_bind_a2a", { meshTaskId, assignment: requested }, agent);
  for (const denied of [
    { ...assignment, revision: 2 }, await plan({ service: "other" }), await plan({ peerId: "other" }),
    await plan({ provider: "codex" }), await plan({}, { projectId: "private" }), await plan({}, { requires: ["dev"] }),
  ]) assert.equal((await bind(denied)).isError, true);
  assert.equal((await bind(assignment, { id: "other", workspaceId: "work" })).isError, true);
  assert.equal((await bind(assignment, { id: "local-agent", workspaceId: "other" })).isError, true);
  const outcomes = await Promise.all([bind(assignment), bind({ ...assignment, taskId: "dev" })]);
  assert.equal(outcomes.filter(result => !result.isError).length, 1);
  assert.equal(host.spawns.length, 1);
});
