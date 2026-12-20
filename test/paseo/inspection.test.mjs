import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { freePort, serverHost } from "./host.mjs";

test("mesh host settings default to no projects and accept only non-secret local endpoints", async t => {
  const { definition } = await serverHost(t);
  assert.equal(definition.id, "mesh");
  assert.equal(definition.scope, "host");
  assert.equal(definition.version, 3);
  assert.deepEqual(definition.schema.parse({}), {
    nodeTransport: "auto", nodePort: 8080, nodeDataDir: null,
    bridgePort: 6780, paseoPort: null, allowedProjectIds: [], projectBindings: [], recovery: [],
    exposeRawMeshMcp: false,
    allowCloneMissingRepos: false, pushToSharedRemote: false,
    pairing: { mode: "off", approvedPeerIds: [], trustedRoles: [], tailscaleUrl: null, relay: false },
    nodePath: null, paseoPath: null, nodeConfigPath: null,
    mcpServiceName: "paseo", a2aServiceName: "paseo-a2a", defaultProvider: "codex", defaultModel: null,
    toolPolicy: { preapproved: [], unmatched: "deny" },
  });
  for (const invalid of [
    { bridgePort: 0 }, { nodePort: 65536 }, { paseoPort: "example.org" }, { token: "private" },
    { recovery: [{ peerId: "builder", projectId: "repo", repositoryId: "project", mode: "auto" }] },
    { allowedProjectIds: ["../outside"] }, { nodeTransport: "http" },
  ]) assert.equal(definition.schema.safeParse(invalid).success, false);
});

function api(name) {
  return {
    projects: { async list() {
      return { projects: ["repo", "hidden"].map(projectId => ({
        projectId, projectDisplayName: name, projectRootPath: "/private",
      })) };
    } },
    workspaces: { async list({ filter }) {
      return { entries: [{ id: "ws1", projectId: filter.projectId, name: "workspace", projectRootPath: "/private" }],
        pageInfo: { hasMore: false } };
    } },
    providers: { async listModes() { return { modes: [{ id: "auto-review" }] }; }, async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; } },
    config: { async get() { return { config: { agentProfiles: [{ id: "review", env: { TOKEN: "secret" } }] } }; } },
    async dispose() { assert.fail("Plugin must never dispose the shared host API"); },
  };
}

