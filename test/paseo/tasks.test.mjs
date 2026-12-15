import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

async function pair(t) {
  const wakeups = [], created = [], events = [];
  const agent = {
    id: "remote",
    async send(...args) { wakeups.push(args); },
    timeline: { async refetch(options) {
      events.push(options);
      return { entries: [
        { turnId: "chosen", item: { type: "assistant_message", text: "done" } },
        { turnId: "next", item: { type: "assistant_message", text: "wrong turn" } },
      ] };
    } },
  };
  const workspace = { id: "ws", projectId: "repo", name: "New", directory: "/tmp",
    agents: { async create(request) { created.push(request); return agent; } } };
  const paseo = {
    agents: { ref: () => agent },
    projects: { async list() { return { projects: [{ projectId: "repo", projectDisplayName: "Repo", projectRootPath: "/tmp" }] }; } },
    workspaces: {
      async create(request) { created.push(request); return workspace; },
      ref: () => workspace,
    },
  };
  async function host(id) {
    const node = await startNode(t, "tcp", id);
    const server = await serverHost(t, node.dataDir, {
      paseo, settings: { nodeTransport: "tcp", nodePort: node.server.address().port,
        allowedProjectIds: ["repo"], defaultProvider: "codex", defaultModel: "test" },
    });
    await t.waitFor(async () => {
      assert.ok((await server.rpc("mesh.status")).ready);
      await readFile(server.tokenFile);
    });
    const target = { port: server.bridgePort, token: await readFile(server.tokenFile, "utf8") };
    return { server, node, target };
  }
  const a = await host("a");
  const b = await host("b");
  a.node.targets.set("/mesh/b/mcp/paseo", b.target);
  b.node.targets.set("/mesh/a/mcp/paseo", a.target);
  const { tools } = await a.server.open();
  async function execute(name, args) {
    const tool = tools.find(tool => tool.name === name);
    assert.ok(tool, name);
    return a.server.execute(tool, args);
  }
  const result = await execute("mesh_spawn_task", {
    peerId: "b", projectId: "repo", createWorktree: { action: "branch-off", baseBranch: "main" },
    title: "Task", prompt: "Review", idempotencyKey: "key",
  });
  assert.equal(result.isError, false, result.text);
  return { a, b, execute, agent, wakeups, created, events, meshTaskId: result.structuredContent.meshTaskId };
}

test("Paseo spawn enforces host defaults and wakes the caller with only the settled turn", async t => {
  const { b, agent, wakeups, created, events } = await pair(t);
  assert.deepEqual(created[0], { source: { kind: "worktree", projectId: "repo", action: "branch-off", baseBranch: "main" } });
  assert.deepEqual(created[1].config, { provider: "codex/test", toolPolicy: { preapproved: [], unmatched: "ask" } });
  await b.server.hook("agent.turn.after", { agent, turnId: "chosen", outcome: { kind: "completed" } });
  assert.deepEqual(events, [{ direction: "tail", limit: 1, wholeTurns: true }]);
  await t.waitFor(() => assert.deepEqual(wakeups, [["done", { activeTurnBehavior: "queue" }]]));
});
