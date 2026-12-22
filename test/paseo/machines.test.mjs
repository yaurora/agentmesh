import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

const requestId = "ea51260d-1eb2-43c5-b158-37392d8ed998";
const studio = { peerId: "builder", labels: { host: "Studio", os: "linux" }, services: [{ type: "mcp", name: "paseo" }] };
const relationship = patch => ({ peerId: "builder", name: "Studio", service: "paseo", projects: [], level: "approval", suggested: [],
  state: "connected", phase: "none", history: [], at: Date.now(), validFor: 30000, ...patch });

async function render(t, invoke, compact = false, settings) {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const add = () => () => {};
  let screen;
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { SettingsSelect: "SettingsSelect", ScrollView: "ScrollView", Icon: "Icon",
      Modal: Object.assign(() => null, { Content: "ModalContent" }), useToast: () => ({}) },
    "@getpaseo/plugin/client": {
      useSubscription: () => ({ status: "live" }),
      usePaseo: () => ({ projects: { list: async () => ({ projects: [
        { projectId: "repo", projectRootPath: "/repo", projectDisplayName: "Checkout" }] }) } }),
      useSettings: () => settings ?? ({ status: "ready", revision: "1", values: { allowedProjectIds: ["repo"], projectBindings: [] } }),
      useRpc: contract => async input => {
        const args = contract.input.parse(input);
        if (contract.name === "mesh.paseo-hosts") return contract.output.parse({ observedAt: Date.now(), total: 0, hosts: [] });
        if (contract.name === "mesh.paseo-nodes") {
          const self = { serverId: "srv_local", name: "Laptop", status: "online", enabled: true, linkKind: "self" };
          return contract.output.parse({ observedAt: Date.now(), total: 0, self, nodes: [self] });
        }
        return contract.output.parse(await invoke(contract.name, args));
      },
    },
  })({ addScreen(item) { screen = item; return add(); }, addComposerItem: add, addSidebarHeaderItem: add,
    addSettingsScreen: add, addWorkspacePanel: add, addComposerPillItem: add, onNotificationOpen: add });
  let tree;
  t.after(async () => { await act(() => tree?.unmount()); client.clear(); dispose(); });
  await act(async () => {
    tree = create(h(query.QueryClientProvider, { client }, h(screen.Component, {
      host: { id: "host", label: "Laptop" }, layout: { compact }, theme: { colors: {} },
    })));
  });
  const visible = () => tree.root.findAllByType("Text").map(node => node.children.join("")).join(" ");
  const find = label => tree.root.findAllByType("Pressable").find(node =>
    node.props.accessibilityLabel === label || node.findAllByType("Text").some(text => text.children.join("") === label));
  const press = label => act(async () => {
    const button = find(label);
    assert.ok(button && !button.props.disabled, label);
    await button.props.onPress();
  });
  const refreshLinks = () => act(async () => { await client.invalidateQueries({ queryKey: ["agentmesh", "host", "mesh.links"] }); });
  return { visible, press, find, refreshLinks, tree: () => tree };
}

