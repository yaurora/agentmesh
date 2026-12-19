import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry, serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

function clientHost(t, invoke) {
  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { SidebarRow: "SidebarRow", ScrollView: "ScrollView", Icon: "Icon",
      Modal: Object.assign(({ open, children }) => open ? children : null, { Content: "ModalContent" }),
      useToast: () => ({ error: assert.fail, show: () => {} }),
    },
    "@getpaseo/plugin/client": {
      useSubscription: () => ({ status: "live" }),
      usePaseo: () => ({ agents: { list: async () => ({
        entries: [{ agent: { id: "lead", title: "Captain", provider: "codex", workspaceId: "ws", status: "idle" } }],
        pageInfo: { hasMore: false },
      }) } }),
      useRpc: contract => async input => contract.output.parse(await invoke(contract.name, input)),
    },
  });
  const screens = new Map();
  const items = new Map();
  const add = map => item => {
    map.set(item.id, item);
    return () => map.delete(item.id);
  };
  const dispose = contribute({ addComposerItem: () => () => {}, onNotificationOpen: add(items), addWorkspacePanel: add(items), addComposerPillItem: add(items), addSettingsScreen: () => () => {}, addScreen: add(screens), addSidebarHeaderItem: add(items) });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let root;
  t.after(async () => {
    await act(async () => root?.unmount());
    dispose();
    client.clear();
    assert.equal(screens.size + items.size, 0);
  });
  return {
    screens, items,
    async render(Component, props) {
      const element = h(query.QueryClientProvider, { client }, h(Component, props));
      await act(async () => {
        if (root) root.update(element);
        else root = create(element);
      });
      return root;
    },
  };
}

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

const props = compact => ({
  host: { id: "laptop", label: "Laptop" },
  layout: { platform: compact ? "ios" : "web", compact },
  theme: { colors: { surface0: "#111", surface1: "#222", surface2: "#333", border: "#444",
    foreground: "#fff", foregroundMuted: "#bbb", accent: "#acd", statusSuccess: "#9d8",
    statusWarning: "#ed8", statusDanger: "#f88" } },
});

const visible = view => view.root.findAllByType("Text").map(node => node.children.join("")).join(" ");
async function expectText(t, view, pattern) {
  await t.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.match(visible(view), pattern);
  }, { timeout: 1000 });
}

async function press(view, label) {
  await act(async () => {
    const button = view.root.findAllByType("Pressable").find(node =>
      node.props.accessibilityLabel === label || node.findAllByType("Text").some(text => text.children.join("") === label));
    assert.ok(button, label);
    await button.props.onPress();
  });
}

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
    if (!visible(view).includes("local-id")) await press(view, "Connection details");
    assert.match(visible(view), /local-id/);
    assert.doesNotMatch(visible(view), /Trust zone|Gateway/);
    assert.match(visible(view), /team=dev/);
    assert.match(visible(view), /a2a:\/\/coding/);
    assert.ok(view.root.findByType("ScrollView"));
    for (const node of view.root.findAllByType("Text")) {
      assert.ok(node.props.style.color);
      assert.equal(typeof node.props.style.fontSize, "number");
    }
  }
});

