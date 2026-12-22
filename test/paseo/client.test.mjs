import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { clientHost, props, visible, expectText, press } from "./client-host.mjs";

test("the Mesh sidebar row opens its registered screen and tracks selection", async t => {
  const host = clientHost(t, assert.fail);
  const item = host.items.get("mesh");
  assert.equal(item.title, "Agent Mesh");
  let route;
  const openScreen = input => { route = input; };
  const view = await host.render(item.Component, { currentScreen: null, openScreen });
  const row = view.root.findByType("SidebarRow");
  assert.equal(row.props.active, false);
  row.props.onPress();
  assert.equal(host.screens.get(route.screenId).title, "Agent Mesh");
  await host.render(item.Component, { currentScreen: route, openScreen });
  assert.equal(row.props.active, true);
});

test("the screen reads verified services through the server entry and the local node", { skip: process.platform === "win32" }, async t => {
  const node = await startNode(t, "unix");
  const server = await serverHost(t, node.dataDir);
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
  const host = clientHost(t, server.rpc);
  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await press(view, "Machines");
  await expectText(t, view, /Details/);
  await press(view, "Inspect machine · builder");
  await expectText(t, view, /mcp:\/\/memory/);
  assert.match(visible(view), /inference:\/\/model/);
  await press(view, "Inspect machine · ops");
  assert.doesNotMatch(visible(view), /mcp:\/\/memory/);
  assert.match(visible(view), /team=ops/);
  assert.match(visible(view), /egress:\/\/api\.example\.org/);
  assert.match(visible(view), /discovery only/i);
});

test("wide and compact Mesh screens show the local ID, verified labels and advertised services", async t => {
  const host = clientHost(t, async (name, input) => {
    assert.equal(name, "mesh.peers");
    assert.deepEqual(input, {});
    return { ready: true, localPeerId: "local-id", peers: [
      { peerId: "builder", labels: { team: "dev" }, services: [{ type: "a2a", name: "coding" }] },
    ] };
  });
  for (const compact of [false, true]) {
    const view = await host.render(host.screens.get("mesh").Component, props(compact));
    await press(view, "Machines");
    await expectText(t, view, /builder/);
    if (!visible(view).includes("team=dev")) await press(view, "Details");
    assert.doesNotMatch(visible(view), /Trust zone|Gateway/);
    assert.match(visible(view), /team=dev/);
    assert.match(visible(view), /a2a:\/\/coding/);
    await press(view, "Inspect this machine");
    assert.match(visible(view), /local-id/);
    await press(view, "Inspect machine · builder");
    assert.ok(view.root.findByType("ScrollView"));
    for (const node of view.root.findAllByType("Text")) {
      assert.ok(node.props.style.color);
      assert.equal(typeof node.props.style.fontSize, "number");
    }
  }
});

test("Overview and Machines surface a blocked discovery with a direct path to Settings on mobile and desktop", async t => {
  const host = clientHost(t, async () => ({ ready: false, peers: [], error: {
    code: "BRIDGE_TOKEN_MISSING", message: "Choose Restore bridge token in Settings to retry discovery.",
  } }));
  for (const compact of [true, false]) {
    const view = await host.render(host.screens.get("mesh").Component,
      { ...props(compact), host: { id: compact ? "phone" : "desktop" } });
    await expectText(t, view, /BRIDGE_TOKEN_MISSING/);
    for (const tab of ["Overview", "Machines"]) {
      await press(view, tab);
      assert.match(visible(view), /Restore bridge token/);
      assert.match(visible(view), /Open settings/);
      assert.doesNotMatch(visible(view), /Add a machine|No other machines|Checking mesh/);
    }
  }
});

test("the screen distinguishes startup, failure and zero matches across host switches", async t => {
  let data = { ready: false, peers: [], error: { code: "STARTING", message: "Mesh discovery is starting." } };
  const host = clientHost(t, async () => data);
  const screen = host.screens.get("mesh").Component;
  const view = await host.render(screen, props(false));
  await press(view, "Overview");
  await expectText(t, view, /starting/i);
  data = { ready: false, peers: [], error: { code: "FORBIDDEN", status: 403, message: "Check mesh policy." } };
  await host.render(screen, { ...props(true), host: { id: "two", label: "Second" } });
  await press(view, "Overview");
  await expectText(t, view, /Check mesh policy/);
  assert.match(visible(view), /FORBIDDEN/);
  assert.match(visible(view), /403/);
  assert.doesNotMatch(visible(view), /No other machines/);
  assert.doesNotMatch(visible(view), /Teams|Create team run/);
  data = { ready: true, localPeerId: "three", peers: [] };
  await host.render(screen, { ...props(true), host: { id: "three", label: "Third" } });
  await press(view, "Overview");
  await press(view, "Machines");
  await expectText(t, view, /No other machines/);
  assert.doesNotMatch(visible(view), /Check mesh policy/);
  data = { ready: true, runtime: "private", localPeerId: "four", peers: [] };
  await host.render(screen, { ...props(true), host: { id: "four", label: "Fourth" } });
  await press(view, "Overview");
  await expectText(t, view, /LOCAL ONLY/);
  assert.match(visible(view), /Private network ready/);
});

