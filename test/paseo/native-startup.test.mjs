import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import * as os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as core from "@agentmesh/core";
import { serverHost } from "./host.mjs";
import { clientHost, expectText, press, props, visible } from "./client-host.mjs";

const directory = {
  self: { serverId: "srv_local", label: "Local" },
  hosts: [{ serverId: "srv_worker", registrationId: "r_1", label: "Build Linux", status: "online", enabled: true,
    metadata: { "agentmesh.peerId": "CANARY" }, targetDescription: "ssh://CANARY" }],
};
const paseo = { hosts: { list: async () => directory } };

async function fixture(t, platform, settings, override = false) {
  const home = await mkdtemp(join(os.tmpdir(), "pn-start-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const blocked = [];
  const deny = name => () => { blocked.push(name); throw new Error("CANARY " + name); };
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise(resolve => socket.close(resolve)));
  const bridgePort = socket.address().port;
  const plugin = join(home, "plugins", "agentmesh");
  await mkdir(plugin, { recursive: true });
  // A previous install may have left files that must not be interpreted as consent.
  await writeFile(join(plugin, "peer-links.json"), "CANARY invalid Google state");
  if (platform === "darwin") {
    await mkdir(join(home, "Library", "Application Support", "agentmesh-paseo"), { recursive: true });
  }
  t.mock.method(globalThis, "fetch", deny("download"));
  const host = await serverHost(t, override ? join(home, "external") : null, {
    home, platform, arch: "arm64", paseo, settings: { bridgePort, ...settings }, execCommand: deny("CLI"),
    modules: {
      "node:os": { ...os, homedir: () => home, platform: () => platform },
      "node:child_process": { execFile: deny("powershell"), spawn: deny("spawn") },
      "./managed-runtime": { acquireRuntime: deny("runtime") },
      "@agentmesh/core": { ...core, AgentMeshClient: class { constructor() { deny("client")(); } },
        MeshTaskStore: { open: deny("store") }, startInspectionBridge: deny("bridge") },
    },
  });
  return { host, blocked, plugin, bridgePort };
}

for (const platform of ["win32", "linux", "darwin"]) {
  test("PN-01: " + platform + " defaults to Paseo without Google credentials, ports or runtime", async t => {
    const { host, blocked, plugin } = await fixture(t, platform);
    const status = await host.rpc("mesh.status");
    assert.equal(status.runtime, "paseo");
    assert.equal(status.ready, true);
    assert.equal(status.self.serverId, "srv_local");
    assert.equal(status.localPeerId, undefined);
    const snapshot = await host.rpc("mesh.peers");
    assert.deepEqual(snapshot.nodes.map(n => n.serverId), ["srv_local", "srv_worker"]);
    assert.deepEqual(snapshot.peers, []);
    assert.doesNotMatch(JSON.stringify(snapshot), /CANARY|ssh:/);
    const { tools, appendSystemPrompt } = await host.open();
    assert.deepEqual(tools.map(t => t.name), ["mesh_discover_peers"]);
    assert.match(appendSystemPrompt.join(" "), /Paseo Native/);
    const response = await host.execute(tools[0]);
    assert.equal(response.isError, false);
    assert.deepEqual(response.structuredContent.nodes, snapshot.nodes);
    assert.equal((await host.execute(tools[0], { type: "mcp" })).isError, true);
    const { checks } = await host.rpc("mesh.doctor");
    assert.deepEqual(checks.map(c => [c.check, c.ok]), [["Paseo Connected Hosts", true]]);
    assert.equal((await host.rpc("mesh.repair-node", { action: "status" })).state, "unavailable");
    assert.deepEqual(blocked, []);
    assert.equal(await readFile(join(plugin, "peer-links.json"), "utf8"), "CANARY invalid Google state");
    await assert.rejects(access(host.tokenFile), { code: "ENOENT" });
  });
}

test("PN-01: a Google failure stays scoped and turning it off overrides saved endpoints and environment", async t => {
  const { host, blocked, bridgePort } = await fixture(t, "win32", { nodeTransport: "tcp" }, true);
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).error?.code, "BRIDGE_UNAVAILABLE"));
  assert.deepEqual(blocked, ["client"]);
  assert.equal((await host.rpc("mesh.paseo-nodes", { includeCapabilities: false })).nodes[1].name, "Build Linux");
  await host.update({ enableGoogleAgentMesh: false, nodeTransport: "tcp", bridgePort });
  assert.equal((await host.rpc("mesh.status")).runtime, "paseo");
  assert.equal((await host.rpc("mesh.doctor")).checks[0].ok, true);
  assert.deepEqual(blocked, ["client"]);
});

test("PN-01: caller directory failure is distinct from empty and never falls back to Google", async t => {
  const { host, blocked } = await fixture(t, "linux");
  const empty = await host.rpc("mesh.peers", {}, { hosts: { list: async () => ({ hosts: [] }) } });
  assert.equal(empty.ready, true);
  assert.equal(empty.nodes.length, 1);
  assert.equal(empty.total, 0);
  for (const list of [async () => { throw new Error("CANARY"); }, async () => ({})]) {
    const operator = { hosts: { list } };
    const result = await host.rpc("mesh.peers", {}, operator);
    assert.equal(result.ready, false);
    assert.equal(result.error.code, "PASEO_HOSTS_UNAVAILABLE");
    assert.deepEqual(result.peers, []);
    assert.doesNotMatch(JSON.stringify(result), /CANARY|Build Linux/);
    assert.equal((await host.rpc("mesh.doctor", {}, operator)).checks[0].ok, false);
  }
  assert.deepEqual(blocked, []);
});

for (const compact of [false, true]) {
  test("PN-01: native Overview and Machines display Paseo hosts without the old outage card · " + compact, async t => {
    const { host, blocked } = await fixture(t, compact ? "win32" : "linux");
    const ui = clientHost(t, host.rpc);
    const view = await ui.render(ui.screens.get("mesh").Component, props(compact));
    for (const tab of ["Overview", "Machines"]) {
      if (tab === "Machines") await press(view, tab);
      await expectText(t, view, /Build Linux/);
      assert.doesNotMatch(visible(view), /Mesh unavailable|BRIDGE_UNAVAILABLE|PERMISSIONS|Google AgentMesh|bridge.token|PowerShell|Looking for machines/);
    }
    assert.deepEqual(blocked, []);
  });
}
