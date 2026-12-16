import assert from "node:assert/strict";
import { test } from "node:test";
import { serverHost, entry } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("ADR-0010 retires gateway launch wrap: legacy settings are ignored cleanly and never fail launches", async t => {
  const node = await startNode(t, "tcp");
  const settings = {
    nodeTransport: "tcp",
    nodePort: node.server.address().port,
    nodePath: process.execPath + "-missing",
    nodeDataDir: node.dataDir,
    enableGatewayWrap: true,
    exposeRawMeshMcp: true,
  };
  const host = await serverHost(t, node.dataDir, { settings });
  assert.equal(host.definition.schema.safeParse({ nodePath: "agentmesh-node" }).success, false);
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));

  // Even with legacy enableGatewayWrap=true and missing nodePath, launch never wraps and never fails
  const history = await host.open({ purpose: "history", env: { EXISTING: "1" } });
  assert.equal(history.wrap, undefined);
  assert.deepEqual(history.env, { EXISTING: "1" });
  assert.deepEqual(history.mcpServers, {});

  const launch = await host.open({ metadata: { "agentmesh.wrap": true } }, { tools: false });
  assert.equal(launch.wrap, undefined);

  // Another plugin's wrap stays untouched
  const other = await host.open({ wrap: ["/other"] });
  assert.deepEqual(other.wrap, ["/other"]);
});

test("raw MCP targets the plugin socket only on unwrapped interactive opens", { skip: process.platform === "win32" }, async t => {
  const node = await startNode(t, "unix");
  const settings = { nodeDataDir: node.dataDir, nodePath: process.execPath, exposeRawMeshMcp: true };
  const host = await serverHost(t, node.dataDir, { settings });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  assert.deepEqual((await host.open()).mcpServers.agentmesh, {
    type: "stdio", command: process.execPath, args: ["mcp-stdio", "--data-dir", node.dataDir, "--auto-start=false"],
  });
  for (const fields of [{ wrap: ["/other"] }, { purpose: "history" }]) {
    assert.deepEqual((await host.open(fields)).mcpServers, {});
  }
  assert.deepEqual((await host.open({}, { mcpServers: false })).mcpServers, {});
  const mcpServers = { agentmesh: { type: "stdio", command: "other" } };
  assert.deepEqual((await host.open({ mcpServers })).mcpServers, mcpServers);
  await host.update({ ...settings, nodeDataDir: node.dataDir + "-absent" });
  assert.deepEqual((await host.open()).mcpServers, {});
});

test("ADR-0010 registers no gateway wrap composer control", async t => {
  const registered = [];
  const add = () => () => {};
  const dispose = entry("index.client.tsx", {
    "@getpaseo/plugin/client": {},
    "@getpaseo/plugin/client/ui": {},
    "react-native": {},
  })({
    onNotificationOpen: add, addWorkspacePanel: add, addComposerPillItem: add,
    addScreen: add, addSidebarHeaderItem: add, addSettingsScreen: add,
    addComposerItem(control) { registered.push(control); return () => {}; },
  });
  t.after(dispose);
  assert.deepEqual(registered, []);
});

test("mesh.status surfaces the live gateway status cleanly and redacts untrusted session payloads", async t => {
  const node = await startNode(t, "tcp");
  const host = await serverHost(t, node.dataDir, { settings: { nodeTransport: "tcp", nodePort: node.server.address().port } });
  const route = "/gateway/session-status";
  node.faults.set(route, { status: 200, body: { mode: "GATEWAY_MODE_BOTH", biscuit: "secret" } });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  assert.deepEqual(await host.rpc("mesh.status"), { ready: true, localPeerId: "local", zone: "both" });
  node.faults.set(route, { status: 403, body: "secret" });
  const denied = await host.rpc("mesh.status");
  assert.equal(denied.zone, undefined);
  assert.equal(denied.zoneError.code, "FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(denied), /secret/);
});
