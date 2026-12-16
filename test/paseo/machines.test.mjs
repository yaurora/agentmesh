import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

for (const compact of [true, false]) test((compact ? "compact" : "wide") +
  " Machines separates discovery, caller rights and verified matches and forgets revoked access", async t => {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const peer = { peerId: "builder", labels: { host: "Studio", os: "linux" }, services: [{ type: "mcp", name: "paseo" }] };
  let denied = false;
  const gpu = { peerId: "gpu", labels: { host: "Compute" }, services: [{ type: "inference", name: "model" }] };
  let peers = [peer, gpu];
  let inspections = 0, pending, link;
  const requestId = "ea51260d-1eb2-43c5-b158-37392d8ed998";
  const invoke = async (name, input) => {
    if (name === "mesh.peers") return { ready: true, localPeerId: "lead", peers };
    if (name === "mesh.links") return { links: link ? [link] : [], projects: ["repo"] };
    if (name === "mesh.trust") {
      assert.equal(input.peerId, "builder");
      assert.equal(input.local, "lead");
      if (input.action === "check") return link = { peerId: "builder", name: "Studio", service: "paseo", projects: [],
        state: "connected", phase: "none", history: [], at: Date.now(), validFor: 30000 };
      assert.equal(input.action, "request");
      assert.deepEqual(input.projects, []);
      return link = { ...link, phase: "outgoing", requestId };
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
    assert.equal(input.provider, "codex");
    assert.equal(input.projectId, "repo");
    if (denied) return { workers: [], excluded: [{ peerId: peer.peerId, reason: "FORBIDDEN" }] };
    return { workers: [{ peerId: "builder", provider: "codex", freeSlots: 1 }], excluded: [] };
  };
  const add = () => () => {};
  let screen;
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { SettingsSelect: "SettingsSelect", ScrollView: "ScrollView", Icon: "Icon",
      Modal: Object.assign(() => null, { Content: "ModalContent" }), useToast: () => ({}) },
    "@getpaseo/plugin/client": {
      useSubscription: () => ({ status: "live" }),
      useRpc: contract => async input => contract.output.parse(await invoke(contract.name, contract.input.parse(input))),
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
  const press = label => act(async () => {
    const button = tree.root.findAllByType("Pressable").find(node =>
      node.props.accessibilityLabel === label || node.findAllByType("Text").some(text => text.children.join("") === label));
    assert.ok(button && !button.props.disabled, label);
    await button.props.onPress();
  });
  await press("Machines");
  assert.match(visible(), /Machine mesh/);
  assert.match(visible(), /Studio/);
  assert.equal(inspections, 0);
  await press("Inspect machine · Compute");
  assert.match(visible(), /inference:\/\/model/);
  await press("Filter · MCP");
  assert.doesNotMatch(visible(), /Compute|inference:\/\/model/);
  assert.equal(inspections, 0);
  assert.doesNotMatch(visible(), /Peer ID · builder/);
  await press("Connection details");
  assert.match(visible(), /Local peer · lead/);
  assert.doesNotMatch(visible(), /Plan a task/);
  await press("Services and access");
  assert.match(visible(), /Peer ID · builder/);
  const lines = () => tree.root.findAllByType("Pressable").filter(n => n.props.accessibilityLabel?.startsWith("Inspect connection"));
  assert.equal(inspections, 0);
  assert.equal(lines().length, 0);
  await press("List");
  assert.match(visible(), /Discovered/);
  await press("Map");
  await press("Check connection");
  assert.equal(lines().length, 1);
  await press("Inspect connection · Studio · Connected");
  await press("Review trust");
  await press("Request trust");
  assert.match(visible(), /Awaiting approval/);
  assert.equal(inspections, 0);
  link = { ...link, phase: "mutual", state: "trusted" };
  await act(async () => { await client.invalidateQueries({ queryKey: ["agentmesh", "host", "mesh.links"] }); });
  assert.equal(lines()[0].props.accessibilityLabel, "Inspect connection · Studio · Trusted");
  assert.match(visible(), /Private checkout/);
  assert.match(visible(), /Portable handoff/);
  assert.match(visible(), /codex/);
  assert.doesNotMatch(visible(), /Pair Native Host/);
  await press("Hide details");
  let resume;
  pending = new Promise(resolve => { resume = resolve; });
  await press("Services and access");
  assert.doesNotMatch(visible(), /Private checkout|codex|Portable handoff/);
  await act(async () => { resume(); await pending; });
  assert.match(visible(), /Private checkout/);
  await press("Compare machines");
  assert.match(visible(), /Eligible/);
  assert.match(visible(), /Plan a task/);
  denied = true;
  await press("Plan a task");
  assert.match(visible(), /Access denied/);
  assert.match(visible(), /Discovery only/);
  assert.match(visible(), /mcp:\/\/paseo/);
  assert.doesNotMatch(visible(), /Private checkout|codex|Portable handoff|Eligible|Plan a task|Pair Native Host/);
  await press("Filter · All");
  await press("Inspect machine · Studio");
  await press("Inspect this machine");
  assert.doesNotMatch(visible(), /Machine inspector|mcp:\/\/paseo/);
  assert.match(visible(), /Local peer · lead/);
  assert.doesNotMatch(visible(), /Peer ID · builder/);
  peers = [{ ...peer, services: gpu.services }];
  await press("Refresh");
  await press("Inspect machine · Studio");
  assert.match(visible(), /Revoke trust/);
  assert.equal(lines().length, 0);
  assert.doesNotMatch(visible(), /Private checkout/);
  peers = Array.from({ length: 7 }, (_, i) => ({ ...gpu, peerId: "gpu-" + i, labels: { host: "GPU-" + i } }));
  await press("Refresh");
  await press("Next machines");
  assert.match(visible(), /GPU-6/);
  await press("Inspect machine · GPU-6");
  assert.match(visible(), /Peer ID · gpu-6/);
  peers = [];
  await press("Refresh");
  assert.doesNotMatch(visible(), /GPU-6|inference:\/\/model/);
  assert.match(visible(), /No peers are advertising services/);
  assert.match(visible(), /Offline/);
  assert.equal(lines().length, 0);
});
