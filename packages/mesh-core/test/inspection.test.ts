import assert from "node:assert/strict";
import { chmod, readFile, stat } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startInspectionBridge } from "../src/index.js";
import { clientCredentials, trustedCA } from "./certificates.js";
import { MemoryHost, secret, startNode } from "./seam.js";

test("only a private, persistent target_auth_path bearer opens the loopback bridge", async t => {
  const { dataDir, client } = await startNode(t, "tcp");
  const config = { dataDir, port: 0, host: new MemoryHost(), client, allowedProjectIds: [] };
  const path = join(dataDir, "bridge.token");
  const first = await startInspectionBridge(config);
  t.after(() => first.close());
  const token = await readFile(path, "utf8");
  assert.match(token, /^[a-f0-9]{64}$/);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(first.address.address, "127.0.0.1");
  const url = "http://127.0.0.1:" + first.address.port;
  for (const authorization of ["", token, "Bearer wrong", "Bearer " + "0".repeat(64)]) {
    const res = await fetch(url + "/mcp", { method: "POST", headers: { authorization }, body: "invalid" });
    assert.equal(res.status, 401);
    assert.ok(!(await res.text()).includes(token));
  }
  assert.equal((await fetch(url + "/other")).status, 401);
  await first.close();
  const second = await startInspectionBridge(config);
  t.after(() => second.close());
  assert.equal(await readFile(path, "utf8"), token);
  if (process.platform !== "win32") {
    await chmod(path, 0o644);
    await assert.rejects(startInspectionBridge(config), /0600/);
  }
});

async function pair(t: TestContext) {
  async function peer(id: string) {
    const node = await startNode(t, "tcp");
    const { dataDir, client } = node;
    await client.refresh();
    const host = new MemoryHost();
    host.providers = [id];
    const bridge = await startInspectionBridge({ dataDir, port: 0, host, client, allowedProjectIds: [id] });
    t.after(() => bridge.close());
    const token = await readFile(join(dataDir, "bridge.token"), "utf8");
    const address = node.server.address();
    assert.ok(address && typeof address !== "string");
    const post = (path: string, body: object) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      request({
        ...clientCredentials, ca: trustedCA, hostname: "127.0.0.1", port: address.port,
        path, method: "POST", agent: false, headers: {
          "X-Mesh-Authentication": "Bearer " + secret,
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        },
      }, async res => {
        let data = "";
        for await (const chunk of res) data += chunk;
        resolve({ status: res.statusCode!, body: data && JSON.parse(data) });
      }).on("error", reject).end(JSON.stringify(body));
    });
    return { node, post, host, target: { port: bridge.address.port, token } };
  }
  const a = await peer("alpha");
  const b = await peer("beta");
  const toB = "/mesh/beta/mcp/paseo";
  const toA = "/mesh/alpha/mcp/paseo";
  a.node.targets.set(toB, b.target);
  b.node.targets.set(toA, a.target);
  return { a, b, toA, toB };
}

test("both mesh routes negotiate stateless Streamable HTTP and advertise only inspection", async t => {
  const { a, b, toA, toB } = await pair(t);
  for (const [caller, path] of [[a, toB], [b, toA]] as const) {
    const rpc = { jsonrpc: "2.0", id: 1 };
    const init = await caller.post(path, { ...rpc, method: "initialize", params: {
      protocolVersion: "2025-11-25", clientInfo: { name: "test", version: "1" }, capabilities: {},
    } });
    assert.equal(init.status, 200);
    assert.deepEqual(init.body.result.capabilities, { tools: {} });
    assert.equal(init.body.result.protocolVersion, "2025-11-25");
    assert.equal((await caller.post(path, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const list = await caller.post(path, { ...rpc, method: "tools/list" });
    assert.deepEqual(list.body.result.tools.map((tool: { name: string }) => tool.name),
      ["mesh_node_info", "mesh_list_projects", "mesh_list_workspaces"]);
  }
});

function call(name: string, args = {}) {
  return { jsonrpc: "2.0", id: "request", method: "tools/call", params: { name, arguments: args } };
}

test("inspection limits capabilities, projects and workspaces to the target host allowlist", async t => {
  const { a, b, toA, toB } = await pair(t);
  for (const [caller, path, projectId] of [[a, toB, "beta"], [b, toA, "alpha"]] as const) {
    const projects = [{ projectId, name: projectId }];
    const info = await caller.post(path, call("mesh_node_info"));
    assert.deepEqual(info.body.result.structuredContent.allowlistedProjects, projects);
    assert.deepEqual(info.body.result.structuredContent.providers, [projectId]);
    const list = await caller.post(path, call("mesh_list_projects"));
    assert.deepEqual(list.body.result.structuredContent, { projects });
    const spaces = await caller.post(path, call("mesh_list_workspaces", { projectId }));
    assert.deepEqual(spaces.body.result.structuredContent.workspaces, [
      { workspaceId: projectId + "-1", name: "work", projectId, branch: "main" },
    ]);
    for (const response of [info, list, spaces]) {
      assert.equal(response.body.id, "request");
      assert.doesNotMatch(JSON.stringify(response.body), /private|secret|rootPath|remoteOrigin|cwd/);
    }
  }
});

test("untrusted callers, paths and out-of-scope projects fail closed", async t => {
  const { a, b, toB } = await pair(t);
  for (const args of [{}, { projectId: "alpha" }, { projectId: "/private" }, { projectId: "beta", cwd: "/private" }]) {
    assert.equal((await a.post(toB, call("mesh_list_workspaces", args))).status, 403);
  }
  assert.equal((await a.post(toB, call("mesh_node_info", { path: "/private" }))).status, 403);
  const response = await fetch("http://127.0.0.1:" + b.target.port + "/mcp", {
    method: "POST", body: JSON.stringify(call("mesh_list_projects")),
    headers: { authorization: "Bearer " + b.target.token, "content-type": "application/json", "x-peer-id": "../spoof" },
  });
  assert.equal(response.status, 403);
  b.node.faults.set("/readyz", { status: 503 });
  await assert.rejects(b.node.client.refresh());
  assert.equal((await a.post(toB, call("mesh_list_projects"))).status, 503);
  b.target.token = "wrong";
  assert.equal((await a.post(toB, call("mesh_list_projects"))).status, 401);
});
