import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { analyzeNodeNetwork, generateNodeConfig, diagnoseNode, type NodeNetworkInfo } from "../src/index.js";
import { startNode } from "./seam.js";

test("static config matches both loopback services and Doctor identifies live drift safely", async t => {
  const { dataDir, client, faults, requests } = await startNode(t, "tcp");
  const path = join(dataDir, "agentmesh-node.yaml");
  const config = { bridgePort: 6880, tokenPath: join(dataDir, "bridge.token"), mcpServiceName: "dev", a2aServiceName: "dev-chat" };
  const yaml = generateNodeConfig(config);
  const parsed = parse(yaml);
  assert.equal(parsed.version, "v1alpha1");
  assert.deepEqual(parsed.services, [
    { type: "mcp", name: "dev", target_url: "http://127.0.0.1:6880/mcp", target_auth_path: config.tokenPath },
    { type: "a2a", name: "dev-chat", target_url: "http://127.0.0.1:6880/a2a", target_auth_path: config.tokenPath },
  ]);
  assert.throws(() => generateNodeConfig({ ...config, a2aServiceName: "dev" }));
  await writeFile(path, yaml);
  const report = await diagnoseNode(client, config, path);
  assert.ok(report.every(check => check.ok));
  assert.equal(report.length, 3);
  assert.deepEqual(requests.slice(0, 3), ["/healthz", "/readyz", "/mesh/identity"]);
  await writeFile(path, yaml.replace("6880/mcp", "6980/mcp").replace(config.tokenPath, "/wrong/bridge.token")
    .replace("http://127.0.0.1:6880/a2a", "http://secret@example.org"));
  faults.set("/readyz", { status: 503, body: "secret" });
  const drift = JSON.stringify(await diagnoseNode(client, config, path));
  assert.match(drift, /6980\/mcp/);
  assert.match(drift, /6880\/mcp/);
  assert.match(drift, /target_auth_path/);
  assert.match(drift, /readyz/);
  assert.doesNotMatch(drift, /secret|127\.0\.0\.1|example\.org/);
});

function host(...ips: string[]) {
  return { en0: ips.map((address): NetworkInterfaceInfo => {
    const entry = { address, internal: false, netmask: "", mac: "private-mac", cidr: null };
    return address.includes(":") ? { ...entry, family: "IPv6", scopeid: 1 } : { ...entry, family: "IPv4" };
  }) };
}
const wildcard = ["/ip4/0.0.0.0/udp/5001/quic-v1", "/ip6/::/tcp/5002"];
const empty: NodeNetworkInfo = { listen_addresses: wildcard, announced_addresses: [], directory_addresses: [] };
const relay = "/ip4/198.51.100.2/tcp/5002/p2p/router-private/p2p-circuit/p2p/peer-private";
const attached = { attached_routers: ["router-private"], ingress_urls: ["https://tunnel.private.example/secret"] };
function assertPrivate(report: unknown) {
  assert.doesNotMatch(JSON.stringify(report),
    /(?:\d{1,3}\.){3}\d{1,3}|::|[\da-f]{1,4}:[\da-f]{1,4}:|\/\d{1,3}\b|https?:|private|secret|\.example\b/i);
}

test("listeners count concrete IPv4 and IPv6 bindings including loopback, ignoring wildcard and relay paths", () => {
  const { health, diagnostics } = analyzeNodeNetwork({
    ...empty, listen_addresses: [...wildcard, relay, "/ip4/127.0.0.1/tcp/1", "/ip6/2001:db8::5/tcp/2", "/dns4/host.example/tcp/3"],
  }, attached, {});
  assert.equal(health.concreteListenCount, 2);
  assert.equal(health.hasRelayCircuit, true);
  assert.equal(health.status, "degraded");
  assert.equal(diagnostics[0]?.check, "Node P2P listeners");
  assert.equal(diagnostics[0]?.ok, false);
  assert.match(diagnostics[0]!.detail, /wildcard --listen/);
  assertPrivate({ health, diagnostics });
});

test("address drift deduplicates IPs, ignores internal, loopback and relay routes and normalizes IPv6 zones", () => {
  const interfaces = host("2001:DB8::1%en0", "192.0.2.7");
  interfaces.en0[1]!.internal = true;
  const network = { ...empty,
    announced_addresses: ["/ip4/192.0.2.7/tcp/1", "/ip4/192.0.2.7/udp/2", "/ip6/2001:db8::1/tcp/3",
      "/ip4/127.0.0.9/tcp/4", "/ip6/::1/tcp/5", relay, "/dns4/hidden.example/tcp/6"],
    directory_addresses: ["/ip6/2001:db8::1%en1/tcp/1", "/ip6/2001:db8::2/tcp/2", "/ip6/2001:db8::2/udp/3", relay] };
  const { health, diagnostics } = analyzeNodeNetwork(network, attached, interfaces);
  assert.equal(health.staleAnnouncedCount, 1);
  assert.equal(health.staleDirectoryCount, 1);
  assert.equal(health.concreteListenCount, 0);
  assert.equal(health.attachedRouterCount, 1);
  assert.equal(health.hasRelayCircuit, true);
  assert.equal(diagnostics[1]?.check, "Node address drift");
  assert.equal(diagnostics[1]?.ok, false);
  assert.match(diagnostics[1]!.detail, /1 missing from directory/);
  assert.ok(health.summary.length <= 240);
  assertPrivate({ health, diagnostics });
});

