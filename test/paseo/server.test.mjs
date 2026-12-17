import assert from "node:assert/strict";
import { test } from "node:test";
import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

const name = "mesh_discover_peers";
const taskTools = ["mesh_recommend_workers", "mesh_propose_run", "mesh_plan_run", "mesh_run_status", "mesh_report_progress", "mesh_bind_a2a", "mesh_call_a2a", "mesh_spawn_task", "mesh_send_task", "mesh_task_status", "mesh_cancel_task"];

test("tool and RPC share the latest filtered snapshot without fetching during open", { skip: process.platform === "win32" }, async t => {
  const node = await startNode(t, "unix");
  const host = await serverHost(t, node.dataDir);
  await t.waitFor(async () => assert.deepEqual(await host.rpc("mesh.status"), { ready: true, localPeerId: "local" }));
  const count = node.requests.length;
  const launch = await host.open();
  assert.match(launch.appendSystemPrompt[0], /local/);
  const filter = { labels: { team: "dev" }, type: "mcp" };
  const tool = launch.tools[0];
  const result = await host.execute(tool, filter);
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, {
    ready: true, localPeerId: "local",
    peers: [{ peerId: "builder", labels: { os: "linux", team: "dev" }, services: [{ type: "mcp", name: "memory" }] }],
  });
  assert.deepEqual(await host.rpc("mesh.peers", filter), result.structuredContent);
  assert.deepEqual((await host.rpc("mesh.peers", { type: "acp", labels: { team: "dev" } })).peers, []);
  const egress = { type: "egress", labels: { team: "ops" } };
  const destinations = await host.rpc("mesh.peers", egress);
  assert.deepEqual(destinations.peers, [{
    peerId: "ops", labels: { os: "linux", team: "ops" },
    services: [{ type: "egress", name: "api.example.org" }],
  }]);
  assert.deepEqual((await host.execute(tool, egress)).structuredContent, destinations);
  assert.deepEqual((await host.rpc("mesh.peers", { type: "egress", labels: { team: "dev" } })).peers, []);
  assert.throws(() => host.execute(tool, { type: "shell" }));
  await assert.rejects(host.rpc("mesh.peers", { labels: { team: 1 } }));
  assert.equal(node.requests.length, count);
});

test("interactive opens attach discovery and routing guidance within the cached hook budget", async t => {
  const host = await serverHost(t);
  const start = performance.now();
  const launch = await host.open({ provider: "pi", appendSystemPrompt: ["Existing instructions"] },
    { tools: false, mcpServers: false });
  assert.ok(performance.now() - start < 250);
  assert.deepEqual(launch.tools.map(tool => tool.name), [name, ...taskTools]);
  assert.equal(launch.appendSystemPrompt[0], "Existing instructions");
  const guidance = launch.appendSystemPrompt[1];
  assert.match(guidance, /mesh_discover_peers first/);
  for (const text of ["Paseo MCP server", "mcp__paseo", "mesh_recommend_workers", "mesh_spawn_task",
    "mesh_task_status", "Do not run agentmesh-node"]) {
    assert.ok(guidance.includes(text), text);
  }
  assert.doesNotMatch(guidance, /gateway/i);
  assert.match(guidance, /verified host label/);
  assert.match(guidance, /exact peer ID/);
  assert.match(guidance, /Never substitute local execution/);
  assert.match(guidance, /trust mode/);
  assert.match(launch.tools[0].description, /named machine/);
  assert.deepEqual(launch.mcpServers, {});
});

test("history, tool policy, collisions and prompt capability are respected independently", async t => {
  const host = await serverHost(t);
  const prior = { name: "existing" };
  for (const [fields, caps] of [
    [{ purpose: "history" }, {}], [{}, { tools: false }], [{}, { disabledTools: [name] }],
    [{ tools: [{ name }] }, {}],
  ]) {
    const launch = await host.open(fields, caps);
    assert.deepEqual(launch.tools.map(tool => tool.name), [
      ...(fields.tools ?? []).map(tool => tool.name),
      ...(fields.purpose === "history" || caps.tools === false ? [] : taskTools),
    ]);
    assert.equal(launch.appendSystemPrompt, undefined);
  }
  const toolOnly = await host.open({ tools: [prior] }, { appendSystemPrompt: false, mcpServers: false });
  assert.deepEqual(toolOnly.tools.map(tool => tool.name), ["existing", name, ...taskTools]);
  assert.equal(toolOnly.appendSystemPrompt, undefined);
  assert.match(toolOnly.tools[1].description, /mcp__paseo.*agentmesh-node/);
  assert.doesNotMatch(toolOnly.tools[1].description, /gateway/i);
  const disabledPi = await host.open({ provider: "pi" }, { tools: false, disabledTools: [name] });
  assert.equal(disabledPi.appendSystemPrompt, undefined);
  assert.ok(!disabledPi.tools.some(tool => tool.name === name));
  const restricted = await host.open({}, { disabledTools: ["mesh_spawn_task"] });
  assert.doesNotMatch(restricted.appendSystemPrompt[0], /mesh_spawn_task/);
});

test("cold and failed discovery return actionable errors without blocking local sessions", async t => {
  const host = await serverHost(t);
  const { tools: [tool] } = await host.open();
  const pending = await host.execute(tool);
  assert.equal(pending.isError, true);
  assert.equal(pending.structuredContent.error.code, "STARTING");
  await t.waitFor(async () => assert.notEqual((await host.rpc("mesh.status")).error?.code, "STARTING"));
  const status = await host.rpc("mesh.status");
  assert.equal(status.ready, false);
  assert.equal(status.error.code, process.platform === "win32" ? "PERMISSIONS" : "UNREACHABLE");
  assert.ok(status.error.message);
  const result = await host.execute(tool);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { ...status, peers: [] });
  assert.deepEqual(await host.rpc("mesh.peers"), result.structuredContent);
});

test("a live subscriber recovers a team plan after settings reload without another dispatch",async t => {
  const node = await startNode(t,"tcp");
  const settings = {nodeTransport:"tcp",nodePort:node.server.address().port};
  const server = await serverHost(t,node.dataDir,{settings});
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready,true));
  const tool = (await server.open()).tools.find(item=>item.name==="mesh_plan_run");
  const plan = await server.execute(tool,{title:"Recovery",members:[{id:"qa",role:"QA",peerId:"builder"}],tasks:[]});
  const snapshots = [];
  t.after(await server.subscribe("mesh.events",next => snapshots.push(next)));
  assert.equal(snapshots.at(-1).runs[0].id,plan.structuredContent.id);
  const first = snapshots.at(-1);
  snapshots.length = 0;
  await server.update(settings);
  await t.waitFor(() => assert.equal(snapshots.at(-1)?.runs?.[0]?.id,plan.structuredContent.id),{timeout:1500});
  assert.equal(first.streamId, snapshots.at(-1).streamId);
  assert.ok(first.revision < snapshots.at(-1).revision);
});
