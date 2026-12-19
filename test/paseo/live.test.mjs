import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

const task = {
  meshTaskId: "task1", state: "input_required", projectId: "repo", peerId: "builder", protocol: "mcp",
  direction: "outbound", agentId: "agent1", workspaceId: "workspace1", git: { branch: "topic", dirty: true },
  pendingPermission: { kind: "tool", permissionId: "pending", toolName: "review", title: "Check changes" },
};
const colors = { surface0: "#111", surface1: "#222", surface2: "#333", foreground: "#eee",
  foregroundMuted: "#aaa", accent: "#abc", statusDanger: "#f88", statusWarning: "#fc7", statusSuccess: "#7ec", border: "#444" };

function install(t, authorityStatus, peers = [], items = []) {
  const parts = new Map();
  const calls = [];
  let notify, push, root, status = "live";
  const opened = [];
  const add = item => { parts.set(item.id, item.Component); return () => parts.delete(item.id); };
  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { ComposerPill: "ComposerPill", ScrollView: "ScrollView", SettingsInput: "SettingsInput", useToast: () => ({}) },
    "@getpaseo/plugin/client": {
      useWorkspaceLayout: () => ({ open: target => opened.push(target) }),
      useWorkspace: (id, select) => select({ id, name: "Workspace", projectId: "repo" }),
      useAgent: (id, select) => select({ id, title: "Review", workspaceId: "workspace1", metadata: {} }),
      useSettings: () => ({ status: "ready", values: {} }),
      useSubscription(contract, input, onEvent) {
        if (contract.name === "mesh.anchor.events") return { status };
        assert.equal(contract.name, "mesh.events");
        push = (tasks, runs, version) => onEvent(contract.event.parse({ tasks, runs, ...version }));
        return { status };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.delivery-workspace") return { workspaceId: input.projectId === "mobile" ? "mobile-ws" : "workspace1" };
        if (contract.name === "mesh.delivery") return { project: "Repo", revision: "b".repeat(40), fingerprint: "a".repeat(64),
          scannedAt: Date.now(), items, documents: [], history: [] };
        calls.push([contract.name, input]);
        if (contract.name === "mesh.run-authority") return contract.output.parse(authorityStatus(input));
        if (contract.name === "mesh.run-result") return contract.output.parse({
          runId: input.runId, revision: input.revision, goal: "Protect checkout", lead: "new-lead",
          verified: true, candidateDigest: "c".repeat(64), owner: "lead", next: "Review release separately",
          releaseAuthorized: false, cost: null, risks: [], decisions: ["Lead changed from agent1 to new-lead"],
          criteria: [{ title: "No duplicate charge", verdict: "passed", taskId: "api", attempt: "task1",
            head: "b".repeat(40), projectId: "repo", artifacts: [{ id: "checks", kind: "report", digest: "d".repeat(64) }] }],
          attempts: [{ taskId: "api", id: "earlier", peer: "old", state: "failed" },
            { taskId: "api", id: "task1", peer: "builder", state: "completed" }],
        });
        if (contract.name === "mesh.lead") {
          const { previous, runId, revision, action, next } = contract.input.parse(input);
          return contract.output.parse(action === "candidates"
            ? { status: "candidates", candidates: [{ id: "pi", title: "QA Lead" }] }
            : action === "review" ? { status: "reviewed", confirmation: "9a6f437b-b814-42c1-a403-ce6da6b759ab",
              brief: { previous, runId, revision, next, goal: "Protect checkout", assignments: [{
                id: "api", title: "Guard retries", role: "Developer", peer: "builder", state: "input_required",
                questions: ["Which timeout?"], decision: "Operator input required", nextAction: "Run checks", waiting: [],
              }] } }
            : { status: "changed", lead: "pi", delivered: true });
        }
        if (contract.name === "mesh.replan") return contract.output.parse(input.approve
          ? { reason: "Started on approved worker." }
          : { reason: "Insufficient capacity", alternative: { peerId: "other", provider: "pi", base: "a".repeat(40) } });
        if (items.length && contract.name === "mesh.task-action") return { entries: [], conversation: {
          worker: "current-worker", lead: "lead", peerId: "builder", meshTaskId: "task1", revision: 1, messages: [], serverId: "studio" } };
        if (contract.name === "mesh.task-action") return { entries: ["Review complete"] };
        if (contract.name === "mesh.recovery" && input.action === "inspect") return contract.output.parse({
          status: "inspected", base: "a".repeat(40), tree: "b".repeat(40), digest: "c".repeat(64), availability: "portable",
          brief: { goal: "Protect checkout", task: "Guard retries", decisions: [{ decision: "Unique key", rationale: "Prevent duplicates" }],
            criteria: [], questions: [], checks: [{ input: "checkout", result: "pending" }], inputs: [], milestones: [],
            nextAction: "Prove atomicity", effects: [], omissions: [] },
        });
        if (contract.name === "mesh.peers") return { ready: true, localPeerId: "local", peers: input.type === "mcp"
          ? [{ peerId: "builder", labels: {}, services: [{ type: "mcp", name: "paseo" }] }] : peers };
        if (contract.name === "mesh.worker") return contract.output.parse({ peerId: "builder", runtime: "paseo",
          allowlistedProjects: [{ projectId: "repo", name: "Repo" }], supportsNativePairing: false,
          placement: { bases: { repo: "a".repeat(40) }, providers: [{ id: "codex", freeSlots: 1 }] } });
        if (contract.name === "mesh.propose-run") return contract.output.parse({ runId: input.runId, blockers: [],
          roles: input.roles.map(role => ({ ...role, reason: "Verified project and capacity" })) });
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
    calls, opened, notify, connection(value) { status = value; },
    send: (tasks, runs, version) => act(async () => push(tasks, runs, version)),
    async show(id, compact = false, extra = {}) {
      const Component = typeof id === "string" ? parts.get(id) : id;
      assert.ok(Component, String(id));
      const child = h(Component, { host: { id: "host" }, theme: { colors }, layout: { compact },
        agentId: "agent1", workspaceId: "workspace1", ...extra });
      const element = h(query.QueryClientProvider, { client }, child);
      await act(async () => { if (root) root.update(element); else root = create(element); });
      if (id === "mesh-tasks") {
        const work = root.root.findAllByType("Pressable").find(n => n.props.accessibilityLabel === "Show workspace tasks");
        if (work) await act(async () => work.props.onPress());
      }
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

test("composer pill hides when idle and opens a bounded active task popover", async t => {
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
  await press("Overview");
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

const decisionRun = {
  id: "ce3fdec2-2563-42ba-9411-bea5a78068d3", lead: "agent1", owner: "lead", title: "Protect checkout",
  revision: 1, total: 2, completed: 0, workspaceId: "workspace1",
  members: [{ id: "dev", provider: "codex", role: "Developer", peerId: "old" }, { id: "qa", role: "QA", peerId: "test" }],
  tasks: [
    { id: "check", title: "Test checkout", memberId: "qa", projectId: "repo", waiting: ["api"], requires: ["api"], attempts: [], state: "blocked" },
    { id: "api", title: "Guard retries", memberId: "dev", projectId: "repo", state: "input_required", waiting: [], requires: [],
      currentPeer: "builder", confirmedProvider: "pi", protocol: "mcp", meshTaskId: "task1", updatedAt: "2026-12-16T01:09:00Z",
      attempts: [{ meshTaskId: "earlier", state: "failed", peerId: "old", agentId: "old-worker" },
        { meshTaskId: "task1", state: "input_required", peerId: "builder", agentId: "current-worker" }] },
  ],
};
function button(view, label) {
  return view.root.findAllByType("Pressable").find(p => p.props.accessibilityLabel === label);
}
const press = (view, label) => act(async () => button(view, label).props.onPress());

for (const compact of [false, true]) test("coordinator evidence is scoped to the current run and disappears on revocation · " + compact, async t => {
  const ui = install(t, input => {
    assert.equal(input.runId, decisionRun.id);
    if (input.revision === 3) return { state: "waiting" };
    if (input.revision === 2) return { state: "incomplete", acknowledged: 5 };
    return { state: "verified", owner: "survivor", acknowledged: 5, transfers: [
      { from: "first-owner", to: "survivor", epoch: 2, revision: 4 },
    ] };
  });
  const view = await ui.show("mesh-tasks", compact);
  await ui.send([], [decisionRun]);
  assert.match(text(view), /Single-host coordination/);
  const show = revision => ui.send([], [{ ...decisionRun, authorityManaged: true, revision }]);
  await show(1);
  assert.match(text(view), /Coordinator · survivor/);
  assert.match(text(view), /first-owner → survivor/);
  assert.match(text(view), /Last acknowledged revision · 5/);
  await show(2);
  assert.match(text(view), /Waiting for coordinator/);
  assert.match(text(view), /Last acknowledged revision · 5/);
  assert.doesNotMatch(text(view), /first-owner/);
  await show(3);
  assert.match(text(view), /Waiting for coordinator/);
  assert.doesNotMatch(text(view), /survivor|Last acknowledged revision/);
});

for (const compact of [false, true]) test("run decision reveals the affected branch, owner and last confirmed evidence · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  await ui.send([task], [decisionRun]);
  assert.match(text(view), /Last confirmed update/);
  assert.match(text(view), /Next decision/);
  assert.match(text(view), /Review input · Guard retries/);
  assert.match(text(view), /Affected · Test checkout/);
  assert.match(text(view), /Single-machine dependency · builder/);
  await press(view, "Review input · Guard retries");
  for (const mode of ["Machines", "Dependencies", "Team"]) {
    await press(view, mode);
    assert.match(text(view), /Developer · builder/);
    assert.match(text(view), /Requested · codex/);
    assert.match(text(view), /Confirmed · pi/);
    assert.match(text(view), /Capability · MCP/);
    assert.match(text(view), /Attempt 1 · old · old-worker · failed/);
    assert.ok(button(view, "Allow"));
    assert.equal(view.root.findAllByType("Pressable").filter(p =>
      p.props.accessibilityLabel === (compact ? "Guard retries" : "Inspect Guard retries · api")).length, 1);
  }
});

for (const compact of [true, false]) test("recovery evidence requires an independent acknowledgement and shows age and omissions · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  const checkpoint = { base: "a".repeat(40), tree: "b".repeat(40), digest: "c".repeat(64), availability: "portable",
    capturedAt: new Date(Date.now() - 5 * 60_000).toISOString(), omissions: ["Build output"] };
  const render = patch => ui.send([], [{ ...decisionRun, tasks: [decisionRun.tasks[0], { ...decisionRun.tasks[1], ...patch }] }]);
  await render({ checkpoint });
  await press(view, compact ? "Guard retries" : "Inspect Guard retries · api");
  assert.match(text(view), /No verified checkpoint/);
  assert.doesNotMatch(text(view), /Verified off machine|Verified portable copy/);
  await render({ checkpoint: { ...checkpoint, availability: "local" } });
  assert.match(text(view), /Local only/);
  await render({ checkpoint: { ...checkpoint, acknowledgedAt: new Date().toISOString() }, workAtRisk: true, checkpointIssue: "denied" });
  assert.match(text(view), /Verified off machine/);
  assert.match(text(view), /5 min ago/);
  assert.match(text(view), /Excluded · Build output/);
  assert.match(text(view), /Newer work at risk/);
  assert.match(text(view), /Check mesh credentials and checkpoint access/);
  assert.match(text(view), /Resume requires/);
  assert.doesNotMatch(text(view), /c{64}/);
  await press(view, "Checkpoint details");
  assert.match(text(view), /c{64}/);
  await press(view, "Inspect saved brief");
  assert.match(text(view), /Saved brief · Untrusted notes/);
  assert.match(text(view), /Unique key · Prevent duplicates/);
  assert.match(text(view), /Next action · Prove atomicity/);
  await render({ checkpoint: { ...checkpoint, availability: "local" } });
  assert.doesNotMatch(text(view), /Prove atomicity|Unique key/);
  await render({ checkpoint: undefined, protocol: "a2a" });
  assert.match(text(view), /Status only/);
  assert.ok(!button(view, "Request checkpoint"));
});

test("notification opens the matching task and a historical tap cannot approve the new attempt", async t => {
  const ui = install(t);
  let location;
  const params = { runId: decisionRun.id, taskId: "api", meshTaskId: "task1" };
  ui.notify({ event: { data: params }, openScreen: target => location = target });
  assert.deepEqual(location, { screenId: "mesh", params });
  const view = await ui.show("mesh", true, location);
  await ui.send([task], [decisionRun]);
  assert.match(text(view), /Confirmed · pi/);
  assert.ok(button(view, "Allow"));
  const replacement = { ...decisionRun.tasks[1], meshTaskId: "another" };
  await ui.send([{ ...task, meshTaskId: "another" }], [{ ...decisionRun, tasks: [replacement] }]);
  assert.match(text(view), /attempt is no longer current/i);
  assert.ok(!button(view, "Allow"));
  await ui.send([], []);
  assert.doesNotMatch(text(view), /Guard retries|Check changes|Confirmed · pi/);
});

for (const compact of [false,true]) test("a disconnected graph retains its blocked path and drops sensitive details through revocation · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  const streamId = "cafef00d-2222-4222-8222-111111111111";
  const source = [decisionRun.tasks[0], { ...decisionRun.tasks[1], workReceipts: [streamId], progress: { phase: "Private phase", milestones: [] } }];
  const run = { ...decisionRun, tasks: source };
  await ui.send([task], [run], { streamId, revision: 1 });
  await press(view, compact ? "Guard retries" : "Inspect Guard retries · api");
  assert.match(text(view), /Private phase/);
  assert.ok(button(view, "Allow"));
  ui.connection("error");
  await ui.show("mesh-tasks", compact);
  assert.match(text(view), /Disconnected/);
  assert.match(text(view), /Waiting for Guard retries/);
  assert.doesNotMatch(text(view), /Check changes|Private phase|old-worker|Work receipts/);
  for (const label of ["Allow", "Request checkpoint", "Cancel", "Run tools", "Review recovery"]) assert.ok(!button(view, label));
  ui.connection("live");
  await ui.show("mesh-tasks", compact);
  assert.ok(!button(view, "Allow"));
  const fresh = "cafef00d-2222-4222-8222-111111111112";
  await ui.send([], [], { streamId: fresh, revision: 1 });
  await ui.send([task], [run], { streamId, revision: 2 });
  assert.doesNotMatch(text(view), /Guard retries|Private phase|Check changes|old-worker/);
});

test("a stale worker cannot approve a pending request but an independently saved working task can be reviewed", async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks");
  const copy = { base: "a".repeat(40), tree: "b".repeat(40), digest: "c".repeat(64), capturedAt: "2026-12-15T12:00:00Z",
    acknowledgedAt: "2026-12-15T12:00:00Z", availability: "portable" };
  const render = state => ui.send([task], [{ ...decisionRun, tasks: [{ ...decisionRun.tasks[1], stale: true, checkpoint: copy, state }] }]);
  await render("input_required");
  await press(view, "Inspect Guard retries · api");
  for (const label of ["Allow", "Request checkpoint", "Cancel", "Review recovery"]) assert.ok(!button(view, label), label);
  await render("working");
  assert.match(text(view), /Waiting for stop confirmation/);
  assert.ok(button(view, "Review recovery"));
  assert.ok(!button(view, "Confirm recovery"));
  assert.match(text(view), /Independent isolation required if the worker stays offline/);
  await ui.send([], [{ ...decisionRun, tasks: [{ ...decisionRun.tasks[1], state: "failed", checkpoint: copy,
    pendingEffect: { operationId: "a".repeat(64), kind: "push", owner: "operator", projectId: "repo" } }] }]);
  assert.match(text(view), /Recovery paused/);
  assert.ok(!button(view, "Review recovery"));
  assert.ok(!button(view, "Request checkpoint"));
});

test("Overview shows a single summary per project and opens its own workspace", async t => {
  const ui = install(t);
  const opened = [];
  const view = await ui.show("mesh", false, { navigation: { openWorkspace: ref => opened.push(ref) } });
  const mobile = { ...decisionRun.tasks[0], projectId: "mobile" };
  await ui.send([], [{ ...decisionRun, tasks: [mobile, decisionRun.tasks[1]] }, { ...decisionRun, id: "more" }]);
  const links = view.root.findAllByType("Pressable").filter(b => b.props.accessibilityLabel === "Open Delivery");
  assert.equal(links.length, 2);
  await act(async () => links[0].props.onPress());
  assert.deepEqual(opened, [{ workspaceId: "mobile-ws" }]);
});

test("Overview and workspace panel resolve the same run and decision", async t => {
  const ui = install(t);
  const dashboard = await ui.show("mesh");
  await press(dashboard, "Overview");
  await ui.send([task], [decisionRun]);
  assert.match(text(dashboard), /2 members/);
  assert.match(text(dashboard), /Review request/);
  await press(dashboard, "Open assignment · Guard retries");
  assert.match(text(dashboard), /Confirmed · pi/);
  let route;
  const panel = await ui.show("mesh-tasks", true, { openScreen: location => route = location });
  await ui.send([task], [decisionRun]);
  await press(panel, "Review input · Guard retries");
  await press(panel, "Open in Teams");
  assert.deepEqual(route, { screenId: "mesh", params: { runId: decisionRun.id, taskId: "api", meshTaskId: "task1" } });
});

for (const compact of [true, false]) test("the inspector blocks an uncertain operation until the original receipt is reconciled · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  const render = pendingEffect => ui.send([], [{ ...decisionRun, tasks: [decisionRun.tasks[0], {
    ...decisionRun.tasks[1], state: "completed", pendingEffect, criteria: ["No duplicate"],
    outputHead: "a".repeat(40), reviewDigest: "c".repeat(64),
  }] }]);
  await render({ kind: "push", owner: "operator", operationId: "b".repeat(64), projectId: "repo" });
  await press(view, "Reconcile operation · Guard retries");
  assert.match(text(view), /Unknown push outcome · operator/);
  assert.ok(!button(view, "Accept reviewed output"));
  await render(undefined);
  assert.doesNotMatch(text(view), /Unknown push outcome/);
  await press(view, "Accept reviewed output");
  assert.equal(ui.calls.at(-1)[0], "mesh.accept-output");
  assert.equal(ui.calls.at(-1)[1].reviewDigest, "c".repeat(64));
});

