import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

const darkTheme = {
  colors: {
    surface0: "#06090F", surface1: "#0C111B", surface2: "#131B2A", border: "#94A3B824",
    foreground: "#F1F5F9", foregroundMuted: "#7C8DA6", accent: "#22D3EE", accentForeground: "#032029",
    statusSuccess: "#10B981", statusWarning: "#F59E0B", statusDanger: "#FB7185",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 20 },
};

const lightTheme = {
  colors: {
    surface0: "#F4F6FA", surface1: "#FFFFFF", surface2: "#E8EEF5", border: "#0F172A1A",
    foreground: "#0F172A", foregroundMuted: "#64748B", accent: "#0891B2", accentForeground: "#FFFFFF",
    statusSuccess: "#059669", statusWarning: "#D97706", statusDanger: "#DC2626",
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 20 },
};

async function mountMesh(t, { status = "live", compact = false, theme = darkTheme, peers = [], runs = [], tasks = [] } = {}) {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let Screen;
  const push = new Map();
  const noop = () => () => {};
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": {
      SidebarRow: "SidebarRow", ScrollView: "ScrollView", Icon: "Icon", ProviderIcon: "ProviderIcon",
      SettingsSelect: "SettingsSelect", SettingsCard: "SettingsCard", SettingsInput: "SettingsInput",
      SettingsAction: "SettingsAction", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection",
      SettingsSwitch: "SettingsSwitch", TextInput: "TextInput",
      Modal: Object.assign(({ open, children }) => (open ? children : null), { Content: "ModalContent" }),
      useToast: () => ({ show: () => {}, error: () => {} }),
    },
    "@getpaseo/plugin/client": {
      useSubscription(contract, _, onEvent) {
        push.set(contract.name, payload => onEvent(contract.event.parse(payload)));
        return { status };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.peers") return { ready: true, localPeerId: "local", peers };
        if (contract.name === "mesh.status") return { ready: true, localPeerId: "local" };
        if (contract.name === "mesh.links") return { links: [], projects: [], projectsUnavailable: false, unattended: false };
        if (contract.name === "mesh.machines") return { localPeerId: "local", machines: [], pendingRemovals: [] };
        return contract.output.parse({});
      },
      usePaseo: () => ({ agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } }),
      useAgent: () => null,
      useSettings: () => ({ status: "loading" }),
    },
  })({
    addScreen(item) { Screen = item.Component; return noop(); },
    addSidebarHeaderItem: noop, addSettingsScreen: noop, addWorkspacePanel: noop,
    addComposerPillItem: noop, addComposerItem: noop, onNotificationOpen: noop,
  });
  let root;
  t.after(async () => { await act(async () => root?.unmount()); client.clear(); dispose(); });
  await act(async () => {
    root = create(h(query.QueryClientProvider, { client }, h(Screen, {
      host: { id: "mbp", label: "MacBook Pro" }, layout: { platform: compact ? "ios" : "web", compact }, theme, params: {},
    })));
  });
  if (runs.length || tasks.length) {
    await act(async () => push.get("mesh.events")({ tasks, runs }));
  }
  const text = () => root.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
  const buttons = () => root.root.findAllByType("Pressable");
  const openTasks = () => act(async () => buttons().find(b => b.props.accessibilityLabel === "Tasks").props.onPress());
  const pushAnchor = payload => act(async () => push.get("mesh.anchor.events")(payload));
  return { root, text, buttons, openTasks, pushAnchor };
}

function assertTextStyles(ui) {
  for (const node of ui.root.root.findAllByType("Text")) {
    assert.ok(node.props.style?.color, "Every Text must set a theme color");
    assert.equal(typeof node.props.style?.fontSize, "number", "Every Text must set a numeric fontSize");
  }
}

test("Pulse Mesh shell renders decisions, themed text, and desktop/mobile navigation across dark and light themes", async t => {
  for (const [compact, theme] of [[false, darkTheme], [true, lightTheme]]) {
    const ui = await mountMesh(t, { compact, theme });
    assert.doesNotMatch(ui.text(), /AGENT MESH|Plan from a goal/i);
    assert.doesNotMatch(ui.text(), /Overview/);
    assert.match(ui.text(), /Tasks/);
    assert.doesNotMatch(ui.text(), /Teams|New team|Member library/);
    assert.match(ui.text(), /Machines/);
    assert.match(ui.text(), /Settings/);
    assert.doesNotMatch(ui.text(), /Cockpit/);
    assertTextStyles(ui);
    await ui.openTasks();
    assert.match(ui.text(), /Projects/);
    assert.doesNotMatch(ui.text(), /Off-host backup|100%/i);
    assertTextStyles(ui);
  }
});

test("Pulse Mesh shell enforces fail-closed stale lock when disconnected", async t => {
  const ui = await mountMesh(t, {
    status: "error",
    compact: false,
    tasks: [{
      meshTaskId: "t1", state: "input_required", projectId: "repo", peerId: "studio",
      protocol: "mcp", direction: "outbound",
      pendingPermission: { kind: "tool", permissionId: "p1", toolName: "xcodebuild", title: "Run tests" },
    }],
  });
  assert.match(ui.text(), /Disconnected|Last confirmed/i);
  assert.match(ui.text(), /locked/i);
  const submitGoal = () => ui.buttons().find(b => b.props.accessibilityLabel === "Submit Goal");
  assert.equal(submitGoal(), undefined, "Unknown role must not expose Submit Goal");
  const assertWritesLocked = () => {
    const writes = ["Allow", "Deny", "Plan from a goal", "Dispatch Goal", "Cancel", "Submit Goal",
      "Cancel Goal", "Register Worker", "Remove", "Readmit", "Readmit Worker"];
    const enabled = ui.buttons().filter(b => writes.includes(b.props.accessibilityLabel) && !b.props.disabled);
    assert.equal(enabled.length, 0, "Stale view must not expose enabled mutating controls");
  };
  assertWritesLocked();

  await ui.openTasks();
  await ui.pushAnchor({
    streamId: crypto.randomUUID(), revision: 1, anchorStatus: "ready", role: "cockpit",
    goals: [], openEscalations: [], activeWorkerAttempts: [], activeVerifications: [], recentFailovers: [],
  });
  assert.match(ui.text(), /Disconnected|Last confirmed/i);
  assert.match(ui.text(), /locked/i);
  assert.match(ui.text(), /Anchor subscription disconnected/i);
  assert.equal(submitGoal(), undefined);
  assertWritesLocked();

  await ui.openTasks();
  assert.match(ui.text(), /Disconnected|Last confirmed/i);
  assert.match(ui.text(), /locked/i);
  assertWritesLocked();
});
