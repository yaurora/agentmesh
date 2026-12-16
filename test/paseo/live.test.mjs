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
        push = (tasks, runs, version) => onEvent(contract.event.parse({ tasks, runs, ...version }));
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
    addComposerItem: add, addSidebarHeaderItem: item => add({ ...item, id: "sidebar-" + item.id }),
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
    send: (tasks, runs, version) => act(async () => push(tasks, runs, version)),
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

test("old or repeated updates cannot repopulate cleared tasks, and a fresh stream starts with a full snapshot", async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks");
  const streamId = "cafef00d-2222-4222-8222-111111111111";
  await ui.send([], [], { streamId, revision: 4 });
  for (const revision of [3, 4]) {
    await ui.send([task], [], { streamId, revision });
    assert.doesNotMatch(text(view), /Check changes/);
  }
  await ui.send([task], [], { streamId: "cafef00d-2222-4222-8222-111111111112", revision: 1 });
  assert.match(text(view), /Check changes/);
});

test("team, machine and dependency views retain selection, progress and workspace isolation", async t => {
  const ui = install(t);
  const worker = { id: "dev", role: "Developer", peerId: "builder", provider: "codex" };
  const job = { id: "api", title: "Build API", projectId: "repo", memberId: "dev", state: "working", requires: [],
    waiting: [], attempts: [], confirmedProvider: "codex", agentId: "worker1",
    progress: { phase: "Type checking", milestones: [{ id: "ts", done: true }] } };
  const run = { id: "r", lead: "agent1", owner: "mac", title: "Release", workspaceId: "workspace1",
    revision: 1, total: 2, completed: 0, members: [worker, { id: "qa", role: "QA", peerId: "linux" }],
    tasks: [job, { ...job, id: "verify", memberId: "qa", state: "blocked", waiting: ["api"], requires: ["api"], title: "Run QA" }] };
  for (const compact of [true, false]) {
    const view = await ui.show("mesh-tasks", compact);
    await ui.send([], [run, { ...run, id: "s", title: "Other run", workspaceId: "other" }]);
    assert.match(text(view), /Release/);
    assert.doesNotMatch(text(view), /Other run/);
    const choose = name => act(async () => view.root.findAllByType("Pressable").find(p => p.props.accessibilityLabel === name).props.onPress());
    await choose(compact ? "Build API" : "Inspect Build API · api");
    await choose("Machines");
    assert.match(text(view), /Type checking/);
    assert.match(text(view), /Confirmed · codex/);
    await choose("Dependencies");
    assert.match(text(view), /Waiting for Build API/);
    assert.match(text(view), /0 of 2/);
    await choose("Team");
  }
});

for (const compact of [true,false]) test("coordination shows the blocker and requires a current review · " + (compact ? "compact" : "wide"), async t => {
  const ui = install(t);
  const view = await ui.show("mesh", compact);
  const common = { projectId: "checkout", repositoryId: "shop", caller: "lead", worker: "devbox",
    base: "a".repeat(40), writes: ["auth"], contracts: [], updated: "2026-01-01T12:00:00Z" };
  const owner = { ...common, attempt: "first", version: "cafef00d-2222-4222-8222-111111111111",
    session: "owner", blockedBy: [], state: "active" };
  const waiting = { ...common, attempt: "second", version: "cafef00d-2222-4222-8222-111111111112",
    session: "requester", blockedBy: ["first"], state: "blocked" };
  await ui.send([], [], { coordination: [owner,waiting] });
  const press = label => act(async () => view.root.findAllByType("Pressable").find(n => n.props.accessibilityLabel === label).props.onPress());
  assert.match(text(view), /Review overlap/);
  await press("Review overlap");
  assert.match(text(view), /owner/);
  assert.match(text(view), /auth/);
  await press("Queue");
  assert.ok(!ui.calls.some(([name]) => name === "mesh.coordinate"));
  await press("Confirm proposal");
  assert.deepEqual(ui.calls.at(-1), ["mesh.coordinate", { attempt: "second", version: waiting.version, action: "queue" }]);
  await ui.send([], [], { coordination: [] });
  assert.doesNotMatch(text(view), /requester|devbox|Review overlap/);
});
