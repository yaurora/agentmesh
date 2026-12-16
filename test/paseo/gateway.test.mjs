import assert from "node:assert/strict";
import { test } from "node:test";
import { serverHost, entry } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("gateway opt-in wraps active and history launches only with cached support and a resolved executable", async t => {
  const node = await startNode(t, "tcp");
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, nodePath: process.execPath, nodeDataDir: node.dataDir,
    enableGatewayWrap: true, exposeRawMeshMcp: true };
  let calls = 0;
  const host = await serverHost(t, node.dataDir, { settings, async execCommand(command, args) {
    assert.equal(command, settings.nodePath);
    assert.deepEqual(args, ["wrap", "--version"]);
    return { stdout: "wrap version codex-responses-v1\n" };
  }, paseo: { providers: { async snapshot() {
    calls++;
    return { entries: [{ provider: "codex", launchWrap: true }, { provider: "no", launchWrap: false }] };
  } } } });
  assert.equal(host.definition.schema.safeParse({ nodePath: "agentmesh-node" }).success, false);
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  const history = await host.open({ purpose: "history", env: { EXISTING: "1", AGENTMESH_DATA_DIR: "/wrong" } });
  assert.deepEqual(history.wrap, [process.execPath, "wrap", "--"]);
  assert.deepEqual(history.env, { EXISTING: "1", AGENTMESH_EXPECTED_CLIENT: "codex", AGENTMESH_DATA_DIR: node.dataDir });
  assert.deepEqual(history.mcpServers, {});
  const launch = await host.open({}, { tools: false });
  assert.deepEqual(launch.wrap, history.wrap);
  assert.deepEqual(launch.mcpServers, {});
  await assert.rejects(host.open({ provider: "no" }), /launchWrap/);
  await assert.rejects(host.open({ wrap: ["/other"] }), /conflict/);
  assert.deepEqual((await host.open({}, { mcpServers: false })).mcpServers, {});
  const mcpServers = { paseo: { type: "stdio", command: "host" }, agentmesh: { type: "stdio", command: "other" } };
  assert.deepEqual((await host.open({ mcpServers })).mcpServers, mcpServers);
  const existing = { name: "mesh_spawn_task" };
  const [conflict, concurrent] = await Promise.allSettled([
    host.open({ wrap: ["/other"] }), host.open({ mcpServers, tools: [existing] }),
  ]);
  assert.equal(conflict.status, "rejected");
  assert.equal(concurrent.status, "fulfilled");
  assert.deepEqual(concurrent.value.mcpServers, mcpServers);
  assert.deepEqual(concurrent.value.tools.filter(tool => tool.name === existing.name), [existing]);
  assert.equal(calls, 1);
  await host.update({ ...settings, enableGatewayWrap: false, exposeRawMeshMcp: false });
  assert.equal((await host.open()).wrap, undefined);
  assert.deepEqual((await host.open({ metadata: { "agentmesh.wrap": true } })).wrap, history.wrap);
  await host.update({ ...settings, nodePath: process.execPath + "-missing" });
  await assert.rejects(host.open(), /executable/);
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

test("wrapped Codex refuses an environment-only wrapper before launching", async t => {
  const node = await startNode(t, "tcp");
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, nodePath: process.execPath };
  const host = await serverHost(t, node.dataDir, {
    settings,
    paseo: { providers: { snapshot: async () => ({ entries: [
      { provider: "codex", launchWrap: true }, { provider: "claude", launchWrap: true },
    ] }) } },
    async execCommand() { return { stdout: "agentmesh-node version devel" }; },
  });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  const metadata = { "agentmesh.wrap": true };
  await assert.rejects(host.open({ metadata }), /Codex.*patch/);
  assert.equal((await host.open()).wrap, undefined);
  assert.deepEqual((await host.open({ provider: "claude", metadata })).wrap, [process.execPath, "wrap", "--"]);
});

test("mesh.status surfaces the live gateway mode and redacts untrusted session payloads", async t => {
  const node = await startNode(t, "tcp");
  const host = await serverHost(t, node.dataDir, { settings: { nodeTransport: "tcp", nodePort: node.server.address().port } });
  const route = "/gateway/session-status";
  node.faults.set(route, { status: 200, body: { mode: "GATEWAY_MODE_BOTH", biscuit: "secret" } });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  assert.deepEqual(await host.rpc("mesh.status"), { ready: true, localPeerId: "local", zone: "both" });
  node.faults.set(route, { status: 200, body: {
    mode: "GATEWAY_MODE_MESH", org_locked: true, mesh_model_count: 3,
    providers: [{ name: "private", models: ["sensitive"] }], sessions: [{ cwd: "/private" }], ui_url: "secret",
  } });
  assert.deepEqual(await host.rpc("mesh.status"), {
    ready: true, localPeerId: "local", zone: "mesh", orgLocked: true, providerCount: 1, meshModelCount: 3,
  });
  node.faults.set(route, { status: 200, body: { mode: "offline", mesh_model_count: 3 } });
  assert.deepEqual(await host.rpc("mesh.status"), { ready: true, localPeerId: "local", zone: "offline" });
  node.faults.set(route, { status: 200, body: { mode: "mesh", org_locked: "false" } });
  assert.equal((await host.rpc("mesh.status")).zoneError.code, "INVALID_RESPONSE");
  node.faults.set(route, { status: 403, body: "secret" });
  const denied = await host.rpc("mesh.status");
  assert.equal(denied.zone, undefined);
  assert.equal(denied.zoneError.code, "FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(denied), /secret/);
});

import { act, createElement as h } from "react";
import { create } from "react-test-renderer";

test("composer mounts twice without writing until the user changes the wrap toggle", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const changes = [];
  const composer = { agent: { metadata: {} }, async setMetadata(patch) { changes.push(patch); } };
  let item;
  const add = () => () => {};
  const dispose = entry("index.client.tsx", {
    "@getpaseo/plugin/client": { useComposer: () => composer },
    "@getpaseo/plugin/client/ui": { Toggle: "Toggle" },
    "react-native": {},
  })({ onNotificationOpen: add, addWorkspacePanel: add, addComposerPillItem: add, addScreen: add, addSidebarHeaderItem: add, addSettingsScreen: add,
    addComposerItem(control) { item = control; return () => {}; } });
  t.after(dispose);
  assert.equal(item.id, "mesh-wrap-toggle");
  let tree;
  await act(async () => { tree = create([h(item.Component, { key: "a" }), h(item.Component, { key: "b" })]); });
  t.after(() => act(() => tree.unmount()));
  assert.deepEqual(changes, []);
  const toggle = tree.root.findAllByType("Toggle")[0];
  await toggle.props.onValueChange({ value: true });
  await toggle.props.onValueChange({ value: false });
  assert.deepEqual(changes, [{ "agentmesh.wrap": true }, { "agentmesh.wrap": null }]);
});

test("a cold open cannot silently bypass the saved gateway requirement", async t => {
  const host = await serverHost(t, undefined, {
    settings: { enableGatewayWrap: true, nodePath: process.execPath },
    paseo: { providers: { snapshot: () => new Promise(() => {}) } },
  });
  await assert.rejects(host.open(), /launchWrap/);
});
