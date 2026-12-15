import assert from "node:assert/strict";
import { chmod, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { MeshError } from "../src/index.js";
import { discoverRoute, secret, startNode } from "./seam.js";
import { clientCredentials, nodeCredentials } from "./certificates.js";

const unix = { skip: process.platform === "win32" };

test("Unix discovery joins attested labels and services, with synchronous filtered reads", unix, async t => {
  const { client, requests } = await startNode(t, "unix");
  assert.deepEqual(client.snapshot(), { ready: false, error: null, peers: [] });
  await client.refresh();
  assert.deepEqual(requests.slice(0, 3), ["/healthz", "/readyz", "/mesh/identity"]);
  const count = requests.length;
  const all = client.snapshot();
  assert.ok(all.ready);
  assert.equal(all.localPeerId, "local");
  assert.equal(all.peers.length, 2);
  assert.doesNotMatch(JSON.stringify(all), /private|biscuit/);
  assert.deepEqual(client.snapshot({ type: "mcp", labels: { os: "linux", team: "dev" } }).peers, [{
    peerId: "builder", labels: { os: "linux", team: "dev" }, services: [{ name: "memory", type: "mcp" }],
  }]);
  assert.deepEqual(client.snapshot({ type: "acp", labels: { team: "dev" } }).peers, []);
  assert.deepEqual(client.snapshot({ labels: { os: "mac", team: "dev" } }).peers, []);
  assert.equal(requests.length, count);
});

test("loopback mTLS and mesh header provide identity, verified labels and all five service types", async t => {
  const { client } = await startNode(t, "tcp");
  await client.refresh();
  const snapshot = client.snapshot();
  assert.ok(snapshot.ready);
  assert.equal(snapshot.localPeerId, "local");
  assert.deepEqual(client.snapshot({ type: "mcp", labels: { os: "linux", team: "dev" } }).peers, [{
    peerId: "builder", labels: { os: "linux", team: "dev" }, services: [{ name: "memory", type: "mcp" }],
  }]);
  for (const type of ["mcp", "a2a", "acp", "inference", "egress"] as const) {
    const services = client.snapshot({ type }).peers.flatMap(peer => peer.services);
    assert.equal(services.length, type === "mcp" ? 2 : 1);
    assert.ok(services.every(service => service.type === type));
  }
});

test("egress-only peers need evidence and expose only a destination name", async t => {
  const { client, catalog, faults, requests } = await startNode(t, "tcp");
  const destination = { peer_id: "broker", srv_name: "api.example.org", local_proxy_url: "private", srv_description: secret };
  catalog.egress = [destination];
  await client.refresh();
  assert.deepEqual(client.snapshot({ type: "egress" }).peers, [{
    peerId: "broker", labels: { os: "linux", team: "ops" }, services: [{ type: "egress", name: "api.example.org" }],
  }]);
  assert.ok(requests.every(path => !path.includes("/egress/")));
  faults.set("/mesh/peer/broker/evidence", { status: 403 });
  await assert.rejects(client.refresh(), { code: "FORBIDDEN" });
  assert.deepEqual(client.snapshot().peers, []);
});

test("an invalid egress destination invalidates discovery before publication", async t => {
  const { client, catalog } = await startNode(t, "tcp");
  await client.refresh();
  for (const srv_name of ["https://user:secret@example.org", "127.0.0.1", "*.example.org", "api.example.org:443"]) {
    catalog.egress = [{ peer_id: "ops", srv_name }];
    await assert.rejects(client.refresh(), { code: "INVALID_RESPONSE" });
    assert.deepEqual(client.snapshot().peers, []);
    assert.doesNotMatch(JSON.stringify(client.snapshot()), /secret/);
  }
});

test("mutual TLS refuses an untrusted server before HTTP", async t => {
  const { client, dataDir, requests } = await startNode(t, "tcp");
  const ca = join(dataDir, "mesh-ca.pem");
  await writeFile(ca, clientCredentials.cert);
  await assert.rejects(client.refresh(), { code: "TLS_ERROR" });
  assert.deepEqual(requests, []);
  assert.equal(client.snapshot().ready, false);
});

test("the node rejects a server-only certificate offered as a client identity", async t => {
  const { client, dataDir, requests } = await startNode(t, "tcp");
  await writeFile(join(dataDir, "mesh-client.pem"), nodeCredentials.cert);
  await writeFile(join(dataDir, "mesh-client-key.pem"), nodeCredentials.key);
  await assert.rejects(client.refresh(), { code: "TLS_ERROR" });
  assert.deepEqual(requests, []);
});

test("a missing or exposed private key cannot fall back to bearer-only TCP", async t => {
  const { client, dataDir, requests } = await startNode(t, "tcp");
  const key = join(dataDir, "mesh-client-key.pem");
  if (process.platform !== "win32") {
    await chmod(key, 0o644);
    await assert.rejects(client.refresh(), { code: "PERMISSIONS" });
  }
  await unlink(key);
  await assert.rejects(client.refresh(), { code: "PERMISSIONS" });
  assert.deepEqual(requests, []);
});

test("background and manual refresh share work and replace the cache atomically", async t => {
  const { client, requests, catalog } = await startNode(t, "tcp");
  assert.deepEqual(client.status(), { ready: false, error: null });
  client.start();
  t.after(() => client.stop());
  await client.refresh();
  assert.deepEqual(client.status(), { ready: true, localPeerId: "local" });
  assert.equal(requests.filter(path => path === "/readyz").length, 1);
  catalog.acp = [];
  const pending = client.refresh();
  assert.equal(client.snapshot({ type: "acp" }).peers.length, 1);
  await pending;
  assert.equal(client.snapshot({ type: "acp" }).peers.length, 0);
});

for (const [route, status, code] of [
  ["/readyz", 503, "UNREADY"], ["/readyz", 204, "UNREADY"],
  ["/mesh/identity", 403, "FORBIDDEN"], [discoverRoute, 401, "UNAUTHORIZED"], [discoverRoute, 403, "FORBIDDEN"],
] as const) {
  test(`${route} HTTP ${status} stops refresh and invalidates cached peers without leaking credentials`, async t => {
    const { client, requests, faults } = await startNode(t, "tcp");
    await client.refresh();
    faults.set(route, { status });
    requests.length = 0;
    await assert.rejects(client.refresh(), (error: unknown) => {
      assert.ok(error instanceof MeshError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.doesNotMatch(String(error.stack) + JSON.stringify(error), new RegExp(secret + "|Bearer"));
      return true;
    });
    const snapshot = client.snapshot();
    assert.ok(!snapshot.ready);
    assert.equal(snapshot.error?.code, code);
    assert.deepEqual(snapshot.peers, []);
    const order = ["/healthz", "/readyz", "/mesh/identity", discoverRoute];
    assert.deepEqual(requests, order.slice(0, order.indexOf(route) + 1));
  });
}

for (const transport of ["unix", "tcp"] as const) {
  test(`${transport} rejects unsafe file permissions before connecting`, unix, async t => {
    const { client, requests, socket, token } = await startNode(t, transport);
    await chmod(transport === "unix" ? socket : token, 0o640);
    await assert.rejects(client.refresh(), { code: "PERMISSIONS" });
    assert.deepEqual(requests, []);
  });
  test(`${transport} reports an unreachable node`, { skip: transport === "unix" && unix.skip }, async t => {
    const { client, server } = await startNode(t, transport);
    await promisify(server.close.bind(server))();
    await assert.rejects(client.refresh(), { code: "UNREACHABLE" });
  });
}

test("empty and rejected tokens never trigger unauthenticated retries", async t => {
  const { client, requests, token } = await startNode(t, "tcp");
  await writeFile(token, "\n");
  await assert.rejects(client.refresh(), { code: "INVALID_TOKEN" });
  assert.deepEqual(requests, []);
  await writeFile(token, "wrong-token");
  await assert.rejects(client.refresh(), { code: "UNAUTHORIZED" });
  assert.deepEqual(requests, ["/healthz"]);
});

test("malformed discovery and mismatched evidence cannot publish a peer", async t => {
  const { client, faults } = await startNode(t, "tcp");
  await client.refresh();
  faults.set(discoverRoute, { status: 200, body: [{ peer_id: "builder" }] });
  await assert.rejects(client.refresh(), { code: "INVALID_RESPONSE" });
  faults.clear();
  faults.set("/mesh/peer/builder/evidence", { status: 200, body: { peer_id: "ops" } });
  await assert.rejects(client.refresh(), { code: "INVALID_RESPONSE" });
  assert.equal(client.snapshot().ready, false);
});

test("verified empty labels are distinct from denied peer evidence", async t => {
  const { client, faults } = await startNode(t, "tcp");
  const route = "/mesh/peer/builder/evidence";
  faults.set(route, { status: 200, body: { peer_id: "builder" } });
  await client.refresh();
  assert.deepEqual(client.snapshot({ type: "a2a" }).peers[0]?.labels, {});
  faults.set(route, { status: 403 });
  await assert.rejects(client.refresh(), { code: "FORBIDDEN" });
  assert.equal(client.snapshot().ready, false);
  assert.deepEqual(client.snapshot().peers, []);
});

test("repeated full pages fail closed and release the next refresh", async t => {
  const { client, server, faults } = await startNode(t, "tcp");
  const page = Array.from({ length: 100 }, (_, i) => ({ peer_id: "builder", srv_name: "tool-" + i }));
  faults.set(discoverRoute, { status: 200, body: page });
  // Bound even a broken client's loop. The two full pages make no progress.
  server.on("request", req => {
    if (req.url?.includes("offset=100")) faults.delete(discoverRoute);
  });
  await assert.rejects(client.refresh(), { code: "INVALID_RESPONSE" });
  assert.equal(client.status().ready, false);
  await client.refresh();
  assert.equal(client.status().ready, true);
});

test("disposing the polling client cancels the pending refresh before additional requests", async t => {
  const { client, server, requests } = await startNode(t, "tcp");
  server.once("request", () => client.stop());
  client.start();
  await assert.rejects(client.refresh(), { code: "UNREACHABLE" });
  assert.deepEqual(requests, ["/healthz"]);
  assert.equal(client.status().ready, false);
});

test("a reset after TLS authentication reports lost connectivity", async t => {
  const { client, server } = await startNode(t, "tcp");
  server.prependOnceListener("request", req => req.socket.destroy());
  await assert.rejects(client.refresh(), { code: "UNREACHABLE" });
});

test("the response limit counts UTF-8 bytes", async t => {
  const { client, faults } = await startNode(t, "tcp");
  faults.set("/mesh/identity", { status: 200, body: { peer_id: "local", extra: "界".repeat(350_000) } });
  await assert.rejects(client.refresh(), { code: "INVALID_RESPONSE" });
});