for (const compact of [true, false]) test((compact ? "compact" : "wide") +
  " Machines connects with one request, then delegates only to projects the other machine shared", async t => {
  const gpu = { peerId: "gpu", labels: { host: "Compute" }, services: [{ type: "inference", name: "model" }] };
  let peers = [studio, gpu];
  let denied = false, inspections = 0, pending, link;
  const ui = await render(t, async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers };
    if (name === "mesh.links") return { links: link ? [link] : [], projects: [{ id: "repo", name: "Checkout" }], projectsUnavailable: false, unattended: true };
    if (name === "mesh.trust") {
      assert.deepEqual([input.peerId, input.local], ["builder", "lead"]);
      assert.deepEqual([input.action, input.level, input.projects], ["connect", "approval", []]);
      return link = relationship({ phase: "outgoing", requestId, level: "approval", projects: [] });
    }
    if (name === "mesh.status") return { ready: true, localPeerId: "lead" };
    if (name === "mesh.paired") return { peerIds: [] };
    if (name === "mesh.worker") { inspections++; await pending; }
    if (name === "mesh.worker") return denied ? { denied: true } : {
      peerId: "builder", runtime: "paseo", supportsNativePairing: false,
      allowlistedProjects: [{ projectId: "repo", name: "Private checkout" }],
      handoffs: [{ projectId: "repo", local: "portable", remote: "portable", matched: true }],
      placement: { providers: [{ id: "codex", freeSlots: 1 }], tools: ["node"] },
    };
    assert.equal(name, "mesh.match-workers");
    assert.deepEqual([input.provider, input.projectId], ["codex", "repo"]);
    if (denied) return { workers: [], excluded: [{ peerId: studio.peerId, reason: "FORBIDDEN" }] };
    return { workers: [{ peerId: "builder", provider: "codex", freeSlots: 1 }], excluded: [] };
  }, compact);
  const { visible, press, find } = ui;
  const lines = () => ui.tree().root.findAllByType("Pressable").filter(n => n.props.accessibilityLabel?.startsWith("Inspect connection"));
  await press("Machines");
  assert.match(visible(), /No Paseo hosts saved on this daemon/);
  assert.match(visible(), /2 other machines online/);
  assert.match(visible(), /Connect to send tasks between this machine and Studio/);
  assert.doesNotMatch(visible(), /Machine ID · builder|mcp:\/\/paseo/);
  await press("Inspect machine · Compute");
  assert.match(visible(), /inference:\/\/model/);
  assert.match(visible(), /Compute isn't offering Paseo/);
  peers = [studio, gpu, { ...studio, peerId: "new-peer", labels: { host: "Build Mac" } }];
  await press("Discover nodes");
  await t.waitFor(() => assert.match(visible(), /Machine ID · new-peer/));
  assert.equal(find("Inspect machine · Compute").props.accessibilityHint, "Discovery only");
  await press("Inspect machine · Compute");
  await press("Discover nodes");
  assert.match(visible(), /No new machines available/);
  assert.match(visible(), /inference:\/\/model/);
  await press("Tasks");
  await press("Machines");
  await t.waitFor(() => assert.match(visible(), /Connect to send tasks/));
  assert.doesNotMatch(visible(), /No new machines available|Machine ID · new-peer/);
  await press("Filter · MCP");
  assert.doesNotMatch(visible(), /Compute|inference:\/\/model/);
  await press("Inspect this machine");
  assert.match(visible(), /Machine ID · lead/);
  await press("Inspect machine · Studio");
  assert.match(visible(), /Machine ID · builder/);
  assert.equal(lines().length, 0);
  assert.match(visible(), /Available/);
  await press("Connect");
  assert.doesNotMatch(visible(), /Ask before each task|Codex Full Access|Checkout/);
  await press("Send request");
  assert.match(visible(), /Waiting for Studio to accept your request/);
  assert.equal(inspections, 0);
  link = { ...link, phase: "mutual", state: "trusted" };
  await ui.refreshLinks();
  assert.equal(lines()[0].props.accessibilityLabel, "Inspect connection · Studio · Connected");
  assert.match(visible(), /Connected · Restricted access/);
  assert.match(visible(), /Nothing shared yet/);
  assert.match(visible(), /Delegate a task to Studio/);
  assert.match(visible(), /Project · Private checkout/);
  assert.match(visible(), /continue on another machine/);
  assert.doesNotMatch(visible(), /Pair Native Host/);
  await press("Compare with other machines");
  assert.match(visible(), /Studio · codex · 1 free/);
  denied = true;
  await press("Plan here");
  assert.match(visible(), /refused the check|no longer shares/);
  assert.doesNotMatch(visible(), /Private checkout|Plan here|Pair Native Host/);
  await press("Filter · All");
  await press("Inspect this machine");
  assert.doesNotMatch(visible(), /mcp:\/\/paseo/);
  assert.match(visible(), /Machine ID · lead/);
  peers = [{ ...studio, services: gpu.services }];
  await press("Discover nodes");
  await press("Inspect machine · Studio");
  assert.match(visible(), /Studio isn't answering right now/);
  assert.ok(find("Disconnect"));
  assert.equal(lines().length, 0);
  peers = Array.from({ length: 7 }, (_, i) => ({ ...gpu, peerId: "gpu-" + i, labels: { host: "GPU-" + i } }));
  await press("Discover nodes");
  await press("Next machines");
  assert.match(visible(), /GPU-6/);
  await press("Inspect machine · GPU-6");
  assert.match(visible(), /Machine ID · gpu-6/);
  peers = [];
  await press("Discover nodes");
  assert.doesNotMatch(visible(), /GPU-6|inference:\/\/model/);
  assert.match(visible(), /No other machines are online in Mesh. Showing machines you connected before/);
  assert.match(visible(), /Offline/);
});

