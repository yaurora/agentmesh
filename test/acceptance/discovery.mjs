import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "../paseo/host.mjs";

const types = ["mcp", "a2a", "acp", "inference", "egress"];
const evidence = "/mesh/peer/builder/evidence";
const failures = new Map([
  ["unreachable node", ["UNREACHABLE"]],
  ["non-ready health response", ["UNREADY", "/readyz", 503]],
  ["HTTP 401", ["UNAUTHORIZED", "/mesh/identity", 401]],
  ["HTTP 403", ["FORBIDDEN", evidence, 403]],
  ["unverified identity", ["INVALID_RESPONSE", "/mesh/identity", 200, { peer_id: "" }]],
  ["unverified label evidence", ["INVALID_RESPONSE", evidence, 200, { peer_id: "builder", labels: { os: 1 } }]],
]);

// Bind the complete expanded step sequence, not just a tag or a scenario title.
export function discoveryBinding({ criterion, environment, steps, example }) {
  if (criterion !== "PL-02") return;
  const { system, failure } = example;
  const matches = (...expected) => expected.length === steps.length && expected.every((s, i) => s === steps[i]);
  if (environment === "core" && ["macOS", "Linux", "Windows"].includes(system) && matches(
    `Context: a ${system} node has providers with verified labels and a verified peer with no labels`,
    "Action: discovery requests multiple exact labels without a type and separately with mcp, a2a, acp, inference and egress",
    "Outcome: the ready snapshot contains the local ID and only services satisfying all filters",
    "Outcome: the unlabelled peer appears for an unfiltered query and egress names grant no access",
    "Outcome: a successful empty catalog is distinct from initial refresh and from failed verification",
  )) return t => catalog(t, system);
  if (["core", "paseo"].includes(environment) && failures.has(failure) && matches(
    "Context: a prior ready peer list and an online Paseo app connection",
    `Action: the Google route reports ${failure}`,
    "Outcome: the failed refresh clears published peers and returns an actionable structured error",
    "Outcome: no local execution, app delivery, unauthenticated TCP or gateway change occurs",
  )) return t => refusal(t, failures.get(failure), environment);
}

async function catalog(t, system) {
  const node = await startNode(t, "tcp");
  const { client, faults } = node;
  assert.deepEqual(client.snapshot(), { ready: false, peers: [], error: null });
  const labels = { os: system, team: "dev" };
  faults.set(evidence, { status: 200, body: { peer_id: "builder", labels } });
  faults.set("/mesh/peer/ops/evidence", { status: 200, body: { peer_id: "ops" } });
  node.catalog.acp.push({ peer_id: "builder", srv_name: "agent" });
  node.catalog.egress.push({ peer_id: "builder", srv_name: "example.org" });
  await client.refresh();
  const names = ["memory", "coding", "agent", "model", "example.org"];
  const services = types.map((type, i) => ({ type, name: names[i] }));
  for (const type of [undefined, ...types]) {
    assert.deepEqual(client.snapshot({ type, labels }), { ready: true, localPeerId: "local",
      peers: [{ peerId: "builder", labels, services: services.filter(s => !type || s.type === type) }] });
    for (const mismatch of [{ ...labels, team: "Dev" }, { ...labels, os: system + " " }]) {
      assert.deepEqual(client.snapshot({ type, labels: mismatch }).peers, []);
    }
  }
  assert.deepEqual(client.snapshot().peers.find(p => p.peerId === "ops")?.labels, {});
  assert.equal(node.grants.size, 0);
  assert.ok(!node.requests.some(path => path.startsWith("/oauth/")));
  for (const rows of Object.values(node.catalog)) rows.length = 0;
  await client.refresh();
  assert.deepEqual(client.snapshot(), { ready: true, localPeerId: "local", peers: [] });
  faults.set("/mesh/identity", { status: 403 });
  await assert.rejects(client.refresh(), { code: "FORBIDDEN" });
  assert.equal(client.snapshot().ready, false);
  assert.equal(client.snapshot().error.code, "FORBIDDEN");
  return "Verified local ID, five service filters, exact labels, no grant and distinct empty and failed states.";
}

async function refusal(t, [code, path, status, body], environment) {
  const node = await startNode(t, "tcp");
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port };
  const effects = [];
  const denied = () => { effects.push("host action"); throw new Error("Unexpected host action"); };
  const host = await serverHost(t, node.dataDir, { settings, execCommand: denied, createPaseoClient: denied,
    paseo: { agents: { ref: denied, create: denied }, hosts: { client: denied }, workspaces: { create: denied } } });
  await t.waitFor(async () => assert.ok((await host.rpc("mesh.peers")).peers.length));
  await node.client.refresh();
  assert.ok(node.client.snapshot().peers.length);
  if (path) node.faults.set(path, { status, body });
  else await new Promise(resolve => node.server.close(resolve));

  // Observe the actual transport and the app/launch boundary throughout the failed refresh.
  const requests = channel("http.client.request.start");
  const observe = ({ request }) => {
    if (request.protocol !== "https:" || request.method !== "GET" ||
        !request.getHeader("x-mesh-authentication") || !request.socket?.encrypted) effects.push("unexpected request");
  };
  node.requests.length = 0;
  requests.subscribe(observe);
  try {
    let snapshot;
    if (environment === "core") {
      await assert.rejects(node.client.refresh(), { code });
      snapshot = node.client.snapshot();
    } else {
      await host.update({ ...settings, bridgePort: host.bridgePort });
      await t.waitFor(async () => assert.equal((await host.rpc("mesh.peers")).error?.code, code));
      snapshot = await host.rpc("mesh.peers");
      const tool = (await host.open()).tools.find(tool => tool.name === "mesh_discover_peers");
      const result = await host.execute(tool);
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, snapshot);
    }
    assert.equal(snapshot.ready, false);
    assert.deepEqual(snapshot.peers, []);
    assert.equal(snapshot.error.code, code);
    assert.match(snapshot.error.message, /check|start/i);
    if (status >= 400) assert.equal(snapshot.error.status, status);
    assert.ok(node.requests.every(route => /^\/(healthz|readyz|mesh\/(identity|service\/discover|peer\/\w+\/evidence))$/.test(route)));
    assert.deepEqual(host.alerts, []);
    assert.deepEqual(effects, []);
    return code + ": zero published peers; no launch, delivery, plain transport or gateway operation.";
  } finally {
    requests.unsubscribe(observe);
  }
}
