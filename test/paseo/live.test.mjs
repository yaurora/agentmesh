import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

const task = {
  meshTaskId: "task1", state: "input_required", projectId: "sample", peerId: "builder", protocol: "mcp",
  direction: "outbound", agentId: "agent1", workspaceId: "workspace1", git: { branch: "topic", dirty: true },
  pendingPermission: { kind: "tool", permissionId: "pending", toolName: "review", title: "Check changes" },
};
const colors = { surface0: "#111", surface1: "#222", surface2: "#333", foreground: "#eee",
  foregroundMuted: "#aaa", accent: "#abc", statusDanger: "#f88", statusWarning: "#fc7", statusSuccess: "#7ec", border: "#444" };

function install(t) {
  const parts = new Map();
  const calls = [];
  let notify, push, root, wrapped = false;
  const add = item => { parts.set(item.id, item.Component); return () => parts.delete(item.id); };
  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { ComposerPill: "ComposerPill", ScrollView: "ScrollView", useToast: () => ({}) },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ id, name: "Workspace" }),
      useAgent: (id, select) => select({ id, title: "Review", workspaceId: "workspace1", metadata: { "agentmesh.wrap": wrapped } }),
      useSettings: () => ({ status: "ready", values: {} }),
      useSubscription(contract, input, onEvent) {
        assert.equal(contract.name, "mesh.events");
        push = tasks => onEvent(contract.event.parse({ tasks }));
        return { status: "live" };
      },
      useRpc: contract => async input => {
        calls.push([contract.name, input]);
        if (contract.name === "mesh.task-action") return { entries: ["Review complete"] };
        if (contract.name === "mesh.peers") return { ready: true, localPeerId: "local", peers: [] };
        return { ok: true };
      },
    },
  });
  const cleanup = contribute({
    addScreen: add, addWorkspacePanel: add, addComposerPillItem: add, addSettingsScreen: add,
    addComposerItem: add, addSidebarHeaderItem: add,
    onNotificationOpen(handler) { notify = handler; return () => { notify = undefined; }; },
  });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(async () => {
    await act(async () => root?.unmount());
    await cleanup();
    client.clear();
    assert.equal(parts.size, 0);
    assert.equal(notify, undefined);
  });
  return {
    calls, notify, wrap() { wrapped = true; },
    send: tasks => act(async () => push(tasks)),
    async show(id, compact = false, extra = {}) {
      const Component = typeof id === "string" ? parts.get(id) : id;
      assert.ok(Component, String(id));
      const child = h(Component, { host: { id: "host" }, theme: { colors }, layout: { compact },
        agentId: "agent1", workspaceId: "workspace1", ...extra });
      const element = h(query.QueryClientProvider, { client }, child);
      await act(async () => { if (root) root.update(element); else root = create(element); });
      return root;
    },
  };
}

const text = view => view.root.findAllByType("Text").map(n => n.children.join("")).join(" ");

test("workspace tasks display Git and each permission kind, send scoped decisions and route taps", async t => {
  const ui = install(t);
  for (const compact of [true, false]) {
    const view = await ui.show("mesh-tasks", compact);
    for (const kind of ["tool", "plan", "question", "mode", "other"]) {
      await ui.send([{ ...task, pendingPermission: { ...task.pendingPermission, kind } }]);
      assert.match(text(view), /topic/);
      assert.match(text(view), new RegExp(kind, "i"));
      const button = view.root.findAllByType("Pressable").find(n => n.props.accessibilityLabel === "Allow");
      await act(async () => button.props.onPress());
      assert.deepEqual(ui.calls.at(-1), ["mesh.respond-permission", { meshTaskId: "task1", permissionId: "pending", decision: "allow" }]);
    }
  }
  let destination;
  const open = data => ui.notify({ event: { data }, navigation: { openAgent: target => destination = target },
    openScreen: target => destination = target });
  open({ agentId: "agent1" });
  assert.deepEqual(destination, { agentId: "agent1" });
  open({});
  assert.deepEqual(destination, { screenId: "mesh" });
});

test("composer pill hides when idle and opens a bounded active task or wrap popover", async t => {
  const ui = install(t);
  let content;
  const view = await ui.show("mesh-status", true, { openPopover: c => content = c });
  await ui.send([]);
  assert.equal(view.toJSON(), null);
  await ui.send([task]);
  view.root.findByType("ComposerPill").props.onPress();
  await ui.show(content, true);
  await ui.send([task]);
  assert.match(text(view), /builder/);
  assert.ok(view.root.findAllByType("View").some(n => n.props.style.flex === 1 && n.props.style.minHeight === 0));
  ui.wrap();
  await ui.show("mesh-status");
  await ui.send([]);
  assert.match(view.root.findByType("ComposerPill").props.label, /wrap/i);
});

test("task cards send linked activity and cancel actions only when available", async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks");
  const row = { ...task, state: "working", pendingPermission: undefined };
  const action = name => view.root.findAllByType("Pressable").find(n => n.props.accessibilityLabel === name);
  await ui.send([row]);
  await act(async () => action("Activity").props.onPress());
  assert.deepEqual(ui.calls.at(-1), ["mesh.task-action", { meshTaskId: "task1", action: "activity" }]);
  assert.match(text(view), /Review complete/);
  await ui.send([{ ...row, protocol: "a2a" }]);
  assert.ok(!action("Activity"));
  await act(async () => action("Cancel").props.onPress());
  assert.deepEqual(ui.calls.at(-1), ["mesh.task-action", { meshTaskId: "task1", action: "cancel" }]);
  for (const update of [{ direction: "inbound" }, { state: "submitted" }, { state: "completed" }]) {
    await ui.send([{ ...row, ...update }]);
    assert.ok(!action("Cancel"));
    if (update.state !== "completed") assert.ok(!action("Activity"));
  }
});
