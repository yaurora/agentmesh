import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

const remotes = {
  "/repos/app": "remote.origin.url git@github.com:Acme/App.git\n",
  "/src/app-clone": "remote.origin.url https://github.com/acme/app\nremote.fork.url https://github.com/me/app.git\n",
  "/src/docs": "remote.origin.url https://example.org/acme/docs.git\n",
};

async function pair(t) {
  async function side(local, peerId, projects) {
    const node = await startNode(t, "tcp", local);
    node.catalog.mcp = [{ peer_id: peerId, srv_name: "paseo" }];
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port };
    const paseo = { projects: { async list() {
      return { projects: projects.map(([projectId, projectRootPath]) => ({ projectId, projectDisplayName: projectId.toUpperCase(), projectRootPath })) };
    } } };
    const host = await serverHost(t, node.dataDir, { settings, paseo,
      async execCommand(command, args, { cwd }) {
        assert.deepEqual([command, args[0]], ["git", "config"]);
        return { stdout: remotes[cwd] ?? "" };
      } });
    await t.waitFor(async () => assert.ok((await host.rpc("mesh.status")).ready));
    const target = { port: host.bridgePort, token: await readFile(host.tokenFile, "utf8") };
    const list = () => host.rpc("mesh.links", { local });
    const link = async () => (await list()).links.find(row => row.peerId === peerId);
    const act = (action, requestId, extra = {}) => host.rpc("mesh.trust", { local, peerId, service: "paseo", action, requestId, ...extra });
    return { node, host, target, list, link, act, settings, path: "/mesh/" + peerId + "/mcp/paseo" };
  }
  const a = await side("alpha", "beta", [["app", "/repos/app"]]);
  const b = await side("beta", "alpha", [["clone", "/src/app-clone"], ["docs", "/src/docs"]]);
  a.node.targets.set(a.path, b.target);
  b.node.targets.set(b.path, a.target);
  return { a, b };
}

test("discovery is passive, only a matching live peer answers the connection challenge", async t => {
  const { a, b } = await pair(t);
  assert.deepEqual((await a.list()).links, []);
  assert.ok(!a.node.requests.includes(a.path));
  assert.equal((await a.act("check")).state, "connected");
  assert.equal((await a.link()).state, "connected");
  assert.deepEqual((await b.list()).links, []);
  a.node.targets.set(a.path, a.target);
  assert.equal((await a.act("check")).state, "denied");
  assert.equal((await a.link()).state, "denied");
  await assert.rejects(a.act("connect", undefined, { level: "approval" }), /refused/);
  await assert.rejects(a.host.rpc("mesh.trust", { local: "beta", peerId: "beta", service: "paseo", action: "check" }));
});

test("one connect asks the other owner, who accepts with Git-matched projects preselected and is notified both ways", async t => {
  const { a, b } = await pair(t);
  await assert.rejects(a.act("connect"), /trust/);
  const { requestId, phase, level } = await a.act("connect", undefined, { level: "unattended", projects: ["app"] });
  assert.deepEqual([phase, level], ["outgoing", "unattended"]);
  const incoming = await b.link();
  assert.deepEqual([incoming.phase, incoming.level, incoming.suggested], ["incoming", "unattended", ["clone"]]);
  assert.deepEqual((await b.list()).projects, [{ id: "clone", name: "CLONE" }, { id: "docs", name: "DOCS" }]);
  assert.equal(JSON.stringify(await b.list()).includes("fingerprint"), false);
  assert.deepEqual(b.host.alerts.map(alert => [alert.title, alert.open]),
    [["alpha wants to connect", { type: "screen", screenId: "mesh", params: { view: "machines", peerId: "alpha" } }]]);
  assert.doesNotMatch(JSON.stringify(b.host.alerts), /app|clone|docs/i);
  await assert.rejects(b.act("approve", "1f560a41-2f6e-4390-a64c-f9a24cf0740c", { projects: ["clone"] }));
  await assert.rejects(b.act("approve", requestId, { projects: ["app"] }), /Choose projects/);
  const accepted = await b.act("approve", requestId, { projects: ["clone"] });
  assert.deepEqual([accepted.state, accepted.projects, accepted.level], ["trusted", ["clone"], "unattended"]);
  assert.deepEqual(a.host.alerts.map(alert => alert.title), ["Connected to beta"]);
  const both = await Promise.all([a.act("check"), a.act("check")]);
  assert.deepEqual(both.map(r => r.state), ["trusted", "trusted"]);
  assert.deepEqual((await a.link()).projects, ["app"]);
  const shared = await b.act("access", requestId, { projects: ["clone", "docs"] });
  assert.deepEqual([shared.state, shared.projects], ["trusted", ["clone", "docs"]]);
  assert.equal((await b.link()).state, "trusted");
  await a.host.update(a.settings);
  await t.waitFor(async () => assert.ok((await a.host.rpc("mesh.status")).ready));
  assert.equal((await a.link()).state, "offline");
  assert.equal((await a.act("check")).state, "trusted");
  assert.equal((await b.act("revoke", requestId)).phase, "none");
  assert.equal((await a.link()).phase, "none");
  assert.equal(a.host.alerts.at(-1).title, "beta disconnected");
  await assert.rejects(b.act("approve", requestId));
});

test("connecting without a project grant offers no Git matches", async t => {
  const { a, b } = await pair(t);
  await a.act("connect", undefined, { level: "approval", projects: [] });
  assert.deepEqual((await b.link()).suggested, []);
});

test("a decline notifies the requester and pauses repeat requests without blaming the mesh", async t => {
  const { a, b } = await pair(t);
  const { requestId } = await a.act("connect", undefined, { level: "approval" });
  await b.act("decline", requestId);
  assert.equal((await a.link()).phase, "none");
  assert.equal(a.host.alerts.at(-1).title, "beta declined your request");
  await assert.rejects(a.act("connect", undefined, { level: "approval" }), /declined recently/);
  assert.equal((await a.link()).state, "connected");
  assert.equal((await b.link()).phase, "none");
  assert.equal(b.host.alerts.length, 1);
});

test("denial clears live proof, withdrawal works locally when disconnected", async t => {
  const { a, b } = await pair(t);
  const { requestId } = await a.act("connect", undefined, { level: "approval" });
  await b.act("approve", requestId);
  a.node.faults.set(a.path, { status: 403 });
  assert.equal((await a.act("check")).state, "denied");
  assert.equal((await a.act("revoke", requestId)).phase, "none");
  assert.notEqual((await b.act("check")).state, "trusted");
});