for (const compact of [true, false]) test("one result follows a changed lead and worker and disappears on revocation · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  const run = { ...decisionRun, lead: "new-lead", completed: 1, total: 1, tasks: [{ ...decisionRun.tasks[1], state: "completed" }] };
  await ui.send([], [run]);
  assert.match(text(view), /Verified deliverables · 1 of 1/);
  await ui.send([], [{ ...run, tasks: [{ ...run.tasks[0], meshTaskId: "replacement" }] }]);
  assert.match(text(view), /Verified deliverables · 0 of 1/);
  await ui.send([], [run]);
  await press(view, "Result · Protect checkout");
  assert.match(text(view), /Verified result/);
  assert.match(text(view), /No duplicate charge · passed/);
  assert.match(text(view), /Lead changed from agent1 to new-lead/);
  assert.match(text(view), /earlier · old · failed/);
  assert.match(text(view), /task1 · builder · completed/);
  assert.match(text(view), /report · checks/);
  assert.match(text(view), /Release requires separate approval/);
  assert.ok(!ui.calls.some(([name]) => name.includes("release")));
  await ui.send([], []);
  assert.doesNotMatch(text(view), /No duplicate charge|new-lead|earlier/);
});

for (const compact of [true, false]) test("Teams reviews the successor's brief and keeps one run after the lead changes · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  await ui.send([task], [decisionRun]);
  await press(view, "Replace failed lead");
  await press(view, "Review QA Lead · pi");
  assert.match(text(view), /Which timeout/);
  assert.match(text(view), /Operator input required/);
  assert.match(text(view), /Run checks/);
  assert.match(text(view), /No approvals/);
  await press(view, "Confirm lead change");
  assert.equal(ui.calls.at(-1)[1].action, "confirm");
  await ui.send([task], [{ ...decisionRun, lead: "pi", leadHistory: [{
    previous: "agent1", next: "pi", changedAt: "2026-12-16T03:05:00Z",
  }] }]);
  assert.match(text(view), /Lead changed · agent1 → pi/);
  assert.match(text(view), /Guard retries/);
  assert.doesNotMatch(text(view), /Which timeout/);
  assert.ok(!button(view, "Confirm lead change"));
});

