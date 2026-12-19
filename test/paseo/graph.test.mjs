import { openWorkspaceTasks, workspaceScan } from "./client-host.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const colors = { foreground: "#111", foregroundMuted: "#444", surface0: "#fff", surface1: "#eee",
  surface2: "#ddd", accent: "#04a", border: "#777", statusDanger: "#a34", statusSuccess: "#073", statusWarning: "#852" };

async function panel(t) {
  let receive, Component, root;
  const setup = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", SettingsCard: "SettingsCard", SettingsInput: "SettingsInput", SettingsAction: "SettingsAction" },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ projectId: "repo", id }),
      useSubscription(contract, _, push) {
        receive = runs => push(contract.event.parse({ tasks: [], runs }));
        return { status: "live" };
      },
      useRpc: contract => contract.name === "mesh.delivery" ? workspaceScan : assert.fail,
    },
  });
  const noop = () => () => {};
  const dispose = setup({ addScreen: noop, addWorkspacePanel(item) { Component = item.Component; return noop(); },
    addSidebarHeaderItem: noop, addSettingsScreen: noop, addComposerItem: noop, onNotificationOpen: noop, addComposerPillItem: noop });
  const client = new query.QueryClient();
  t.after(async () => { await act(async () => root?.unmount()); client.clear(); dispose(); });
  function render(compact) {
    const props = { host: { id: "desktop" }, workspaceId: "ws", layout: { compact }, theme: { colors } };
    const element = h(query.QueryClientProvider, { client }, h(Component, props));
    return act(async () => { if (root) root.update(element); else root = create(element); });
  }
  await render(false);
  await openWorkspaceTasks(root);
  const buttons = () => root.root.findAllByType("Pressable");
  const button = label => buttons().find(item => item.props.accessibilityLabel === label);
  return {
    render, button, push: runs => act(async () => receive(runs)),
    select: label => act(async () => button(label).props.onPress()),
    text: () => root.root.findAllByType("Text").map(text => text.children.join("")).join(" "),
  };
}

const api = { id: "api", title: "Define API", projectId: "repo", state: "working", memberId: "dev",
  attempts: [], requires: [], waiting: [], confirmedProvider: "antigravity", agentId: "agent6",
  progress: { phase: "Compiling", milestones: [{ id: "code", done: true }, { id: "build", done: false }] } };
const qa = { id: "qa", memberId: "tester", projectId: "repo", state: "blocked", parentId: "api",
  attempts: [], title: "Verify", requires: ["api"], waiting: ["api"] };
const run = {
  id: "r", owner: "mac", lead: "codex", title: "Sign-in", revision: 1, total: 1, completed: 0, workspaceId: "ws",
  members: [{ id: "dev", role: "Developer", peerId: "build" }, { id: "tester", role: "QA", peerId: "linux", provider: "pi" },
    { id: "idle", role: "Review", peerId: "linux" }], tasks: [qa, api],
};

test("the wide team graph traces nested delegation, selects a worker and reflects reported progress", async t => {
  const graph = await panel(t);
  await graph.push([run]);
  assert.match(graph.text(), /Team lead · codex/);
  assert.match(graph.text(), /Delegated by Define API/);
  assert.match(graph.text(), /1 of 2 milestones/);
  assert.match(graph.text(), /Requested · pi/);
  await graph.select("Inspect Define API · api");
  assert.match(graph.text(), /Confirmed · antigravity/);
  await graph.render(true);
  assert.ok(!graph.button("Inspect Define API · api"));
  assert.ok(graph.button("Define API"));
  assert.match(graph.text(), /Confirmed · antigravity/);
});

test("machine and prerequisite links preserve selected node and update after the dependency completes", async t => {
  const graph = await panel(t);
  await graph.push([run]);
  await graph.select("Inspect Verify · qa");
  await graph.select("Machines");
  assert.match(graph.text(), /Machine · linux/);
  assert.match(graph.text(), /Review · Idle/);
  await graph.select("Dependencies");
  assert.equal(graph.button("Inspect Verify · qa").props.accessibilityState.selected, true);
  assert.match(graph.text(), /Waiting for Define API/);
  assert.doesNotMatch(graph.text(), /Delegated by Define API/);
  await graph.push([{ ...run, revision: 2, tasks: [{ ...api, state: "completed" }, { ...qa, state: "ready", waiting: [] }] }]);
  assert.match(graph.text(), /Satisfied prerequisite · Define API/);
  assert.equal(graph.button("Inspect Verify · qa").props.accessibilityState.selected, true);
  await graph.push([]);
  assert.doesNotMatch(graph.text(), /Team lead/);
});

test("a recovered task follows the replacement in Team while its history retains both machines", async t => {
  const graph = await panel(t);
  await graph.render(true);
  await graph.push([run]);
  await graph.select("Define API");
  const moved = { ...api, currentPeer: "backup", agentId: "agent7", state: "completed", attempts: [
    { meshTaskId: "first", state: "failed", peerId: "build", agentId: "agent6" },
    { meshTaskId: "next", state: "completed", peerId: "backup", agentId: "agent7" },
  ] };
  await graph.push([{ ...run, revision: 2, tasks: [moved, qa] }]);
  assert.doesNotMatch(graph.text(), /Developer · build/);
  assert.match(graph.text(), /Developer · backup/);
  assert.match(graph.text(), /Done/);
  assert.match(graph.text(), /Attempt 1 · build · agent6 · failed/);
  assert.match(graph.text(), /Attempt 2 · backup · agent7 · completed/);
  await graph.render(false);
  assert.match(graph.text(), /Developer · backup/);
  await graph.select("Machines");
  assert.match(graph.text(), /Hosted on backup/);
});

test("Attention preserves the delegation path and excludes unrelated ready work", async t => {
  const graph = await panel(t);
  await graph.push([{ ...run, tasks: [...run.tasks, { ...api, id: "standalone", title: "Ready job", state: "ready" }] }]);
  await graph.select("Show attention");
  assert.ok(graph.button("Inspect Define API · api"));
  assert.ok(graph.button("Inspect Verify · qa"));
  assert.ok(!graph.button("Inspect Ready job · standalone"));
  await graph.select("Show all");
  assert.ok(graph.button("Inspect Ready job · standalone"));
});
