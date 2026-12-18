import assert from "node:assert/strict";
import { chmod, unlink, writeFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { setImmediate as settle } from "node:timers/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { AgentMeshClient, MeshError } from "../src/index.js";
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
  const notify = t.mock.fn();
  client.start(notify);
  await assert.rejects(client.refresh(), { code: "UNREACHABLE" });
  await settle();
  assert.equal(notify.mock.callCount(), 0);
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

test("recovery backoff accepts at most 32 delays", () => {
  const create = (length: number) => new AgentMeshClient({ dataDir: "." }, { recoveryBackoffMs: Array(length).fill(100) });
  assert.doesNotThrow(() => create(32));
  assert.throws(() => create(33), { name: "ZodError" });
});

test("discovery backs off to a capped delay, resets on success and stops without rescheduling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const client = new AgentMeshClient({ dataDir: "." }, { networkInterfaces: () => ({}) });
  const calls: number[] = [];
  t.mock.method(client, "refresh", async () => {
    calls.push(Date.now());
    if (calls.length !== 7) throw new MeshError("UNREACHABLE", "offline");
  });
  const notify = t.mock.fn();
  client.start(notify);
  client.start(notify);
  await settle();
  let elapsed = 0;
  for (const ms of [2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000, 2_000]) {
    t.mock.timers.tick(ms - 1);
    assert.equal(calls.at(-1), elapsed);
    t.mock.timers.tick(1);
    await settle();
    elapsed += ms;
    assert.equal(calls.at(-1), elapsed);
  }
  assert.equal(calls.length, 9);
  assert.equal(notify.mock.callCount(), calls.length);
  client.stop();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(calls.length, 9);
});

test("interface fingerprints ignore ordering, MACs and internal addresses, debounce flaps and reset recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const v4: NetworkInterfaceInfo = { family: "IPv4", address: "192.0.2.1", internal: false, mac: "private", netmask: "", cidr: null };
  const v6: NetworkInterfaceInfo = { ...v4, family: "IPv6", address: "2001:db8::1", scopeid: 1 };
  let entries = [v4, v6];
  const read = t.mock.fn(() => ({ en0: entries }));
  const client = new AgentMeshClient({ dataDir: "." }, {
    networkInterfaces: read, refreshIntervalMs: 1_000, recoveryBackoffMs: [100, 400],
    interfacePollIntervalMs: 10, interfaceChangeDebounceMs: 25,
  });
  const refresh = t.mock.method(client, "refresh", async () => { throw new MeshError("UNREADY", "offline"); });
  const notify = t.mock.fn();
  client.start(notify);
  await settle();
  entries = [v6, { ...v4, mac: "ignored" }, { ...v4, internal: true, address: "127.0.0.1" }];
  t.mock.timers.tick(50);
  assert.equal(refresh.mock.callCount(), 1);
  t.mock.timers.tick(50);
  await settle();
  assert.equal(refresh.mock.callCount(), 2);
  entries = [v4];
  t.mock.timers.tick(10);
  entries = [{ ...v4, address: "192.0.2.2" }];
  t.mock.timers.tick(10);
  entries.push({ ...v6, address: "2001:db8::2" });
  t.mock.timers.tick(10);
  t.mock.timers.tick(24);
  assert.equal(refresh.mock.callCount(), 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(refresh.mock.callCount(), 3);
  t.mock.timers.tick(100);
  await settle();
  assert.equal(refresh.mock.callCount(), 4);
  entries = [];
  t.mock.timers.tick(10);
  client.stop();
  const polls = read.mock.callCount();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(read.mock.callCount(), polls);
  assert.equal(notify.mock.callCount(), 4);
  assert.equal(refresh.mock.callCount(), 4);
});

test("stopped discovery cannot notify or reschedule after a restart", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const client = new AgentMeshClient({ dataDir: "." }, { refreshIntervalMs: 100 });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const refresh = t.mock.method(client, "refresh", () => gate);
  const old = t.mock.fn();
  const current = t.mock.fn();
  client.start(old);
  client.stop();
  client.start(current);
  t.mock.timers.tick(500);
  assert.equal(refresh.mock.callCount(), 2);
  finish();
  await settle();
  t.mock.timers.tick(100);
  await settle();
  client.stop();
  assert.equal(refresh.mock.callCount(), 3);
  assert.equal(old.mock.callCount(), 0);
  assert.equal(current.mock.callCount(), 2);
});