for (const compact of [false,true]) test("review a changed placement and preserve uncertain claims · " + compact, async t => {
  const ui = install(t, () => ({ state: "waiting" }));
  const view = await ui.show("mesh-tasks", compact);
  const show = job => ui.send([], [{ ...decisionRun, approval: "approved", expiresAt: Date.now() + 600_000,
    schedule: { proposal: true, maxParallel: 2, requirements: [], source: "Goal", digest: "c".repeat(64) },
    tasks: [decisionRun.tasks[0], { ...decisionRun.tasks[1], ...job }] }]);
  await show({ state: "ready", attempts: [], meshTaskId: undefined });
  await press(view, "Plan · Approved");
  await press(view, "Check placement · Guard retries");
  assert.match(text(view), /Insufficient capacity/);
  assert.match(text(view), /other · pi/);
  await press(view, "Approve move and start · Guard retries");
  assert.equal(ui.calls.filter(([name, input]) => name === "mesh.replan" && input.approve).length, 1);
  await show({ state: "submitted" });
  assert.match(text(view), /Reconciling existing claim/);
  assert.ok(!button(view, "Check placement · Guard retries"));
});

for (const compact of [false, true]) test("Teams edits a conversation proposal before approval · " + compact, async t => {
  const ui = install(t, () => ({ state: "waiting" }));
  const view = await ui.show("mesh-tasks", compact);
  await ui.send([], [{ ...decisionRun, approval: "pending",
    schedule: { proposal: true, maxParallel: 1, requirements: [], source: "Goal", digest: "c".repeat(64) },
    members: [{ id: "dev", provider: "codex", role: "Developer", peerId: "builder" }],
    tasks: [{ id: "task-0", title: "Protect checkout", memberId: "dev", projectId: "repo", state: "ready",
      requires: [], waiting: [], attempts: [], writes: ["server"], baseCommit: "a".repeat(40), criteria: ["Unit tests"] }] }]);
  await press(view, "Plan · Review assignments");
  await press(view, "Edit proposal");
  assert.ok(!button(view, "Approve this plan for one hour"));
  const role = view.root.findAllByType("TextInput").find(item => item.props.accessibilityLabel === "Role");
  assert.equal(role.props.value, "Developer");
  await act(async () => role.props.onChangeText("Backend"));
  await press(view, "Review changes");
  assert.match(text(view), /Developer → Backend/);
  await press(view, "Save for approval");
  const saves = ui.calls.filter(([name, input]) => name === "mesh.propose-run" && input.save);
  assert.equal(saves.length, 1);
  assert.equal(saves[0][1].revision, 1);
  assert.equal(saves[0][1].runId, decisionRun.id);
  assert.equal(saves[0][1].roles[0].role, "Backend");
  assert.ok(!ui.calls.some(([name]) => name === "mesh.plan-action"));
});

