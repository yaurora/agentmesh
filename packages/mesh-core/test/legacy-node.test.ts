import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { AgentMeshClient, MeshError, startLegacyNode } from "../src/index.js";
import { enrolledNode } from "./enrolled-node.js";

test("startLegacyNode restores only the existing enrolled node, including after a stale socket", {
  skip: !process.env.AGENTMESH_STOCK_BIN_DIR || process.platform === "win32", timeout: 65_000,
}, async t => {
  const { root, dataDir, nodePath, initial, hub, state } = await enrolledNode(t);
  const tokenPath = join(root, "bridge.token");
  await writeFile(tokenPath, "c".repeat(64), { mode: 0o600 });
  const config = { tokenPath, bridgePort: 7123, mcpServiceName: "paseo", a2aServiceName: "chat" };
  const input = { config, dataDir, nodePath, signal: t.signal, canStart: async () => true };
  const path = join(dataDir, "agentmesh-node.yaml");
  const service = { name: "paseo", type: "mcp", target_url: "http://127.0.0.1:7123/mcp", target_auth_path: tokenPath };
  const data = { version: "v1alpha1", labels: { runtime: "paseo", host: "fixture" }, services: [service],
    attenuation: { policies: ['deny if service("mcp", "paseo"), connection_peer_id($id), !($id == "other");'] } };
  const db = join(dataDir, "agent.db");
  const original = await readFile(db);
  const denied = (error: unknown) => error instanceof MeshError && error.code === "FORBIDDEN" && !error.message.includes(root);
  for (const bad of [{ ...data, services: [service, { ...service, name: "other", target_auth_path: "" }] },
    { ...data, services: [{ ...service, command: ["unsafe"] }] }, { ...data, acp: { enabled: true } },
    { ...data, services: [{ ...service, ingress: {} }] }]) {
    await writeFile(path, stringify(bad), { mode: 0o600 });
    await assert.rejects(startLegacyNode(input), denied);
  }
  const yaml = stringify(data);
  await writeFile(path, yaml);
  await chmod(db, 0o644);
  await assert.rejects(startLegacyNode(input), denied);
  await chmod(db, 0o600);
  assert.ok((await readFile(db)).equals(original));

  const socket = join(dataDir, "agentmesh.sock");
  const stale = spawn(process.execPath, ["-e",
    'require("node:net").createServer().listen("agentmesh.sock", () => process.exit(0))'],
    { cwd: dataDir, stdio: "ignore" });
  assert.equal((await once(stale, "close"))[0], 0);
  assert.ok((await lstat(socket)).isSocket());
  await chmod(socket, 0o600);
  const before = await lstat(socket);
  await assert.rejects(startLegacyNode({ ...input, canStart: async () => false }), denied);
  await assert.rejects(startLegacyNode({ ...input, canStart: async () => { throw new Error(root); } }), denied);
  assert.equal((await lstat(socket)).ino, before.ino);
  assert.ok((await readFile(db)).equals(original));
  const abort = new AbortController();
  const child = await startLegacyNode({ ...input, signal: abort.signal });
  t.after(() => child.stop());
  const client = new AgentMeshClient({ dataDir });
  t.after(() => client.stop());
  assert.equal(child.peerId, initial.value);
  await assert.rejects(startLegacyNode(input), denied);
  assert.equal((await client.meshInfo())?.peer_id, child.peerId);
  assert.equal((await client.meshInfo())?.attached_routers.length, 1);
  const addresses = (await client.networkInfo())!.listen_addresses;
  assert.ok(addresses.every(a => a === "/p2p-circuit" || a.startsWith("/ip4/127.0.0.1/tcp/")));
  abort.abort();
  await child.stop();
  assert.equal(await child.done, true);
  await child.stop();
  await assert.rejects(client.meshInfo());
  await state("export", "restored");
  const restored = JSON.parse(await readFile(join(root, "restored", "credential.json"), "utf8"));
  assert.equal(restored.control_plane_url, "https://127.0.0.1:" + hub.value);
  assert.equal(await readFile(path, "utf8"), yaml);
  await hub.stop();
  await assert.rejects(startLegacyNode(input), (error: unknown) =>
    error instanceof MeshError && error.code === "UNREACHABLE" && !error.message.includes(root));
});
