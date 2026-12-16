import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

async function pair(t) {
  async function side(local, peerId) {
    const node = await startNode(t, "tcp", local);
    node.catalog.mcp = [{ peer_id: peerId, srv_name: "paseo" }];
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port };
    const host = await serverHost(t, node.dataDir, { settings });
    await t.waitFor(async () => assert.ok((await host.rpc("mesh.status")).ready));
    const target = { port: host.bridgePort, token: await readFile(host.tokenFile, "utf8") };
    const list = () => host.rpc("mesh.links", { local });
    const link = async () => (await list()).links.find(row => row.peerId === peerId);
    const act = (action, requestId) => host.rpc("mesh.trust", { local, peerId, service: "paseo", action, requestId });
    return { node, host, target, list, link, act, settings, path: "/mesh/" + peerId + "/mcp/paseo" };
  }
  const a = await side("alpha", "beta"), b = await side("beta", "alpha");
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
  await assert.rejects(a.host.rpc("mesh.trust", { local: "beta", peerId: "beta", service: "paseo", action: "check" }));
});

test("trust requires both operators, survives restart without live proof and can be revoked", async t => {
  const { a, b } = await pair(t);
  await assert.rejects(a.act("request"));
  await a.act("check");
  const { requestId, phase } = await a.act("request");
  assert.equal(phase, "outgoing");
  assert.equal((await b.link()).phase, "incoming");
  await assert.rejects(b.act("approve", "1f560a41-2f6e-4390-a64c-f9a24cf0740c"));
  assert.equal((await b.act("approve", requestId)).state, "trusted");
  const both = await Promise.all([a.act("check"), a.act("check")]);
  assert.deepEqual(both.map(r => r.state), ["trusted", "trusted"]);
  await a.host.update(a.settings);
  await t.waitFor(async () => assert.ok((await a.host.rpc("mesh.status")).ready));
  assert.equal((await a.link()).state, "offline");
  assert.equal((await a.act("check")).state, "trusted");
  assert.equal((await b.act("revoke", requestId)).phase, "none");
  assert.equal((await a.link()).phase, "none");
  await assert.rejects(b.act("approve", requestId));
  assert.equal((await a.act("check")).state, "connected");
  const next = await a.act("request");
  assert.notEqual(next.requestId, requestId);
  await b.act("decline", next.requestId);
  assert.equal((await a.link()).phase, "none");
});

test("denial clears live proof, withdrawal works locally when disconnected", async t => {
  const { a, b } = await pair(t);
  await a.act("check");
  const { requestId } = await a.act("request");
  await b.act("approve", requestId);
  a.node.faults.set(a.path, { status: 403 });
  assert.equal((await a.act("check")).state, "denied");
  assert.equal((await a.act("revoke", requestId)).phase, "none");
  assert.notEqual((await b.act("check")).state, "trusted");
});
