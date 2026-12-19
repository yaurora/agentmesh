import assert from "node:assert/strict";
import { useState, act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

function clientHost(t, invoke, sdk = {}) {
  const docs = new Map();
  const revisions = new Map();

  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { SidebarRow: "SidebarRow", ScrollView: "ScrollView", Icon: "Icon", TextInput: "TextInput",
      Modal: Object.assign(({ open, children }) => open ? children : null, { Content: "ModalContent" }),
      useToast: () => ({ error: assert.fail, show: () => {} }),
    },
    "@getpaseo/plugin/client": {
      useSettings(def) {
        const [values, set] = useState(() => docs.get(def.id) ?? def.schema.parse({}));
        const revision = revisions.get(def.id) ?? 1;
        return { status: "ready", saving: false, revision: String(revision), values, save: async (value, expected) => {
          if (expected !== String(revisions.get(def.id) ?? 1)) return false;
          const parsed = def.schema.parse(value);
          docs.set(def.id, parsed);
          revisions.set(def.id, revision + 1);
          set(parsed);
          return true;
        } };
      },
      useSubscription: () => ({ status: "live" }),
      usePaseo: () => ({ agents: { list: async () => ({
        entries: [{ agent: { id: "lead", title: "Captain", provider: "codex", workspaceId: "ws", status: "idle" } }],
        pageInfo: { hasMore: false },
      }) } }),
      useRpc: contract => async input => contract.output.parse(await invoke(contract.name, input)),
      ...sdk,
    },
  });
  const screens = new Map();
  const items = new Map();
  const panels = new Set();
  const add = map => item => {
    map.set(item.id, item);
    return () => map.delete(item.id);
  };
  const dispose = contribute({ addComposerItem: () => () => {}, onNotificationOpen: add(items), addWorkspacePanel(item) {
    const remove = add(items)(item);
    panels.add(item);
    return () => { panels.delete(item); remove(); };
  }, addComposerPillItem: add(items), addSettingsScreen: () => () => {}, addScreen: add(screens), addSidebarHeaderItem: add(items) });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let root;
  t.after(async () => {
    await act(async () => root?.unmount());
    dispose();
    client.clear();
    assert.equal(screens.size + items.size, 0);
  });
  return {
    screens, items, panels,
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

export { clientHost, props, visible, expectText, press };

// Older inspector scenarios start from a bound, successfully scanned Explorer panel.
export function workspaceScan() {
  return { project: "Workspace", revision: "b".repeat(40), fingerprint: "a".repeat(64),
    dirty: false, ready: false, custom: false, scannedAt: Date.now(), items: [], documents: [], history: [] };
}

export async function openWorkspaceTasks(view) {
  await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
  await press(view, "Show workspace tasks");
}