async function inspectionHost(t, dataDir, options) {
  const home = await mkdtemp(join(tmpdir(), "mesh-inspection-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "plugins", "agentmesh");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const machine = { local: "local", peerId: "inspector", name: "Inspector", service: "paseo",
    introducedAt: 1, introducedBy: "registry", projects: ["repo"] };
  await writeFile(join(dir, "mesh-machines.json"), JSON.stringify({ machines: [machine], removed: [] }), { mode: 0o600 });
  return serverHost(t, dataDir, { ...options, home });
}

async function inspect(host, name, args = {}, port = host.bridgePort, peerId = "inspector") {
  const token = await readFile(host.tokenFile, "utf8");
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers: { ...(peerId && { "x-peer-id": peerId }), authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.json();
  return { status: response.status, data: body.result?.structuredContent, body };
}

async function ready(host, port = host.bridgePort) {
  const result = await inspect(host, "mesh_list_projects", {}, port);
  assert.equal(result.status, 200);
  return result.data.projects;
}

test("hook-supplied API serves only allowed projects and live changes revoke access and move the listener", async t => {
  const node = await startNode(t, "tcp");
  const network = { nodeTransport: "tcp", nodePort: node.server.address().port };
  const host = await inspectionHost(t, node.dataDir, { paseo: api("shared"), settings: network });
  await host.open();
  await t.waitFor(async () => assert.deepEqual(await ready(host), []), { timeout: 2000 });
  assert.equal((await inspect(host, "mesh_list_workspaces", { projectId: "repo" })).status, 403);
  assert.equal((await inspect(host, "mesh_node_info")).data.supportsNativePairing, false);
  const port = await freePort();
  await host.update({ ...network, bridgePort: port, allowedProjectIds: ["repo"], pairing: { mode: "manual-approval" } });
  await assert.rejects(ready(host), /fetch failed/);
  await t.waitFor(async () => assert.deepEqual(await ready(host, port), [{ name: "shared", projectId: "repo" }]));
  assert.equal((await inspect(host, "mesh_list_projects", {}, port, null)).status, 403);
  const info = await inspect(host, "mesh_node_info", {}, port);
  assert.equal(info.data.supportsNativePairing, true);
  assert.deepEqual(info.data.profiles, [{ id: "review" }]);
  assert.deepEqual(info.data.providers, ["codex"]);
  assert.doesNotMatch(JSON.stringify(info.body), /secret|private|hidden/);
  const spaces = await inspect(host, "mesh_list_workspaces", { projectId: "repo" }, port);
  assert.deepEqual(spaces.data.workspaces, [{ workspaceId: "ws1", projectId: "repo", name: "workspace" }]);
  await host.update({ ...network, bridgePort: port });
  await t.waitFor(async () => assert.deepEqual(await ready(host, port), []));
  await host.update({ bridgePort: -1 });
  await assert.rejects(ready(host, port), /fetch failed/);
  assert.equal((await host.rpc("mesh.status")).error.code, "INVALID_SETTINGS");
  assert.equal((await host.rpc("mesh.peers")).error.code, "INVALID_SETTINGS");
});

test("cold calls share one lazy loopback connection and subsequent calls prefer the callback API", async t => {
  const node = await startNode(t, "tcp");
  const events = [];
  const host = await inspectionHost(t, node.dataDir, {
    settings: { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"] },
    paseo: api("shared"),
    async execCommand(command, args) {
      events.push([command, ...args]);
      return { stdout: JSON.stringify({ listen: "0.0.0.0:7788" }) };
    },
    createPaseoClient(options) {
      events.push(options.url);
      return {
        ...api("cold"),
        async connect() { events.push("connect"); },
        async close() { events.push("close"); },
      };
    },
  });
  await t.waitFor(() => assert.ok(node.requests.includes("/mesh/identity")));
  assert.deepEqual(events, []);
  await t.waitFor(async () => {
    const rows = await Promise.all([ready(host), ready(host)]);
    assert.deepEqual(rows.map(row => row[0].name), ["cold", "cold"]);
  }, { timeout: 2000 });
  const connected = [["paseo", "daemon", "status", "--json"], "ws://127.0.0.1:7788/ws", "connect"];
  assert.deepEqual(events, connected);
  await host.rpc("mesh.status");
  assert.equal((await ready(host))[0].name, "shared");
  await host.dispose();
  assert.deepEqual(events, [...connected, "close"]);
  await assert.rejects(ready(host), /fetch failed/);
});

test("explicit Paseo port skips CLI resolution and failed connections close without leaking credentials", async t => {
  const node = await startNode(t, "tcp");
  const calls = [];
  const logs = [];
  for (const method of ["log", "error", "warn", "info", "debug"]) {
    t.mock.method(console, method, (...values) => logs.push(values));
  }
  const secret = "Bearer synthetic-token api-token=never-print";
  const host = await inspectionHost(t, node.dataDir, {
    settings: { nodeTransport: "tcp", nodePort: node.server.address().port, paseoPort: 7700 },
    createPaseoClient(options) {
      calls.push(options.url);
      options.logger.error({ authorization: secret }, secret);
      return {
        async connect() { throw new Error(secret); },
        async close() { calls.push("closed"); },
      };
    },
  });
  await t.waitFor(async () => {
    const res = await inspect(host, "mesh_list_projects");
    assert.equal(res.status, 503);
    assert.match(res.body.error.message, /host/i);
    assert.doesNotMatch(JSON.stringify(res.body), /synthetic-token|never-print/);
  });
  assert.deepEqual(calls, ["ws://127.0.0.1:7700/ws", "closed"]);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-token|never-print/);
});

test("automatic transport on a Windows plugin host honors the configured TCP port", async t => {
  const node = await startNode(t, "tcp");
  const host = await inspectionHost(t, node.dataDir, {
    platform: "win32", paseo: api("shared"), settings: { nodePort: node.server.address().port },
  });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true), { timeout: 3000 });
  assert.deepEqual(await ready(host), []);
});

test("a failed bridge bind blocks delegation until the listener can be restored", async t => {
  const node = await startNode(t, "tcp");
  const network = { nodeTransport: "tcp", nodePort: node.server.address().port };
  const host = await serverHost(t, node.dataDir, { settings: network });
  await host.update({ ...network, bridgePort: network.nodePort });
  const failed = await host.rpc("mesh.status");
  assert.equal(failed.ready, false);
  assert.equal(failed.error.code, "BRIDGE_UNAVAILABLE");
  assert.match(failed.error.message, /bridge.token/);
  assert.equal((await host.rpc("mesh.peers")).error.code, failed.error.code);
  const launch = await host.open();
  const tool = launch.tools.find(item => item.name === "mesh_spawn_task");
  const reply = await host.execute(tool, {
    peerId: "builder", projectId: "alpha", workspaceId: "ws", title: "Task", prompt: "Review",
  });
  assert.equal(reply.isError, true);
  assert.match(reply.text, /bridge/i);
  assert.ok(!node.requests.includes("/oauth/token"));
  await host.update(network);
  await t.waitFor(async () => assert.ok((await host.rpc("mesh.status")).ready));
});
