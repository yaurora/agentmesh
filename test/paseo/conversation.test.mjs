import { openWorkspaceTasks, workspaceScan } from "./client-host.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { entry, serverHost, share } from "./host.mjs";

const at = "2026-12-16T01:01:01.000Z";
test("only the assigned caller receives a bounded worker conversation and access is checked on reopen", async t => {
  const agent = {
    id: "qa", async send() {}, async refresh() { return { agent: { status: "running", pendingPermissions: [] } }; },
    timeline: { async refetch() { return { entries: [
      { timestamp: at, item: { type: "user_message", text: "private input" } },
      { timestamp: at, item: { type: "reasoning", text: "private thoughts" } },
      { timestamp: "invalid", item: { type: "assistant_message", text: "Running tests" } },
      { timestamp: at, item: { type: "assistant_message", text: "Tests green" } },
    ] }; } },
  };
  const workspace = { id: "ws", projectId: "repo", directory: "/tmp", agents: { async create() { return agent; } } };
  const paseo = {
    agents: { ref: () => agent },
    providers: { async listModels() { return { models: [] }; } },
    projects: { async list() { return { projects: [{ projectId: "repo", projectRootPath: "/tmp" }] }; } },
    workspaces: { async create() { return workspace; }, ref: () => workspace },
  };
  async function host(id) {
    const node = await startNode(t, "tcp", id);
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["repo"],
      defaultProvider: "codex", defaultModel: "test" };
    const lead = id === "lead";
    const server = await serverHost(t, node.dataDir, { settings, paseo,
      connections: [{ local: id, peerId: lead ? "builder" : "lead", projects: lead ? [] : ["repo"], phase: lead ? "mutual" : "accepted" }] });
    await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
    return { server, settings, node, target: { token: await readFile(server.tokenFile, "utf8"), port: server.bridgePort } };
  }
  const a = await host("lead"), b = await host("builder");
  a.node.targets.set("/mesh/builder/mcp/paseo", b.target);
  b.node.targets.set("/mesh/lead/mcp/paseo", a.target);
  const { tools } = await a.server.open();
  async function run(name, input) {
    const result = await a.server.execute(tools.find(tool => tool.name === name), input);
    assert.equal(result.isError, false, result.text);
    return result.structuredContent;
  }
  const plan = await run("mesh_plan_run", { title: "Test", members: [{ id: "qa", role: "QA", peerId: "builder" }],
    tasks: [{ id: "check", memberId: "qa", title: "Check tests", projectId: "repo" }] });
  const { meshTaskId } = await run("mesh_spawn_task", {
    peerId: "builder", projectId: "repo", title: "Check tests", prompt: "private input",
    createWorktree: { action: "branch-off" }, assignment: { runId: plan.id, revision: plan.revision, taskId: "check" },
  });
  const inspect = server => server.rpc("mesh.task-action", { meshTaskId, action: "activity" });
  const result = await inspect(a.server);
  assert.deepEqual(result.conversation, {
    meshTaskId, worker: "qa", peerId: "builder", lead: "local-agent", revision: 1,
    messages: [{ text: "Running tests" }, { at, text: "Tests green" }],
  });
  assert.doesNotMatch(JSON.stringify(result), /private|reasoning|user_message/);
  const graph = () => a.server.rpc("mesh.task-action", { meshTaskId, action: "exchanges" });
  assert.deepEqual(await graph(), { entries: [] });
  await run("mesh_send_task", { meshTaskId, prompt: "private follow-up", behavior: "queue" });
  const exchange = await graph();
  assert.equal(exchange.conversation.exchanges[0].direction, "to-worker");
  assert.ok(Number.isFinite(Date.parse(exchange.conversation.exchanges[0].at)));
  assert.deepEqual(exchange.conversation.messages, []);
  assert.doesNotMatch(JSON.stringify(exchange), /private|Tests green/);
  await assert.rejects(inspect(b.server));
  await share(b.server, "builder", "lead", []);
  await assert.rejects(inspect(a.server));
  await assert.rejects(graph());
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);
for (const compact of [true, false]) test("worker conversation stays scoped to the current attempt and loses private messages on denial · " + compact, async t => {
  let push, panel, root, denied = false, sequence = 0;
  const calls = [];
  const register = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { AgentChat: () => assert.fail("Must not open unrelated local chat"), ScrollView: "ScrollView" },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ projectId: "repo", id, name: "Project" }),
      useSubscription(contract, input, send) {
        push = (tasks, streamId) => send(contract.event.parse({ tasks, streamId, revision: ++sequence }));
        return { status: "live" };
      },
      useRpc: contract => async input => {
        if (contract.name === "mesh.delivery") return workspaceScan();
        calls.push([contract.name, contract.input.parse(input)]);
        if (contract.name === "mesh.respond-permission") return { ok: true };
        if (denied) throw new Error("private denial");
        return contract.output.parse({ entries: ["private unrelated transcript"], conversation: {
          worker: "qa", peerId: "builder", lead: "planner", revision: 2, meshTaskId: input.meshTaskId,
          messages: [{ text: "Verified the checkout", at }],
        } });
      },
    },
  });
  const add = item => { if (item.id === "mesh-tasks") panel = item.Component; return () => {}; };
  const cleanup = register({ addWorkspacePanel: add, addScreen: add, addSettingsScreen: add,
    addSidebarHeaderItem: add, addComposerItem: add, addComposerPillItem: add, onNotificationOpen: () => () => {} });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(async () => { await act(async () => root.unmount()); client.clear(); cleanup(); });
  await act(async () => { root = create(h(query.QueryClientProvider, { client },
    h(panel, { host: { id: "a" }, theme: { colors: {} }, workspaceId: "ws", layout: { compact } }))); });
  await openWorkspaceTasks(root);
  const task = { meshTaskId: "first", agentId: "planner", peerId: "builder", projectId: "repo", workspaceId: "ws",
    assignmentRevision: 2, protocol: "mcp", direction: "outbound", state: "input_required",
    pendingPermission: { kind: "question", toolName: "ask", title: "Continue checkout?", permissionId: "confirm" } };
  const text = () => root.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
  const button = name => root.root.findAllByType("Pressable").find(n => n.props.accessibilityLabel === name);
  const press = label => act(async () => { assert.ok(button(label), label); button(label).props.onPress(); });
  await act(async () => push([task]));
  assert.equal(calls.length, 0);
  assert.ok(!button("Show chat"));
  await press("Conversation");
  assert.deepEqual(calls.at(-1), ["mesh.task-action", { action: "activity", meshTaskId: "first" }]);
  assert.match(text(), /qa · builder/);
  assert.match(text(), /planner/);
  assert.match(text(), /Revision 2/);
  assert.match(text(), /Verified the checkout/);
  assert.doesNotMatch(text(), /private/);
  assert.match(text(), /Continue checkout/);
  await press("Deny");
  assert.deepEqual(calls.at(-1), ["mesh.respond-permission", { meshTaskId: "first", permissionId: "confirm", decision: "deny" }]);
  await act(async () => push([{ ...task, pendingPermission: undefined, state: "working" }]));
  assert.match(text(), /You denied/);
  await press("Close conversation");
  assert.doesNotMatch(text(), /Verified the checkout|You denied/);
  await press("Conversation");
  assert.match(text(), /Verified the checkout/);
  denied = true;
  await press("Refresh conversation");
  assert.match(text(), /Conversation unavailable/);
  assert.doesNotMatch(text(), /Verified the checkout|private|You denied/);
  denied = false;
  await press("Refresh conversation");
  assert.match(text(), /Verified the checkout/);
  await act(async () => push([task], "fb15a83a-5555-4111-8111-333333333333"));
  assert.ok(button("Conversation"));
  assert.doesNotMatch(text(), /Verified the checkout|You denied/);
  await press("Conversation");
  assert.match(text(), /Verified the checkout/);
  await act(async () => push([{ ...task, meshTaskId: "next" }], "fb15a83a-5555-4111-8111-333333333333"));
  assert.doesNotMatch(text(), /Verified the checkout|Conversation unavailable|You denied/);
});