test("an incoming request opens in Machines, accepts without granting any projects", async t => {
  let link = relationship({ phase: "incoming", requestId, level: "unattended", suggested: ["repo"] });
  const accepted = [];
  const ui = await render(t, async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers: [studio] };
    if (name === "mesh.links") return { links: [link], projects: [{ id: "repo", name: "Checkout" }, { id: "docs", name: "Docs" }],
      projectsUnavailable: false, unattended: false };
    if (name === "mesh.status") return { ready: true, localPeerId: "lead" };
    if (name === "mesh.paired") return { peerIds: [] };
    if (name === "mesh.trust") {
      accepted.push(input);
      return link = relationship({ phase: "accepted", state: "trusted", requestId, level: "unattended", projects: input.projects });
    }
    if (name === "mesh.worker") return { denied: true };
    assert.fail(name);
  });
  const { visible, press, find } = ui;
  assert.doesNotMatch(visible(), /Overview/);
  await t.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.match(visible(), /Studio wants to connect/);
  }, { timeout: 1000 });
  assert.ok(find("Accept"));
  assert.match(visible(), /Legacy Full Access/);
  assert.doesNotMatch(visible(), /Same repository|Checkout|Docs/);
  await press("Accept");
  assert.deepEqual(accepted, [{ local: "lead", peerId: "builder", service: "paseo", action: "approve", requestId, projects: [] }]);
  await ui.refreshLinks();
  assert.match(visible(), /Nothing shared yet/);
  assert.ok(!find("Change shared projects"));
});

test("connected node links to project access and edits only its skills", async t => {
  const updates = [];
  let projectsUnavailable = false;
  const member = { local: "lead", peerId: "builder", name: "Studio", service: "paseo", introducedAt: 1,
    introducedBy: "registry", projects: ["repo"], skills: ["api","legacy"] };
  const ui = await render(t, async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers: [
      { ...studio, labels: { ...studio.labels, skills: "api,qa" } }] };
    if (name === "mesh.links") return { links: [], members: [member], approved: ["repo","app"],
      projects: [{ id: "repo", name: "Checkout" }, { id: "app", name: "Mobile" }, { id: "secret", name: "Private" }],
      projectsUnavailable, unattended: false };
    if (name === "mesh.worker") return { denied: true };
    if (name === "mesh.configure-machine") { updates.push(input); Object.assign(member, input); return { saved: true }; }
    return {};
  });
  await ui.press("Machines");
  await t.waitFor(() => assert.match(ui.visible(), /Linked projects/));
  assert.match(ui.visible(), /Checkout/);
  assert.doesNotMatch(ui.visible(), /Mobile|Private|Plan a task|qa/);
  assert.match(ui.visible(), /legacy · Unavailable/);
  await ui.press("Edit skills");
  assert.doesNotMatch(ui.visible(), /Mobile|Run tasks in/);
  await ui.press("Cancel");
  assert.deepEqual(updates, []);
  await ui.press("Edit skills");
  assert.doesNotMatch(ui.visible(), /Private/);
  assert.doesNotMatch(ui.visible(), /Mobile|Run tasks in/);

  await ui.press("legacy · Unavailable");
  await ui.press("qa");
  assert.deepEqual(updates, []);
  await ui.press("Save skills");
  assert.deepEqual(updates, [
    { local: "lead", peerId: "builder", skills: ["api","qa"] },
  ]);
  await ui.press("Edit skills");
  assert.equal(ui.find("Save skills").props.disabled, true);
  await ui.press("qa");
  member.skills = ["qa"];
  await ui.refreshLinks();
  assert.equal(ui.find("Save skills").props.disabled, true);
  assert.match(ui.visible(), /Assignments changed/);
  await ui.press("Cancel");
  projectsUnavailable = true;
  await ui.refreshLinks();
  await ui.press("Edit skills");
  assert.doesNotMatch(ui.visible(), /Checkout|Mobile|Assignments changed/);
  await ui.press("api");
  await ui.press("Save skills");
  assert.deepEqual(updates[1], { local: "lead", peerId: "builder", skills: ["qa","api"] });
});

