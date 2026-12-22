import assert from "node:assert/strict";
import { test } from "node:test";
import { clientHost, expectText, press, props, visible } from "./client-host.mjs";
import { serverHost } from "./host.mjs";

const registration = {
  registrationId: "hst_private", serverId: "srv_private", label: "Build Mac",
  enabled: true, status: "online", metadata: { "agentmesh.peerId": "claimed" },
  targetDescription: "ssh://user@host", error: { code: "error", message: "CANARY" },
};

test("the selected daemon's registrations remain visible during a Mesh outage without admitting peers", async t => {
  const host = await serverHost(t);
  await t.waitFor(async () => assert.notEqual((await host.rpc("mesh.status")).error?.code, "STARTING"));
  const operator = { hosts: { list: async () => ({ hosts: [registration] }) } };
  const before = Date.now();
  const snapshot = await host.rpc("mesh.paseo-hosts", {}, operator);
  assert.ok(snapshot.observedAt >= before && snapshot.observedAt <= Date.now());
  assert.equal(snapshot.hosts.length, 1);
  const [{ key }] = snapshot.hosts;
  assert.ok(key);
  assert.deepEqual(snapshot.hosts, [{ key, name: "Build Mac", status: "online" }]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private|claimed|CANARY|ssh:/);
  const { tools: [tool] } = await host.open();
  const result = await host.execute(tool);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent.peers, []);
  assert.deepEqual(await host.rpc("mesh.peers"), result.structuredContent);
});

test("directory reads are scoped to the caller, redact unsafe labels and distinguish empty from failed", async t => {
  const host = await serverHost(t);
  const read = hosts => host.rpc("mesh.paseo-hosts", {}, { hosts: { list: async () => ({ hosts }) } });
  const labels = ["机房 Mac", "192.168.1.90", "relay://CANARY", "user@host", "/home/test", null, "机房 Mac"];
  const rows = labels.map((label, i) => ({ ...registration, registrationId: "hst_" + i, label }));
  const snapshot = await read(rows);
  assert.equal(snapshot.hosts[0].name, labels[0]);
  assert.equal(new Set(snapshot.hosts.map(h => h.key)).size, labels.length);
  assert.doesNotMatch(JSON.stringify(snapshot), /192\.168|relay|CANARY|user@|home|private/);
  assert.deepEqual((await read([])).hosts, []);
  await assert.rejects(read([{ ...registration, status: "CANARY" }]), {
    message: "Invalid Paseo host directory response.",
  });
  await assert.rejects(host.rpc("mesh.paseo-hosts", {}, {
    hosts: { list: async () => { throw new Error("CANARY"); } },
  }), { message: "Paseo host directory unavailable." });
  await assert.rejects(host.rpc("mesh.paseo-hosts", { serverId: "override" }));
});

for (const compact of [true, false]) {
  test(`Paseo hosts stay read-only when the Mesh hub is unavailable (${compact ? "compact" : "wide"})`, async t => {
    const operator = { hosts: { list: async () => ({ hosts: [
      registration, { ...registration, registrationId: "hst_second", serverId: "srv_qa", label: "QA", status: "offline" },
    ] }) } };
    const server = await serverHost(t, undefined, { paseo: operator });
    const host = clientHost(t, (name, input) => name === "mesh.peers"
      ? { ready: false, peers: [], error: { code: "LEGACY_HUB_UNAVAILABLE", message: "Mesh route unavailable." } }
      : server.rpc(name, input));
    const view = await host.render(host.screens.get("mesh").Component, props(compact));
    await expectText(t, view, /LEGACY_HUB_UNAVAILABLE/);
    assert.doesNotMatch(visible(view), /Overview|View Paseo hosts/);
    await expectText(t, view, /Build Mac.*Online.*QA.*Unreachable/);
    assert.match(visible(view), /Paseo hosts.*Checked/);
    assert.match(visible(view), /Mesh route unavailable/);
    assert.doesNotMatch(visible(view), /CANARY|ssh:|claimed/);
    const actions = view.root.findAllByType("Pressable").map(n => n.props.accessibilityLabel);
    assert.ok(!actions.some(label => /^(Connect|Delegate|Inspect machine|Remove|Disconnect)/.test(label)));
  });
}

test("refresh and daemon changes never present an old directory as live or a failed read as empty", async t => {
  let rows = [registration];
  const server = await serverHost(t, undefined, { paseo: { hosts: { list: async () => {
    if (!rows) throw new Error("CANARY");
    return { hosts: rows };
  } } } });
  const host = clientHost(t, server.rpc);
  const screen = host.screens.get("mesh").Component;
  const view = await host.render(screen, props(true));
  await press(view, "Machines");
  await expectText(t, view, /Build Mac/);
  rows = null;
  await press(view, "Refresh hosts");
  await expectText(t, view, /Paseo host status unknown/);
  assert.doesNotMatch(visible(view), /Build Mac|CANARY|No Paseo hosts saved/);
  rows = [{ ...registration, label: "Restored" }];
  await press(view, "Refresh hosts");
  await expectText(t, view, /Restored/);
  rows = [];
  await host.render(screen, { ...props(true), host: { id: "other", label: "Other" } });
  await press(view, "Machines");
  await expectText(t, view, /Other · Checked .*No Paseo hosts saved/);
  assert.doesNotMatch(visible(view), /Restored|Build Mac|status unknown/);
});

test("a local-only Mesh and online Paseo host can coexist without offering a route", async t => {
  const server = await serverHost(t, undefined, {
    paseo: { hosts: { list: async () => ({ hosts: [registration] }) } },
  });
  const host = clientHost(t, (name, input) => name === "mesh.peers"
    ? { ready: true, runtime: "private", localPeerId: "local", peers: [] }
    : server.rpc(name, input));
  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await press(view, "Machines");
  await expectText(t, view, /Build Mac.*Online/);
  assert.match(visible(view), /No other machines on this Mesh/);
  assert.doesNotMatch(visible(view), /No other machines are connected\.|No other machines yet/);
  assert.ok(!view.root.findAllByType("Pressable").some(n => n.props.accessibilityLabel?.includes("Build Mac")));
});

test("large directories identify the source and disclose the display limit", async t => {
  const hosts = Array.from({ length: 129 }, (_, i) => ({
    ...registration, registrationId: "hst_" + i, serverId: "srv_" + i, label: "Machine " + i,
  }));
  const server = await serverHost(t, undefined, { paseo: { hosts: { list: async () => ({ hosts }) } } });
  const host = clientHost(t, server.rpc);
  const view = await host.render(host.screens.get("mesh").Component, props(true));
  await press(view, "Machines");
  await expectText(t, view, /Laptop · Checked .*Showing the first 128 of 129/);
  assert.match(visible(view), /Machine 127/);
  assert.doesNotMatch(visible(view), /Machine 128|status unknown/);
});