test("MCP and role failures preserve errors and share throttled recovery without retrying a call", unix, async t => {
  const { dataDir, faults, requests } = await startNode(t, "unix");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const client = new AgentMeshClient({ dataDir }, { callRecoveryCooldownMs: 500, recoveryBackoffMs: [30_000] });
  const notify = t.mock.fn();
  client.start(notify);
  t.after(() => client.stop());
  await client.refresh();
  const refreshes = () => requests.filter(route => route === "/healthz").length;
  const call = () => client.callMcp("builder", "memory", "inspect", {});
  const evidence = "/mesh/peer/visitor/evidence";
  faults.set(evidence, { status: 403 });
  await assert.rejects(client.verifiedRoles("visitor"), { code: "FORBIDDEN", status: 403 });
  assert.equal(refreshes(), 1);
  faults.set("/readyz", { status: 503 });
  await assert.rejects(call(), { code: "UNREADY", status: 503 });
  await t.waitFor(() => assert.equal(notify.mock.callCount(), 2));
  assert.equal(client.status().ready, false);
  faults.delete("/readyz");
  await assert.rejects(call(), { code: "UNREADY", status: 503 });
  faults.set(evidence, { status: 502 });
  now += 499;
  await assert.rejects(client.verifiedRoles("visitor"), { code: "HTTP_ERROR", status: 502 });
  assert.equal(refreshes(), 2);
  now += 1;
  await assert.rejects(client.verifiedRoles("visitor"), { code: "HTTP_ERROR", status: 502 });
  await t.waitFor(() => assert.equal(notify.mock.callCount(), 3));
  assert.equal(client.status().ready, true);
  assert.equal(refreshes(), 3);
  assert.ok(!requests.includes("/mesh/builder/mcp/memory"));
  client.stop();
  now += 500;
  await assert.rejects(client.verifiedRoles("visitor"), { code: "HTTP_ERROR", status: 502 });
  assert.equal(refreshes(), 3);
});

test("debug endpoints validate bounded data, discard extras and support older nodes", async t => {
  const { client, faults } = await startNode(t, "tcp");
  const net = "/debug/network-info";
  const mesh = "/debug/mesh-info";
  for (const status of [404, 403, 501]) {
    for (const route of [net, mesh]) faults.set(route, { status });
    assert.equal(await client.networkInfo(), null);
    assert.equal(await client.meshInfo(), null);
    assert.deepEqual(await client.networkHealth(), { status: "unsupported", staleAnnouncedCount: 0,
      staleDirectoryCount: 0, concreteListenCount: 0, attachedRouterCount: 0, hasRelayCircuit: false,
      summary: "Node debug endpoints unavailable.", diagnostics: [] });
  }
  const network = { listen_addresses: [], announced_addresses: [], directory_addresses: [] };
  const info = { peer_id: "local", attached_routers: ["router"], connected_peers: ["peer"],
    router_peer_id: "router", ingress_urls: ["https://private.example"], local_api_socket: "/socket" };
  faults.set(net, { status: 200, body: { ...network, extra: secret } });
  faults.set(mesh, { status: 200, body: { ...info, extra: secret } });
  assert.deepEqual(await client.networkInfo(), network);
  assert.deepEqual(await client.meshInfo(), info);
  for (const body of [{ ...network, listen_addresses: 123 }, { ...network, announced_addresses: false },
    { ...network, directory_addresses: {} }, ...Object.keys(network).map(field => ({ ...network, [field]: undefined })),
    { ...network, listen_addresses: ["x".repeat(513)] },
    { ...network, announced_addresses: Array(129).fill("x") }, { ...network, directory_addresses: [1] }]) {
    faults.set(net, { status: 200, body });
    await assert.rejects(client.networkInfo(), { code: "INVALID_RESPONSE" });
  }
  assert.deepEqual((await client.networkHealth()).diagnostics.map(d => d.check), ["Mesh router attachment"]);
  for (const body of [{ ...info, attached_routers: undefined }, { attached_routers: "bad" },
    { ...info, connected_peers: {} }, { ...info, ingress_urls: false },
    { attached_routers: Array(65).fill("x") }, { attached_routers: ["x".repeat(129)] },
    { ...info, connected_peers: Array(257).fill("peer") }, { ...info, ingress_urls: Array(65).fill("url") }]) {
    faults.set(mesh, { status: 200, body });
    await assert.rejects(client.meshInfo(), { code: "INVALID_RESPONSE" });
  }
  assert.equal((await client.networkHealth()).status, "unsupported");
  faults.set(net, { status: 401 });
  await assert.rejects(client.networkHealth(), { code: "UNAUTHORIZED", status: 401 });
});

test("network health reports an unreachable socket as detached without exposing paths", unix, async t => {
  const { client, server, dataDir } = await startNode(t, "unix");
  await promisify(server.close.bind(server))();
  const health = await client.networkHealth();
  assert.equal(health.status, "detached");
  assert.equal(health.diagnostics[0]?.ok, false);
  assert.match(health.diagnostics[0]!.detail, /--monitor-interval 15s/);
  assert.ok(!JSON.stringify(health).includes(dataDir));
});