test("a saved native registration can be removed without trust or contacting the peer", async t => {
  const host = clientHost(t, async name => {
    if (name === "mesh.paired") return { peerIds: ["builder"] };
    if (name === "mesh.links") return { projects: [], links: [], projectsUnavailable: false, unattended: false };
    return { ready: true, localPeerId: "local-id", peers: [
      { peerId: "builder", labels: {}, services: [{ type: "mcp", name: "paseo" }] },
    ] };
  });
  const view = await host.render(host.screens.get("mesh").Component, props(true));
  await press(view, "Machines");
  await press(view, "Details");
  assert.match(visible(view), /Unpair/);
  assert.doesNotMatch(visible(view), /Refresh Native Host|Pair Native Host/);
});

test("Mesh identity mismatch requires tapping the confirmation modal before replacing the pin", async t => {
  const requests = [];
  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.links") return { projects: [], projectsUnavailable: false, unattended: false, links: [{ peerId: "builder", name: "builder",
      service: "paseo", state: "trusted", phase: "mutual", level: "approval", projects: [], suggested: [], history: [], at: Date.now(), validFor: 30000 }] };
    if (name === "mesh.paired") return { peerIds: ["builder"] };
    if (name === "mesh.pair") {
      requests.push(input);
      return input.confirmServerId ? { status: "paired", serverId: "srv_changed" }
        : { status: "server_id_mismatch", serverId: "srv_changed", confirmationId: "change1" };
    }
    return { ready: true, localPeerId: "local-id", peers: [
      { peerId: "builder", labels: {}, services: [{ type: "mcp", name: "paseo" }] },
    ] };
  });
  const view = await host.render(host.screens.get("mesh").Component, props(true));
  await press(view, "Machines");
  await expectText(t, view, /Details/);
  await press(view, "Details");
  await expectText(t, view, /Unpair/);
  await press(view, "Refresh Native Host");
  await expectText(t, view, /srv_changed/);
  assert.deepEqual(requests, [{ peerId: "builder", service: "paseo" }]);
  await press(view, "Replace verified identity");
  assert.equal(requests[1].confirmServerId, "srv_changed");
  assert.equal(requests[1].confirmationId, "change1");
});

test("the task editor saves one scoped execution without a roster or delegation tree", async t => {
  let saved;
  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.status") return { ready: true, localPeerId: "local" };
    if (name === "mesh.peers") return { ready: true, localPeerId: "local",
      peers: [{ peerId: "builder", labels: {}, services: [{ type: "mcp", name: "paseo" }] }] };
    if (name === "mesh.worker") return { peerId: "builder", runtime: "paseo", supportsNativePairing: false,
      allowlistedProjects: [{ projectId: "repo", name: "Sample" }] };
    assert.equal(name, "mesh.create-run");
    saved = input;
    return { id: crypto.randomUUID() };
  });
  const view = await host.render(host.screens.get("mesh").Component, props(false));
  const edit = (label, text, index = 0) => act(async () => {
    view.root.findAllByType("TextInput").filter(item => item.props.accessibilityLabel === label)[index].props.onChangeText(text);
  });
  await press(view, "Overview");
  await expectText(t, view, /No project tasks yet/);
  await press(view, "Tasks");
  await press(view, "New task");
  assert.doesNotMatch(visible(view), /team|member library|add role|suggest roles/i);
  await press(view, "Calling agent · Choose an agent in a local workspace");
  await press(view, "Captain · codex");
  await press(view, "Machine · Choose machine");
  await press(view, "builder");
  await expectText(t, view, /Choose project/);
  await press(view, "Shared project · Choose project");
  await press(view, "Sample");
  await edit("Task", "Build API");
  await press(view, "Work scope and base commit");
  await edit("Write paths", "src/lib, test/lib");
  await press(view, "Review task");
  await t.waitFor(() => assert.ok(saved));
  assert.equal(saved.lead, "lead");
  assert.equal(saved.assignments.length, 1);
  assert.equal(saved.assignments[0].title, "Build API");
  assert.deepEqual(saved.assignments[0].writes, ["src/lib", "test/lib"]);
  assert.deepEqual(saved.assignments[0].requires, []);
  assert.equal(saved.assignments[0].roster, undefined);
});

test("personal aliases survive navigation and cancel without changing the verified identity", async t => {
  const host = clientHost(t, async name => name === "mesh.peers"
    ? { ready: true, localPeerId: "me", peers: [{ peerId: "builder", labels: {}, services: [{ type: "a2a", name: "coding" }] }] }
    : { links: [], projects: [], unattended: false, projectsUnavailable: false });
  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await press(view, "Machines");
  await expectText(t, view, /builder/);
  await press(view, "Rename machine");
  await act(() => view.root.findByProps({ accessibilityLabel: "Friendly name" }).props.onChangeText("Build Mac"));
  await press(view, "Save name");
  await press(view, "Overview");
  await press(view, "Machines");
  await press(view, "Inspect machine · Build Mac");
  await press(view, "Rename machine");
  await press(view, "Cancel");
  assert.match(visible(view), /Build Mac/);
  assert.match(visible(view), /builder/);
  await press(view, "Rename machine");
  await press(view, "Use reported name");
  assert.doesNotMatch(visible(view), /Build Mac/);
});
