import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { stringify } from "yaml";
import { legacyHubReachable, relocatedCredential } from "../src/client/local-enrollment.js";
import { AgentMeshClient, MeshError, startLegacyNode } from "../src/index.js";
import { enrolledNode, hubCertificate } from "./enrolled-node.js";

const router = "a".repeat(52);
const info = (id: string, tag = 34) => {
  const address = Buffer.from("/ip4/127.0.0.1/tcp/443/p2p/" + id);
  return Buffer.concat([Buffer.from([tag, address.length]), address]);
};

test("exported credentials retain renewal and trust metadata during address repair", () => {
  const key = Buffer.alloc(32).toString("base64");
  const original = {
    control_plane_url: "https://localhost:4433", biscuit: "YQ==", expire_time: "2027-01-01T00:00:00Z",
    router_addresses: ["/dns4/localhost/tcp/4444/p2p/" + router],
    issued_under_keys: [key], trusted_keys: [{ public_key: key, metadata: "preserve" }],
  };
  assert.deepEqual(relocatedCredential(original, original.control_plane_url, router), {
    ...original, router_addresses: ["/dns/localhost/tcp/4444/p2p/" + router],
  });
  const next = "https://hub.local:4433";
  assert.deepEqual(relocatedCredential(original, next, router), {
    ...original, control_plane_url: next, router_addresses: ["/dns/hub.local/tcp/4433/p2p/" + router],
  });
  assert.throws(() => relocatedCredential(original, next, "another"));
  assert.throws(() => relocatedCredential({ ...original, oidc_session: "unsupported" }, next, router));
});

