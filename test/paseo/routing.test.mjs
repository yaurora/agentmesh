import { openWorkspaceTasks, workspaceScan } from "./client-host.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { entry, serverHost, share } from "./host.mjs";

test("routing checks the current worker and shows only its launch request and latest usage report", async t => {
  const snapshot = { id: "worker", workspaceId: "ws", provider: "pi", model: "served",
    lastUsage: { inputTokens: 14, cachedInputTokens: 2, outputTokens: 0, totalCostUsd: 0.015, private: "hidden" },
    usageScopeKey: "private-account", env: { API_KEY: "hidden" } };
  const agent = { id: snapshot.id, current: () => snapshot, async refresh() { return { agent: snapshot }; }, async send() {} };
  const workspace = { id: "ws", projectId: "repo", directory: "/tmp", agents: {
    async create({ config }) { assert.equal(config.provider, "pi/requested"); return agent; },
  } };
  const paseo = { agents: { ref: id => { assert.equal(id, "worker"); return agent; } },
    projects: { async list() { return { projects: [{ projectId: "repo", projectRootPath: "/tmp" }] }; } },
    workspaces: { async create() { return workspace; }, ref: () => workspace } };
  async function peer(id) {
    const node = await startNode(t, "tcp", id);
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port,
      allowedProjectIds: ["repo"], defaultProvider: "pi", defaultModel: "requested" };
    const lead = id === "lead";
    const server = await serverHost(t, node.dataDir, { settings, ...(!lead && { paseo }),
      connections: [{ local: id, peerId: lead ? "builder" : "lead", projects: lead ? [] : ["repo"], phase: lead ? "mutual" : "accepted" }] });
    await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
    return { node, server, settings };
  }
  const a = await peer("lead"), b = await peer("builder");
  a.node.targets.set("/mesh/builder/mcp/paseo", { port: b.server.bridgePort, token: await readFile(b.server.tokenFile, "utf8") });
  const { tools } = await a.server.open();
  async function execute(name, args) {
    const result = await a.server.execute(tools.find(tool => tool.name === name), args);
    assert.equal(result.isError, false, result.text);
    return result.structuredContent;
  }
  const plan = await execute("mesh_plan_run", {
    title: "Check", members: [{ id: "member", role: "Developer", peerId: "builder" }],
    tasks: [{ id: "feature", title: "Login", projectId: "repo", memberId: "member" }],
  });
  const assignment = { runId: plan.id, revision: plan.revision, taskId: "feature" };
  const { meshTaskId } = await execute("mesh_spawn_task", {
    peerId: "builder", projectId: "repo", createWorktree: { action: "branch-off" }, title: "Login", prompt: "Test", assignment,
  });
  const read = patch => a.server.rpc("mesh.attempt-routing", { ...assignment, meshTaskId, ...patch });
  const expected = { meshTaskId, requested: { provider: "pi", model: "requested" },
    observed: { provider: "pi", model: "served", usage: { inputTokens: 14, cachedInputTokens: 2, outputTokens: 0, totalCostUsd: 0.015 } } };
  assert.deepEqual(await read(), expected);
  await assert.rejects(read({ revision: 2 }));
  await assert.rejects(read({ meshTaskId: "another" }));
  snapshot.workspaceId = "elsewhere";
  await assert.rejects(read());
  snapshot.workspaceId = "ws";
  snapshot.lastUsage.totalCostUsd = -1;
  await assert.rejects(read());
  snapshot.lastUsage = undefined;
  assert.equal((await read()).observed.usage, undefined);
  b.node.targets.set("/mesh/lead/mcp/paseo", { port: a.server.bridgePort, token: await readFile(a.server.tokenFile, "utf8") });
  await share(b.server, "builder", "lead", []);
  await assert.rejects(read());
});

import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";

for (const compact of [true, false]) test("attempt routing separates worker usage from run cost · " + compact, async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  query.notifyManager.setScheduler(queueMicrotask);
  const run = { id: "a7840e95-f14c-447f-8aa8-72f4e4a55490", owner: "lead", lead: "leader",
    title: "Check", revision: 1, total: 1, completed: 0, workspaceId: "ws",
    members: [{ id: "dev", role: "Developer", peerId: "builder", provider: "pi" }] };
  const task = { id: "api", title: "Login", memberId: "dev", state: "working", projectId: "repo",
    meshTaskId: "attempt", currentPeer: "builder", agentId: "worker", protocol: "mcp", confirmedProvider: "pi",
    waiting: [], requires: [], attempts: [{ meshTaskId: "attempt", state: "working", peerId: "builder" }] };
  const calls = [];
  let send, root, Panel, denied = false;
  const register = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", Pressable: "Pressable", View: "View" },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView" },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ projectId: "repo", id, name: "Workspace" }),
      useSubscription: (contract, _, onEvent) => {
        send = patch => act(async () => onEvent(contract.event.parse({ tasks: [], runs: [{ ...run, tasks: [{ ...task, ...patch }] }] })));
        return { status: "live" };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.delivery") return workspaceScan();
        assert.equal(contract.name, "mesh.attempt-routing");
        calls.push(contract.input.parse(input));
        if (denied) throw new Error("hidden");
        // A worker on an earlier build still reports the retired gateway flag.
        return contract.output.parse({ meshTaskId: "attempt", requested: { provider: "pi", model: "plan-model", gateway: true },
          observed: { provider: "pi", model: "worker-model", usage: { inputTokens: 0, outputTokens: 31, totalCostUsd: 0 } } });
      },
    },
  });
  const add = item => { if (item.id === "mesh-tasks") Panel = item.Component; return () => {}; };
  const cleanup = register({ addScreen: add, addWorkspacePanel: add, addComposerPillItem: add, addSettingsScreen: add,
    addComposerItem: add, addSidebarHeaderItem: add, onNotificationOpen: () => () => {} });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(async () => { await act(async () => root?.unmount()); cleanup(); client.clear(); });
  await act(async () => { root = create(h(query.QueryClientProvider, { client }, h(Panel, {
    host: { id: "host" }, theme: { colors: {} }, layout: { compact }, workspaceId: "ws",
  }))); });
  const button = label => root.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === label);
  const press = label => act(async () => { assert.ok(button(label), label); await button(label).props.onPress(); });
  const text = () => root.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
  await openWorkspaceTasks(root);
  await send({});
  await press(compact ? "Login" : "Inspect Login · api");
  assert.deepEqual(calls, []);
  await press("Model and usage");
  assert.deepEqual(calls, [{ runId: run.id, revision: 1, taskId: "api", meshTaskId: "attempt" }]);
  assert.match(text(), /Requested model · plan-model/);
  assert.match(text(), /Observed model · worker-model/);
  assert.doesNotMatch(text(), /route|gateway/i);
  assert.match(text(), /Input · 0/);
  assert.match(text(), /Output · 31/);
  assert.match(text(), /Cached input · Unknown/);
  assert.match(text(), /Reported cost · 0 USD/);
  assert.match(text(), /worker session/);
  denied = true;
  await send({ updatedAt: "2026-12-16T05:30:00Z" });
  assert.doesNotMatch(text(), /worker-model|plan-model|hidden/);
  assert.match(text(), /Usage unavailable/);
  await send({ stale: true });
  assert.ok(!button("Model and usage"));
});