test("directory lag alone fails even when every announced IP is on the host", () => {
  const { health, diagnostics } = analyzeNodeNetwork({ ...empty,
    announced_addresses: ["/ip4/192.0.2.9/tcp/1", "/ip4/192.0.2.9/udp/2"] }, null, host("192.0.2.9"));
  assert.equal(health.staleAnnouncedCount, 0);
  assert.equal(health.staleDirectoryCount, 0);
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[1]?.ok, false);
  assert.match(diagnostics[1]!.detail, /1 missing from directory/);
  assertPrivate({ health, diagnostics });
});

test("matching private, VPN, CGNAT and benchmark routes alongside a relay are advisory only", () => {
  for (const ip of ["10.4.3.2", "172.31.7.9", "192.168.4.1", "100.64.1.2", "198.19.1.1", "fc00::1", "fd12::2", "fe80::3"]) {
    const address = "/" + (ip.includes(":") ? "ip6" : "ip4") + "/" + ip + "/tcp/5002";
    const { health, diagnostics } = analyzeNodeNetwork({ ...empty,
      announced_addresses: [address], directory_addresses: [address, relay] }, attached, host(ip));
    assert.equal(health.status, "healthy");
    assert.ok(diagnostics.every(d => d.ok));
    assert.match(diagnostics[1]!.detail, /--announce-private=false/);
    assert.doesNotMatch(JSON.stringify({ health, diagnostics }), /(?:\d{1,3}\.){3}\d{1,3}|::|\/\d{1,3}\b|https?:|router-private|\.example/);
  }
  const { diagnostics } = analyzeNodeNetwork({ ...empty, listen_addresses: [relay] }, null, {});
  assert.doesNotMatch(diagnostics[1]!.detail, /--announce-private/);
});

test("router attachment reports detached and unsupported nodes separately", () => {
  const detached = analyzeNodeNetwork(null, { attached_routers: [], peer_id: "private", local_api_socket: "/secret" }, {});
  assert.equal(detached.health.status, "detached");
  assert.equal(detached.health.attachedRouterCount, 0);
  assert.equal(detached.diagnostics[0]?.check, "Mesh router attachment");
  assert.equal(detached.diagnostics[0]?.ok, false);
  assertPrivate(detached);
  assert.equal(analyzeNodeNetwork(null, null, {}).health.status, "unsupported");
});

test("Go nil slices normalize to empty lists and report a detached router", async t => {
  const { client, faults } = await startNode(t, "tcp");
  faults.set("/debug/network-info", { status: 200, body: {
    listen_addresses: null, announced_addresses: null, directory_addresses: null,
  } });
  faults.set("/debug/mesh-info", { status: 200, body: {
    attached_routers: null, connected_peers: null, ingress_urls: null,
  } });
  assert.deepEqual(await client.networkInfo(), { listen_addresses: [], announced_addresses: [], directory_addresses: [] });
  assert.deepEqual(await client.meshInfo(), { attached_routers: [], connected_peers: [], ingress_urls: [] });
  const health = await client.networkHealth({});
  assert.equal(health.status, "detached");
  assert.equal(health.attachedRouterCount, 0);
  assert.equal(health.diagnostics.find(d => d.check === "Mesh router attachment")?.ok, false);
});

test("Doctor appends network diagnostics after service checks and omits unsupported probes", async t => {
  const { client, dataDir, faults, requests } = await startNode(t, "tcp");
  const path = join(dataDir, "agentmesh-node.yaml");
  const config = { bridgePort: 7123, tokenPath: join(dataDir, "bridge.token"), mcpServiceName: "dev", a2aServiceName: "dev-chat" };
  await writeFile(path, generateNodeConfig(config));
  faults.set("/debug/network-info", { status: 200, body: { ...empty, listen_addresses: ["/ip4/192.0.2.4/tcp/1"] } });
  faults.set("/debug/mesh-info", { status: 200, body: { ...attached, attached_routers: [] } });
  const report = await diagnoseNode(client, config, path);
  assert.deepEqual(report.slice(3).map(d => [d.check, d.ok]), [
    ["Node P2P listeners", false], ["Node address drift", true], ["Mesh router attachment", false],
  ]);
  assertPrivate(report);
  faults.set("/debug/network-info", { status: 200, body: {} });
  faults.set("/debug/mesh-info", { status: 404 });
  assert.deepEqual(await diagnoseNode(client, config, path), report.slice(0, 3));
  requests.length = 0;
  faults.set("/readyz", { status: 503 });
  const unavailable = await diagnoseNode(client, config, path);
  assert.equal(unavailable[0]?.ok, false);
  assert.ok(!requests.some(route => route.startsWith("/debug/")));
});