test("the plan shows the exact integration inputs and binds approval to their digest", async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", true);
  const digest = "c".repeat(64);
  const inputs = ["api", "client"].map((taskId, i) => ({ taskId, head: String(i).repeat(40) }));
  await ui.send([], [{ ...decisionRun, approval: "approved", expiresAt: Date.now() + 60_000,
    schedule: { source: "Issue", digest: "e".repeat(64), maxParallel: 2, requirements: [] },
    combinations: [{ projectId: "repo", digest, inputs, consumers: ["check"] }] }]);
  await press(view, "Plan · Approved");
  for (const input of inputs) assert.ok(text(view).includes(input.head));
  await press(view, "Combine reviewed outputs");
  assert.deepEqual(ui.calls.at(-1), ["mesh.combine", { runId: decisionRun.id, revision: 1, digest }]);
});

for (const compact of [true, false]) test("Plan, Live and Result retain the selected worker without exposing inactive controls · " + compact, async t => {
  const ui = install(t);
  const view = await ui.show("mesh-tasks", compact);
  await ui.send([task], [decisionRun]);
  await press(view, "Review input · Guard retries");
  assert.ok(button(view, "Allow"));
  assert.equal(button(view, "Live").props.accessibilityState.selected, true);
  await press(view, "Plan · Review assignments");
  assert.match(text(view), /Manual assignments/);
  assert.match(text(view), /Requires · Guard retries/);
  assert.ok(!button(view, "Allow"));
  await press(view, "Result · Protect checkout");
  assert.ok(!button(view, "Allow"));
  await press(view, "Live");
  assert.match(text(view), /Confirmed · pi/);
  assert.ok(button(view, "Allow"));
});

