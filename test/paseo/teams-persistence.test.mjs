import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { entry, serverHost } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

test("Google integration publishes a normalized capability manifest without registering team services", async t => {
  const node = await startNode(t, "tcp", "mbp");
  const settings = {
    nodeTransport: "tcp",
    nodePort: node.server.address().port,
    allowCloneMissingRepos: true,
    allowedProjectIds: ["p1"],
  };
  const paseo = {
    projects: {
      async list() {
        return { projects: [{ projectId: "p1", projectDisplayName: "Checkout", projectRootPath: "/Users/me/private/checkout" }] };
      },
    },
    providers: {
      async listAvailable() { return { providers: [{ provider: "codex", available: true }, { provider: "claude", available: true }] }; },
      async listModels(p) { return { models: [{ id: p + "-v1", isDefault: true, isSelectable: true }] }; },
      async listModes() { return { modes: [{ id: "auto-review" }, { id: "default" }] }; },
    },
  };
  const host = await serverHost(t, node.dataDir, {
    settings,
    paseo,
    async execCommand(cmd, args) {
      if (cmd === "git" && args[0] === "config") return { stdout: "git@github.com:Acme/Checkout-API.git\n" };
      return { stdout: "" };
    },
  });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));

  // Manifest exposes normalized repository IDs and NEVER leaks local paths
  const manifest = await host.rpc("mesh.manifest");
  assert.deepEqual(manifest.repositories, ["github.com/acme/checkout-api"]);
  assert.equal(manifest.allowClone, true);
  assert.equal(manifest.providers.length, 2);
  assert.doesNotMatch(JSON.stringify(manifest), /\/Users\/me\/private/);

  assert.equal(host.hasRpc("mesh.teams.list"), false);
  assert.equal(host.hasRpc("mesh.teams.import"), false);
  assert.equal(host.hasRpc("mesh.teams.save"), false);
  assert.equal(host.hasRpc("mesh.teams.resolve-conflict"), false);
  assert.equal(host.hasRpc("mesh.propose-run"), false);
});

test("machine and attempt inspection remain available for historical runs without a team library", async t => {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let Screen, push;
  const noop = () => () => {};
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": {
      SidebarRow: "SidebarRow", ScrollView: "ScrollView", Icon: "Icon", ProviderIcon: "ProviderIcon",
      SettingsSelect: "SettingsSelect", TextInput: "TextInput",
      Modal: Object.assign(({ open, children }) => (open ? children : null), { Content: "ModalContent" }),
      useToast: () => ({ show: () => {}, error: () => {} }),
    },
    "@getpaseo/plugin/client": {
      useSubscription(contract, _, onEvent) {
        if (contract.name === "mesh.events") push = payload => onEvent(contract.event.parse(payload));
        return { status: "live" };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.peers") {
          return {
            ready: true, localPeerId: "mbp",
            peers: [{ peerId: "studio", labels: { host: "Mac Studio", os: "darwin", arch: "arm64" }, services: [{ type: "mcp", name: "paseo" }] }],
          };
        }
        if (contract.name === "mesh.status") return { ready: true, localPeerId: "mbp" };
        if (contract.name === "mesh.links") return { links: [], members: [{ peerId: "studio", name: "Mac Studio", service: "paseo" }], projects: [], projectsUnavailable: false, unattended: false };
        if (contract.name === "mesh.task-action") {
          assert.ok(["activity", "exchanges"].includes(input.action));
          return { entries: [], conversation: { worker: "nova", lead: "lead", peerId: "studio",
            meshTaskId: "m1", revision: 1, serverId: "paseo-studio",
            exchanges: [{ direction: "to-worker", at: new Date().toISOString() }],
            relay: { peerId: "test", role: "Sage", phase: "Testing", exchanges: [{ direction: "to-worker", at: new Date().toISOString() }] },
            messages: input.action === "exchanges" ? [] : [{ at: new Date().toISOString(), text: "Checking retry limits" }] } };
        }
        if (contract.name === "mesh.paired") return { peerIds: [] };
        if (contract.name === "mesh.introduce-machine") return { local: "mbp", peerId: "studio", name: "Mac Studio", service: "paseo", introducedAt: 1, introducedBy: "registry" };
        return contract.output.parse({});
      },
      useAgent: () => null,
      useSettings: () => ({ status: "loading" }),
    },
  })({
    addScreen(item) { Screen = item.Component; return noop(); },
    addSidebarHeaderItem: noop, addSettingsScreen: noop, addWorkspacePanel: noop,
    addComposerPillItem: noop, addComposerItem: noop, onNotificationOpen: noop,
  });

  const opened = [];
  let root;
  t.after(async () => { await act(async () => root?.unmount()); client.clear(); dispose(); });
  const theme = {
    colors: {
      surface0: "#06090F", surface1: "#0C111B", surface2: "#131B2A", border: "#334155",
      foreground: "#F1F5F9", foregroundMuted: "#7C8DA6", accent: "#22D3EE", accentForeground: "#032029",
      statusSuccess: "#10B981", statusWarning: "#F59E0B", statusDanger: "#FB7185",
    },
    fontSize: { sm: 12, base: 14, lg: 16, xl: 20 },
  };
  const renderScreen = compact => h(query.QueryClientProvider, { client }, h(Screen, {
      host: { id: "mbp", label: "MacBook Pro" }, navigation: { openAgent: ref => opened.push(ref) }, layout: { platform: "web", compact }, theme, params: {},
    }));
  await act(async () => { root = create(renderScreen(false)); });

  const text = () => root.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
  const press = async label => {
    await act(async () => {
      const btn = root.root.findAllByType("Pressable").find(b =>
        b.props.accessibilityLabel === label || b.findAllByType("Text").some(x => x.children.join("") === label));
      assert.ok(btn, `Expected button: ${label}`);
      await btn.props.onPress();
    });
  };

  // Inspect hardware from the selected machine
  await press("Machines");
  await press("Inspect machine · Mac Studio");
  assert.match(text(), /Mac Studio/);
  assert.match(text(), /darwin · arm64/);

  await press("Tasks");
  const snapshot = {
    tasks: [],
    runs: [{
      id: "r1", owner: "mbp", lead: "lead", workspaceId: "ws", title: "Checkout", revision: 1, total: 1, completed: 0,
      team: { id: "t1", name: "Core Engineering" },
      schedule: { source: "Core Engineering", digest: "b".repeat(64), maxParallel: 1, requirements: [] },
      members: [{ id: "be", rosterId: "be", role: "Backend Engineer", peerId: "studio", provider: "codex" }],
      tasks: [{
        id: "t1", memberId: "be", title: "Guard retries", projectId: "checkout", state: "working",
        requires: [], waiting: [], attempts: [], confirmedProvider: "codex", protocol: "mcp", meshTaskId: "m1", agentId: "nova", assignmentRevision: 1,
        relayed: { role: "QA", peerId: "worker", phase: "Test results", state: "working", asOf: new Date().toISOString() },
      }],
    }],
  };
  await act(async () => push(snapshot));
  await press("Inspect Guard retries · t1");
  assert.doesNotMatch(text(), /Member library|Import team|New team|Team-state/);
  assert.match(text(), /Provider & Execution/);
  await press("Inspector · Recovery");
  assert.match(text(), /No verified checkpoint/);
  await press("Inspector · All");
  assert.match(text(), /Confirmed · codex/);
  const replacement = structuredClone(snapshot);
  replacement.runs[0].tasks[0].meshTaskId = "m2";
  await act(async () => push(replacement));
  assert.match(text(), /This attempt is no longer current/);
});