for (const compact of [true, false]) test("project overview on " + (compact ? "compact" : "wide") + " controls read and execution separately", async t => {
  const saves = [];
  const ui = await render(t, async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers: [studio] };
    if (name === "mesh.manifest") return { peerId: "lead", os: "darwin", arch: "arm64", hardware: [],
      providers: [{ id: "codex", ready: true, models: [], modes: ["auto-review"] }], tools: [], skills: [],
      repositories: [], load: { active: 0, max: 1 }, allowClone: false, updatedAt: Date.now() };
    if (name === "mesh.links") return { links: [], localAccess: { repo: "none" }, members: [
      { local: "lead", peerId: "builder", name: "Studio", service: "paseo", introducedAt: 1, introducedBy: "registry", projects: [] },
    ], approved: ["repo"], projects: [{ id: "repo", name: "Checkout" }], projectsUnavailable: false, unattended: false };
    if (name === "mesh.repository") return { projectId: "repo", path: "/repo", name: "Checkout", branch: "main" };
    if (name === "mesh.worker") return { peerId: "builder", runtime: "paseo", supportsNativePairing: false,
      allowlistedProjects: [], placement: { providers: [{ id: "codex" }] } };
    if (name === "mesh.project-access") { saves.push(input); return { ok: true }; }
    return {};
  }, compact);
  await ui.press("Tasks");
  await ui.press("Open project · Checkout");
  assert.match(ui.visible(), /Repository.*main/);
  await ui.press("Edit access");
  assert.ok(ui.find("Run tasks · Studio").props.disabled);
  await ui.press("Read repository · Laptop");
  await ui.press("Run tasks · Laptop");
  await ui.press("Read repository · Studio");
  await ui.press("Run tasks · Studio");
  await ui.press("Save access");
  assert.deepEqual(saves, [{ local: "lead", projectId: "repo", edits: [{ peerId: "lead", before: "none", after: "run" }, { peerId: "builder", before: "none", after: "run" }] }]);
});

test("Browse binds a Paseo project without sending a grant or changing the existing team", async t => {
  const saves = [];
  const settings = { status: "ready", revision: "rev", values: { allowedProjectIds: ["old"], projectBindings: [{ id: "old", teamId: "team" }] },
    save: async (values, revision) => { saves.push({ values, revision }); settings.values = values; return true; } };
  const grants = [];
  const ui = await render(t, async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers: [] };
    if (name === "mesh.links") return { links: [], members: [], approved: settings.values.allowedProjectIds,
      projects: [{ id: "repo", name: "Checkout" }], projectsUnavailable: false, unattended: false };
    if (name === "mesh.project-access") grants.push(input);
    if (name === "mesh.bind-project") assert.deepEqual(input, { action: "link", path: "/repo" });
    if (["mesh.repository", "mesh.bind-project"].includes(name)) return { projectId: "repo", path: "/repo", name: "Checkout", branch: "main" };
    return {};
  }, true, settings);
  await ui.press("Tasks");
  await ui.press("Add project");
  await ui.press("Browse");
  await ui.press("Checkout");
  await ui.press("Link repository");
  assert.match(ui.visible(), /No machine access/);
  assert.deepEqual(grants, []);
  assert.deepEqual(saves, [{ revision: "rev", values: { allowedProjectIds: ["old", "repo"],
    projectBindings: [{ id: "old", teamId: "team" }, { id: "repo" }] } }]);
});

test("Project access shows inherited read grants and reports stale saves", async t => {
  const saves = [];
  const ui = await render(t, async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers: [studio] };
    if (name === "mesh.links") return { links: [relationship({ state: "trusted", projects: ["repo"] })],
      members: [{ local: "lead", peerId: "builder", name: "Studio", service: "paseo", introducedAt: 1, introducedBy: "registry" }],
      approved: ["repo"], projects: [{ id: "repo", name: "Checkout" }], projectsUnavailable: false, unattended: false };
    if (name === "mesh.repository") return { projectId: "repo", path: "/repo", name: "Checkout" };
    if (name === "mesh.project-access") { saves.push(input); throw new Error("Project access changed."); }
    return {};
  }, false);
  await ui.press("Tasks");
  await ui.press("Open project · Checkout");
  await ui.press("Edit access");
  assert.ok(ui.find("Read repository · Studio").props.accessibilityState.checked);
  await ui.press("Read repository · Studio");
  await ui.press("Save access");
  assert.deepEqual(saves[0].edits, [{ peerId: "builder", before: "read", after: "none" }]);
  assert.match(ui.visible(), /Access changed/);
});
