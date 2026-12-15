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
      return { stdout: JSON.stringify({ relayEnabled: true, url: "https://app.paseo.sh/#offer=private" }) };
    },
  });
  let saved;
  const hosts = {
    async list() { return { hosts: saved ? [saved] : [] }; },
    async add(input) {
      calls.push(input);
      saved = { source: { key: input.sourceKey }, metadata: input.metadata, serverId: "srv_b", registrationId: "r1" };
      return saved;
    },
    async update(id, patch) {
      calls.push(patch);
      if (!patch.replaceIdentity) return { ...saved, error: { code: "server_id_mismatch" } };
      return saved;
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
    connection: "https://app.paseo.sh/#offer=private", metadata: { "agentmesh.peerId": "builder" } });
  assert.equal((await local.rpc("mesh.pair", input)).status, "server_id_mismatch");
  assert.equal(calls.at(-1).replaceIdentity, undefined);
  await local.rpc("mesh.pair", { ...input, confirmServerId: "srv_b" });
  assert.equal(calls.at(-1).replaceIdentity, true);
  await local.rpc("mesh.unpair", { peerId: "builder" });
  assert.deepEqual(await local.rpc("mesh.paired"), { peerIds: [] });
  await remote.update({ ...network(b), pairing: { ...pairing, tailscaleUrl: "ws://100.75.1.2:6767", relay: false } });
  await t.waitFor(async () => assert.equal((await remote.rpc("mesh.status")).ready, true));
  assert.equal((await local.rpc("mesh.pair", input)).status, "paired");
  assert.equal((await remote.rpc("mesh.doctor")).checks.find(row => row.check === "Tailscale").ok, true);
  assert.equal(calls.at(-1).connection, "ws://100.75.1.2:6767");
  assert.equal(calls.filter(c => c === "offer").length, 3);
});