test("hub discovery tries the other answer when the first localhost route refuses", async t => {
  const addresses = await lookup("localhost", { all: true, order: "ipv4first" });
  if (addresses[0]?.family !== 4 || !addresses.some(a => a.address === "::1")) return t.skip("Needs dual-stack localhost");
  const tls = hubCertificate();
  const server = createServer(tls, (_, response) => response.end(info(router)));
  server.listen(0, "::1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "https://localhost:" + address.port;
  assert.equal(await legacyHubReachable(origin, new X509Certificate(tls.cert), router, t.signal), true);
});

test("a stalled hub cannot consume the startup budget and only the enrolled router counts", async t => {
  const tls = hubCertificate();
  let payload: Buffer | undefined;
  const server = createServer(tls, (_, response) => { if (payload) response.end(payload); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "https://127.0.0.1:" + address.port;
  const ca = new X509Certificate(tls.cert);
  const budget = AbortSignal.timeout(5_000);
  assert.equal(await legacyHubReachable(origin, ca, router, budget), false);
  assert.equal(budget.aborted, false);
  payload = info(router, 42); // banned_peer_ids is not a router advertisement
  assert.equal(await legacyHubReachable(origin, ca, router, t.signal), false);
  payload = info(router + "b");
  assert.equal(await legacyHubReachable(origin, ca, router, t.signal), false);
  payload = Buffer.concat([info(router), Buffer.from([34, 128])]);
  assert.equal(await legacyHubReachable(origin, ca, router, t.signal), false);
  payload = Buffer.concat([info("other"), info(router)]);
  assert.equal(await legacyHubReachable(origin, ca, router, t.signal), true);
  assert.equal(await legacyHubReachable(origin, new X509Certificate(hubCertificate().cert), router, t.signal), false);
});

function lanAddress() {
  for (const rows of Object.values(networkInterfaces())) {
    for (const row of rows ?? []) {
      if (!row.internal && row.family === "IPv4" && /^192\.168\.\d+\.\d+$/.test(row.address)) return row.address;
    }
  }
}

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
  assert.equal(restored.control_plane_url, "https://localhost:" + hub.value);
  assert.equal(await readFile(path, "utf8"), yaml);
  await hub.stop();
  await assert.rejects(startLegacyNode(input), (error: unknown) =>
    error instanceof MeshError && error.code === "UNREACHABLE" && !error.message.includes(root));
});

test("legacy hub lookup times out instead of hanging on an unresolved .local name", {
  skip: !process.env.AGENTMESH_STOCK_BIN_DIR || process.platform === "win32", timeout: 15_000,
}, async t => {
  const { dataDir, hub, state, root } = await enrolledNode(t, false, [], ["missing-hub.local"]);
  await state("export", "now");
  const credential = JSON.parse(await readFile(join(root, "now", "credential.json"), "utf8"));
  const router = /\/p2p\/([A-Za-z0-9]+)$/.exec(credential.router_addresses[0])?.[1];
  assert.ok(router);
  const ca = new X509Certificate(await readFile(join(dataDir, "hub.crt")));
  const started = Date.now();
  assert.equal(await legacyHubReachable("https://missing-hub.local:" + hub.value, ca, router, t.signal), false);
  assert.ok(Date.now() - started < 5_000);
});

test("startLegacyNode updates a stale hub address after the same pinned hub moves", {
  skip: !process.env.AGENTMESH_STOCK_BIN_DIR || process.platform === "win32", timeout: 65_000,
}, async t => {
  const { root, dataDir, nodePath, initial, hub, state } = await enrolledNode(t);
  const tokenPath = join(root, "bridge.token");
  await writeFile(tokenPath, "c".repeat(64), { mode: 0o600 });
  const config = { tokenPath, bridgePort: 7123, mcpServiceName: "paseo", a2aServiceName: "chat" };
  const path = join(dataDir, "agentmesh-node.yaml");
  await writeFile(path, stringify({ version: "v1alpha1", labels: { runtime: "paseo", host: "fixture" },
    services: [{ name: "paseo", type: "mcp", target_url: "http://127.0.0.1:7123/mcp", target_auth_path: tokenPath }],
    attenuation: { policies: ['deny if service("mcp", "paseo"), connection_peer_id($id), !($id == "other");'] } }),
  { mode: 0o600 });
  await state("export", "moved");
  const credential = JSON.parse(await readFile(join(root, "moved", "credential.json"), "utf8"));
  credential.control_plane_url = "https://192.168.12.34:" + hub.value;
  credential.router_addresses = credential.router_addresses.map((address: string) =>
    address.replace("/ip4/127.0.0.1/", "/ip4/192.168.12.34/"));
  await writeFile(join(root, "moved", "credential.json"), JSON.stringify(credential));
  await state("import", "moved");
  const child = await startLegacyNode({ config, dataDir, nodePath, signal: t.signal, canStart: async () => true });
  t.after(() => child.stop());
  const client = new AgentMeshClient({ dataDir });
  t.after(() => client.stop());
  assert.equal(child.peerId, initial.value);
  assert.equal((await client.meshInfo())?.attached_routers.length, 1);
  await child.stop();
  await state("export", "updated");
  const restored = JSON.parse(await readFile(join(root, "updated", "credential.json"), "utf8"));
  assert.equal(restored.control_plane_url, "https://localhost:" + hub.value);
  assert.equal(restored.expire_time, credential.expire_time);
  assert.equal(restored.router_addresses.length, 1);
  assert.match(restored.router_addresses[0], new RegExp("/tcp/" + hub.value + "/"));
});

test("startLegacyNode rewrites enrollment after the hub moves while the follower is already running", {
  skip: !process.env.AGENTMESH_STOCK_BIN_DIR || process.platform === "win32" || !lanAddress(), timeout: 90_000,
}, async t => {
  const lan = lanAddress()!;
  const { root, dataDir, nodePath, initial, hub, start, state } = await enrolledNode(t, false, [lan]);
  const tokenPath = join(root, "bridge.token");
  await writeFile(tokenPath, "c".repeat(64), { mode: 0o600 });
  const config = { tokenPath, bridgePort: 7123, mcpServiceName: "paseo", a2aServiceName: "chat" };
  await writeFile(join(dataDir, "agentmesh-node.yaml"), stringify({ version: "v1alpha1",
    labels: { runtime: "paseo", host: "fixture" },
    services: [{ name: "paseo", type: "mcp", target_url: "http://127.0.0.1:7123/mcp", target_auth_path: tokenPath }],
    attenuation: { policies: ['deny if service("mcp", "paseo"), connection_peer_id($id), !($id == "other");'] } }),
  { mode: 0o600 });
  const child = await startLegacyNode({ config, dataDir, nodePath, signal: t.signal, canStart: async () => true });
  t.after(() => child.stop());
  const client = new AgentMeshClient({ dataDir });
  t.after(() => client.stop());
  assert.equal(child.peerId, initial.value);
  assert.equal((await client.meshInfo())?.attached_routers.length, 1);
  await hub.stop();
  await start(hub.value, lan);
  let attached = false;
  for (let i = 0; i < 120 && !attached; i++) {
    try {
      const mesh = await client.meshInfo();
      attached = mesh?.peer_id === initial.value && mesh.attached_routers.length === 1;
    } catch { /* The follower restarts after the hub address changes. */ }
    if (!attached) await sleep(500);
  }
  assert.equal(attached, true);
  await child.stop();
  await state("export", "moved");
  const restored = JSON.parse(await readFile(join(root, "moved", "credential.json"), "utf8"));
  assert.equal(child.peerId, initial.value);
  assert.equal(new URL(restored.control_plane_url).port, hub.value);
  assert.notEqual(new URL(restored.control_plane_url).hostname, "localhost");
  assert.notEqual(new URL(restored.control_plane_url).hostname, "127.0.0.1");
  assert.equal(new URL(restored.control_plane_url).hostname, lan);
});
