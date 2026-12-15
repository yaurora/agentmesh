import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("two Paseo peers register only fresh approved offers and confirm identity changes before replacement", async t => {
  const a = await startNode(t, "tcp", "alice");
  const b = await startNode(t, "tcp", "builder");
  const network = node => ({ nodeTransport: "tcp", nodePort: node.server.address().port });
  const pairing = { mode: "manual-approval", approvedPeerIds: ["alice"], relay: true };
  const calls = [];
  const remote = await serverHost(t, b.dataDir, {
    settings: { ...network(b), pairing },
    async execCommand(_, args) {
      if (args[0] === "--version") return { stdout: "0.21.3" };
      if (args[1] === "status") return { stdout: JSON.stringify({ serverId: "srv_b",
        tailscale: { ip: "100.75.1.2" }, relay: { enabled: true } }) };
      assert.deepEqual(args, ["daemon", "pair", "--relay", "--json"]);
      calls.push("offer");
      const url = "https://app.paseo.sh/#offer=private" + calls.filter(c => c === "offer").length;
      return { stdout: JSON.stringify({ relayEnabled: true, url }) };
    },
  });
  let saved;
  let reportedServerId;
  const hosts = {
    async list() { return { hosts: saved ? [saved] : [] }; },
    async add(input) {
      calls.push(input);
      saved = { source: { key: input.sourceKey }, metadata: input.metadata, serverId: "srv_b", registrationId: "r1" };
      return saved;
    },
    async update(id, patch) {
      calls.push(patch);
      if (patch.enabled === false) return { ...saved, enabled: false };
      if (!patch.replaceIdentity) return { ...saved, error: { code: "server_id_mismatch" } };
      return reportedServerId !== undefined ? { ...saved, serverId: reportedServerId } : saved;
    },
    async remove(id) { assert.equal(id, "r1"); saved = undefined; },
  };
  const local = await serverHost(t, a.dataDir, { settings: network(a), paseo: { hosts } });
  for (const h of [remote, local]) await t.waitFor(async () => assert.equal((await h.rpc("mesh.status")).ready, true));
  assert.equal((await remote.rpc("mesh.doctor")).checks.find(row => row.check === "Paseo relay").ok, true);
  assert.doesNotMatch((await remote.rpc("mesh.generate-node-config")).yaml, /offer=|alice|srv_b/);
  a.targets.set("/mesh/builder/mcp/memory", { port: remote.bridgePort, token: await readFile(remote.tokenFile, "utf8") });
  const input = { peerId: "builder", service: "memory" };
  const result = await local.rpc("mesh.pair", input);
  assert.equal(result.status, "paired");
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(calls[1], { sourceKey: "agentmesh:builder", label: "builder",
    connection: "https://app.paseo.sh/#offer=private1", metadata: { "agentmesh.peerId": "builder" } });
  const warning = await local.rpc("mesh.pair", input);
  assert.equal(warning.status, "server_id_mismatch");
  assert.doesNotMatch(JSON.stringify(warning), /private/);
  assert.equal(calls.at(-1).replaceIdentity, undefined);
  const confirm = { ...input, confirmServerId: "srv_b", confirmationId: warning.confirmationId };
  await local.rpc("mesh.pair", confirm);
  assert.deepEqual(calls.at(-1), { connection: "https://app.paseo.sh/#offer=private2", replaceIdentity: true });
  await assert.rejects(local.rpc("mesh.pair", confirm), /Refresh/);
  await local.rpc("mesh.unpair", { peerId: "builder" });
  assert.deepEqual(await local.rpc("mesh.paired"), { peerIds: [] });
  await remote.update({ ...network(b), pairing: { ...pairing, tailscaleUrl: "ws://100.75.1.2:6767", relay: false } });
  await t.waitFor(async () => assert.equal((await remote.rpc("mesh.status")).ready, true));
  assert.equal((await local.rpc("mesh.pair", input)).status, "paired");
  assert.equal((await remote.rpc("mesh.doctor")).checks.find(row => row.check === "Tailscale").ok, true);
  assert.equal(calls.at(-1).connection, "ws://100.75.1.2:6767");
  assert.equal(calls.filter(c => c === "offer").length, 2);

  const stale = await local.rpc("mesh.pair", input);
  const retry = { ...input, confirmServerId: stale.serverId, confirmationId: stale.confirmationId };
  const count = calls.length;
  saved.registrationId = "replacement";
  await assert.rejects(local.rpc("mesh.pair", retry), /Refresh/);
  assert.equal(calls.length, count);

  for (reportedServerId of ["unexpected", null]) {
    const fresh = await local.rpc("mesh.pair", input);
    await assert.rejects(local.rpc("mesh.pair", { ...input, confirmServerId: fresh.serverId,
      confirmationId: fresh.confirmationId }), /identity/);
    assert.deepEqual(calls.at(-1), { enabled: false });
  }
});