for (const compact of [true, false]) test("named machines and the selected attempt survive returning to Teams · " + compact, async t => {
  const ui = install(t, undefined, [{ peerId: "builder", labels: { host: "Studio" }, services: [{ type: "mcp", name: "paseo" }] }]);
  const view = await ui.show("mesh", compact);
  await ui.send([task], [decisionRun]);
  await press(view, "Teams");
  await press(view, "Live");
  await press(view, "Inspect session · Guard retries");
  await press(view, "Inspect assignment");
  assert.match(text(view), /Single-machine dependency · Studio/);
  await press(view, "Review input · Guard retries");
  assert.match(text(view), /Developer · Studio/);
  assert.match(text(view), /Attempt 2 · Studio/);
  await press(view, "Overview");
  await press(view, "Teams");
  assert.match(text(view), /Confirmed · pi/);
  await press(view, "Machine identity");
  assert.match(text(view), /Peer ID · builder/);
});

test("Delivery traces only this workspace's draft to native diff, chat and exact task", async t => {
  const ui = install(t, undefined, [], [{ id: "api", name: "Business requirements", state: "missing",
    reviewTask: { id: "review.api" }, issues: [], criteria: [], dependsOn: [], traces: [], implementation: [], sources: [] }]);
  const routed = [];
  const view = await ui.show("mesh-tasks", true, {
    navigation: { openAgent: target => routed.push(target) }, openScreen: target => routed.push(target),
  });
  await act(async () => view.root.findByProps({ accessibilityLabel: "Hide workspace tasks" }).props.onPress());
  const sha = "b".repeat(40);
  const draft = { ...decisionRun, id: crypto.randomUUID(), lead: "lead", title: "Draft",
    schedule: { delivery: { teamId: "eng", revision: "r1", fingerprint: "a".repeat(64) },
      source: "Delivery", digest: "c".repeat(64), maxParallel: 1, requirements: [] },
    tasks: [{ ...decisionRun.tasks[1], title: "Draft docs/brd.md", agentId: "current-worker", assignmentRevision: 1, state: "completed", outputHead: sha }] };
  await ui.send([], [{ ...draft, tasks: [{ ...draft.tasks[0], state: "working" }] }]);
  assert.match(text(view), /Drafting/);
  assert.doesNotMatch(text(view), /Draft docs/);
  await ui.send([], [draft, { ...draft, id: "other", workspaceId: "elsewhere" }]);
  assert.doesNotMatch(text(view), /Drafting/);
  assert.doesNotMatch(text(view), /Draft docs/);
  await press(view, "Business requirements");
  assert.equal((text(view).match(/Draft docs\/brd.md/g) ?? []).length, 1);
  for (const label of ["Open diff", "Open agent chat", "Inspect draft"]) {
    await act(async () => view.root.findByProps({ accessibilityLabel: label }).props.onPress());
  }
  assert.deepEqual(ui.opened, [{ panelId: "paseo/commit-diff", params: { sha } }]);
  assert.deepEqual(routed, [{ agentId: "current-worker", serverId: "studio" }, { screenId: "mesh", params: {
    view: "teams", runId: draft.id, taskId: "api", meshTaskId: draft.tasks[0].meshTaskId,
  } }]);
  await ui.send([], [{ ...draft, tasks: [{ ...draft.tasks[0], stale: true }] }]);
  assert.doesNotMatch(text(view), /Open diff|Open agent chat/);
});