test("Cockpit and Machines surface a blocked discovery with a direct path to Settings on mobile and desktop", async t => {
  const host = clientHost(t, async () => ({ ready: false, peers: [], error: {
    code: "BRIDGE_TOKEN_MISSING", message: "Choose Restore bridge token in Settings to retry discovery.",
  } }));
  for (const compact of [true, false]) {
    const view = await host.render(host.screens.get("mesh").Component,
      { ...props(compact), host: { id: compact ? "phone" : "desktop" } });
    await expectText(t, view, /BRIDGE_TOKEN_MISSING/);
    for (const tab of ["Cockpit", "Machines", "Overview"]) {
      if (tab !== "Cockpit") await press(view, tab);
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
  await press(view, "Teams");
  assert.match(visible(view), /Create team run/);
  assert.match(visible(view), /Discovery unavailable/);
  data = { ready: true, localPeerId: "three", peers: [] };
  await host.render(screen, { ...props(true), host: { id: "three", label: "Third" } });
  await press(view, "Overview");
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

test("editing the roster and deleting an earlier role preserves the review dependency", async t => {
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
  await expectText(t, view, /ONLINE/);
  await expectText(t, view, /Online/);
  await press(view, "Teams");
  await press(view, "Create team run");
  await edit("Team goal", "Ship the API");
  await press(view, "Lead agent · Choose an agent in a local workspace");
  await press(view, "Captain · codex");
  await press(view, "Machine · Choose machine");
  await press(view, "builder");
  await expectText(t, view, /Choose project/);
  await press(view, "Shared project · Choose project");
  await press(view, "Sample");
  await edit("Role", "Optional");
  await press(view, "Add role");
  await edit("Role", "Backend", 1);
  await edit("Task", "Build API", 1);
  await press(view, "Add reviewer");
  await edit("Role", "Developer", 1);
  await press(view, "Remove Optional");
  await press(view, "Overview");
  await press(view, "Teams");
  assert.match(visible(view), /Developer · Build API/);
  await press(view, "Work scope and base commit");
  const paths = view.root.findAllByType("TextInput").find(item => item.props.accessibilityLabel === "Write paths");
  assert.ok(!paths.props.maxLength || paths.props.maxLength > 240);
  await edit("Write paths", "src/../auth");
  assert.match(visible(view), /repository-relative paths/);
  await edit("Write paths", "src/auth, test/auth");
  await press(view, "Create run");
  assert.deepEqual(saved.assignments[0].writes, ["src/auth", "test/auth"]);
  assert.equal(saved.lead, "lead");
  assert.deepEqual(saved.assignments.map(a => [a.role, a.projectId, a.requires]),
    [["Developer", "repo", []], ["Reviewer", "repo", ["task-0"]]]);
});

for (const compact of [true,false]) test("goal preview, edits and cancel never dispatch · " + compact, async t => {
  const calls = [], runId = crypto.randomUUID();
  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.status") return { ready: true, localPeerId: "local" };
    if (name === "mesh.peers") return { ready: true, localPeerId: "local",
      peers: [{ peerId: "builder", labels: { os: "linux" }, services: [{ type: "mcp", name: "paseo" }] }] };
    if (name === "mesh.worker") return { peerId: "builder", runtime: "paseo", supportsNativePairing: false,
      allowlistedProjects: [{ projectId: "repo", name: "Checkout" }],
      placement: { providers: [{ id: "codex", freeSlots: 1 }], bases: { repo: "a".repeat(40) } } };
    assert.equal(name, "mesh.propose-run");
    calls.push(input);
    return { runId, blockers: [], roles: (input.roles ?? [{ id: "task-0", role: "Developer", peerId: "builder",
      provider: "codex", title: "Guard retries", check: "No duplicates", writes: ["server"], requires: [] }])
      .map(role => ({ ...role, reason: "linux · codex · No verified checkpoint" })) };
  });
  const view = await host.render(host.screens.get("mesh").Component, props(compact));
  const edit = (label, text) => act(async () => {
    view.root.findAllByType("TextInput").find(item => item.props.accessibilityLabel === label).props.onChangeText(text);
  });
  await press(view, "Overview");
  await expectText(t, view, /ONLINE/);
  await expectText(t, view, /Online/);
  await press(view, "Plan from a goal");
  await edit("Team goal", "Guard retries");
  await press(view, "Lead agent · Choose an agent in a local workspace");
  await press(view, "Captain · codex");
  await press(view, "Project and base · Choose a shared revision");
  await expectText(t, view, /Checkout/);
  await press(view, "Checkout · aaaaaaaaaaaa");
  await press(view, "Preview team");
  await expectText(t, view, /No verified checkpoint/);
  await edit("Role", "Engineer");
  assert.match(visible(view), /Developer → Engineer/);
  await press(view, "Review changes");
  await expectText(t, view, /Save for approval/);
  await press(view, "Cancel");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].runId, runId);
  assert.equal(calls[1].roles[0].role, "Engineer");
  assert.ok(calls.every(call => !call.save));
});
