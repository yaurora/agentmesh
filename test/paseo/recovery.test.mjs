import assert from "node:assert/strict";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

test("the recovery RPC blocks guessed attempts and confirmation without prior review or resolved effects", async t => {
  const node = await startNode(t, "tcp", "lead");
  const server = await serverHost(t, node.dataDir, { settings: {
    nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["alpha"],
  } });
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
  const { tools } = await server.open();
  const planned = await server.execute(tools.find(tool => tool.name === "mesh_plan_run"), {
    title: "QA", members: [{ id: "agent", role: "QA", peerId: "builder" }],
    tasks: [{ id: "test", memberId: "agent", projectId: "alpha", title: "Validate" }],
  });
  const task = { runId: planned.structuredContent.id, taskId: "test", meshTaskId: "unknown", revision: 1 };
  assert.ok(!tools.some(tool => /recover|checkpoint/.test(tool.name)));
  await assert.rejects(server.rpc("mesh.recovery", { ...task, action: "capture" }), /current outbound/i);
  await assert.rejects(server.rpc("mesh.recovery", { ...task, action: "inspect" }), /current outbound/i);
  const review = { ...task, action: "confirm", planId: "cb219799-2f6a-4a65-be5d-7b7f689df893",
    destination: { peerId: "builder", projectId: "alpha", provider: "codex" } };
  await assert.rejects(server.rpc("mesh.recovery", review), /effectsResolved/);
  await assert.rejects(server.rpc("mesh.recovery", { ...review, effectsResolved: true }), /current outbound/i);
});

import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

test("recovery requires reviewing the destination and reconciling effects again after every edit", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  query.notifyManager.setScheduler(queueMicrotask);
  const run = { id: "3e077298-c063-4281-97ac-53dd6135388c", lead: "agent1", owner: "local", title: "Sign-in",
    revision: 4, workspaceId: "ws", members: [{ id: "dev", role: "Developer", peerId: "builder", provider: "default" }],
    tasks: [{ id: "feature", meshTaskId: "first", memberId: "dev", projectId: "alpha", confirmedProvider: "pi",
      state: "failed", title: "Login", waiting: [], requires: [],
      attempts: [{ meshTaskId: "first", state: "failed", peerId: "builder" }] }],
    completed: 0, total: 1 };
  const calls = [], panels = new Map();
  let push, root;
  const planId = "da1b682c-3787-49de-88ea-5f15b8a834ef";
  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", Pressable: "Pressable", View: "View" },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", SettingsInput: "SettingsInput" },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ id, name: "Workspace" }),
      useSubscription: (_, input, onEvent) => { push = onEvent; return { status: "live" }; },
      useRpc: contract => async input => {
        assert.equal(contract.name, "mesh.recovery");
        calls.push(contract.input.parse(input));
        if (input.action === "confirm") return { status: "started", meshTaskId: "second" };
        const checkpoint = { base: "a".repeat(40), tree: "b".repeat(40), digest: "c".repeat(64), availability: "portable" };
        return contract.output.parse(input.action === "capture"
          ? { status: "saved", ...checkpoint }
          : { status: "prepared", ...checkpoint, destination: input.destination, planId });
      },
    },
  });
  const add = item => { panels.set(item.id, item.Component); return () => {}; };
  const cleanup = contribute({ addScreen: add, addWorkspacePanel: add, addComposerPillItem: add,
    addSettingsScreen: add, addComposerItem: add, addSidebarHeaderItem: add, onNotificationOpen: () => () => {} });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(async () => { await act(async () => root?.unmount()); cleanup(); client.clear(); });
  const colors = { accent: "blue", foreground: "black", foregroundMuted: "gray" };
  for (const compact of [false, true]) {
    const child = h(panels.get("mesh-tasks"), {
      host: { id: "host" }, theme: { colors }, layout: { compact }, workspaceId: "ws",
    });
    await act(async () => { root = create(h(query.QueryClientProvider, { client }, child)); });
    await act(async () => push({ tasks: [], runs: [run] }));
    const button = label => root.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === label);
    const choose = label => act(async () => {
      const action = button(label);
      assert.ok(action && !action.props.disabled, label);
      await action.props.onPress();
    });
    await choose(compact ? "Login" : "Inspect Login · feature");
    await choose("Request checkpoint");
    assert.equal(calls.at(-1).action, "capture");
    await choose("Review recovery");
    assert.deepEqual(calls.at(-1).destination, { peerId: "builder", projectId: "alpha", provider: "pi" });
    assert.ok(button("Confirm recovery").props.disabled);
    await choose("External effects reconciled");
    const provider = root.root.findAllByType("SettingsInput").find(item => item.props.label === "Provider");
    await act(async () => provider.props.onChangeText("codex"));
    assert.ok(!button("Confirm recovery"));
    await choose("Review recovery");
    assert.ok(button("Confirm recovery").props.disabled);
    await choose("External effects reconciled");
    await choose("Confirm recovery");
    assert.deepEqual(calls.at(-1), { runId: run.id, taskId: "feature", meshTaskId: "first", revision: 4,
      action: "confirm", destination: { peerId: "builder", projectId: "alpha", provider: "codex" },
      planId, effectsResolved: true });
    await act(async () => root.unmount());
  }
});

import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

for (const mode of ["local", "portable"]) {
  test(mode === "local" ? "Paseo restores a closed worker's files once and counts the completed recovery"
    : "portable recovery waits for retirement and requires verified Git output on the replacement peer", t => recoverWorker(t, mode));
}

async function recoverWorker(t, mode) {
  const portable = mode === "portable";
  const lead = await startNode(t, "tcp", "lead");
  const worker = await startNode(t, "tcp", "builder");
  const replacement = portable ? await startNode(t, "tcp", "replacement") : worker;
  const repo = join(worker.dataDir, "repo");
  const fresh = join(replacement.dataDir, "fresh");
  const git = (...args) => promisify(execFile)("git", args);
  await git("init", "-q", "--template=", repo);
  await git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "base", "--allow-empty");
  const base = (await git("-C", repo, "rev-parse", "HEAD")).stdout.trim();
  if (portable) await git("clone", "-q", "--no-local", repo, fresh);
  else await git("-C", repo, "worktree", "add", "-q", "--detach", fresh, "HEAD");
  const agents = [];
  async function connect(node, directory, ...peers) {
    const workspaces = [];
    const paseo = {
      agents: { ref: id => agents.find(item => item.id === id) ?? { async send() {} } },
      providers: { async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; } },
      projects: { async list() { return { projects: [{ projectId: "alpha", projectRootPath: directory }] }; } },
      workspaces: {
        async create() {
          const cwd = workspaces.length ? fresh : directory;
          const workspace = { id: "ws-" + workspaces.length, directory: cwd, projectId: "alpha", workspaceDirectory: cwd,
            agents: { async create() {
              const agent = { id: "worker-" + agents.length, cwd, status: "running",
                current: () => ({ provider: "codex" }), async refresh() { return { agent }; } };
              agents.push(agent);
              return agent;
            } } };
          workspaces.push(workspace);
          return workspace;
        },
        ref: id => workspaces.find(item => item.id === id),
        async list() { return { entries: workspaces, pageInfo: { hasMore: false } }; },
      },
    };
    const server = await serverHost(t, node.dataDir, { paseo, async execCommand(command, args, { cwd }) {
      assert.equal(command, "git");
      assert.ok(cwd === directory || workspaces.some(workspace => workspace.directory === cwd));
      return git("-C", cwd, ...args);
    }, settings: {
      nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["alpha"], defaultModel: "test",
      recovery: peers.map(peerId => ({ peerId, projectId: "alpha", repositoryId: "example", mode })),
    } });
    await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
    return { server, target: { port: server.bridgePort, token: await readFile(server.tokenFile, "utf8") } };
  }
  const a = await connect(lead, repo, "builder", "replacement");
  const b = await connect(worker, repo, "lead");
  const c = portable ? await connect(replacement, fresh, "lead") : b;
  if (portable) {
    lead.targets.set("/mesh/replacement/mcp/paseo", c.target);
    replacement.targets.set("/mesh/lead/mcp/paseo", a.target);
  }
  lead.targets.set("/mesh/builder/mcp/paseo", b.target);
  worker.targets.set("/mesh/lead/mcp/paseo", a.target);
  const { tools } = await a.server.open();
  async function execute(name, input) {
    const result = await a.server.execute(tools.find(tool => tool.name === name), input);
    assert.equal(result.isError, false, result.text);
    return result.structuredContent;
  }
  const { id: runId, revision } = await execute("mesh_plan_run", {
    title: "Ship", members: [{ id: "dev", role: "Developer", peerId: "builder" }],
    tasks: [{ id: "fix", title: "Fix", projectId: "alpha", memberId: "dev", baseCommit: base, criteria: ["Work preserved"] }],
  });
  const assignment = { runId, revision, taskId: "fix" };
  const { meshTaskId } = await execute("mesh_spawn_task", { peerId: "builder", projectId: "alpha", assignment,
    createWorktree: { action: "branch-off" }, title: "Fix", prompt: "Make the change" });
  await writeFile(join(repo, "work"), "saved work");
  agents[0].status = "closed";
  await b.server.hook("agent.close.after", { agent: agents[0] });
  await t.waitFor(async () => assert.equal((await execute("mesh_run_status", { runId })).tasks[0].state, "failed"));
  const recover = input => a.server.rpc("mesh.recovery", { ...assignment, meshTaskId, ...input });
  if (portable) {
    for (const status of [401, 403]) {
      lead.faults.set("/mesh/builder/mcp/paseo", { status });
      const denied = await recover({ action: "capture" });
      assert.equal(denied.status, "blocked");
      assert.match(denied.reason, /Check mesh credentials and checkpoint access/);
    }
    lead.faults.clear();
  }
  const saved = await recover({ action: "capture" });
  assert.equal(saved.availability, mode, saved.reason);
  const destination = { peerId: "replacement", projectId: "alpha", provider: "codex" };
  if (portable) {
    const first = await recover({ action: "prepare", destination });
    lead.faults.set("/mesh/builder/mcp/paseo", { status: 503, body: {} });
    const inspection = await recover({ action: "inspect" });
    assert.equal(inspection.status, "inspected");
    assert.ok(inspection.acknowledgedAt);
    assert.equal(inspection.tree, saved.tree);
    assert.equal(inspection.brief.goal, "Ship");
    assert.deepEqual(inspection.brief.criteria, ["Work preserved"]);
    assert.doesNotMatch(JSON.stringify(inspection), /saved work|Make the change/);
    const blocked = await recover({ action: "confirm", destination, planId: first.planId, effectsResolved: true });
    assert.equal(blocked.status, "blocked");
    assert.equal(agents.length, 1);
    assert.ok(!lead.scoped.includes("mesh_restore"));
    lead.faults.clear();
  } else {
    assert.equal((await recover({ action: "inspect" })).status, "blocked");
    assert.equal((await recover({ action: "prepare", destination })).status, "blocked");
    destination.peerId = "builder";
  }
  const review = await recover({ action: "prepare", destination });
  assert.equal(review.status, "prepared", review.reason);
  const confirm = { action: "confirm", destination, planId: review.planId, effectsResolved: true };
  const started = await recover(confirm);
  assert.equal(started.status, "started", started.reason);
  await assert.rejects(recover(confirm));
  assert.equal(agents.length, 2);
  assert.equal(await readFile(join(fresh, "work"), "utf8"), "saved work");
  if (portable) {
    await git("-C", fresh, "add", "work");
    await git("-C", fresh, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "restored");
  }
  await c.server.hook("agent.turn.after", { agent: agents[1], outcome: { kind: "completed" } });
  await t.waitFor(async () => assert.equal((await execute("mesh_run_status", { runId })).completed, 1));
  const result = await a.server.rpc("mesh.knowledge", { action: "inspect", projectId: "alpha", runId });
  assert.equal(result.metrics.find(metric => metric.id === "recovery").value, 1);
  const task = (await execute("mesh_run_status", { runId })).tasks[0];
  assert.equal(task.currentPeer, destination.peerId);
  assert.deepEqual(task.attempts.map(a => a.state), ["failed", "completed"]);
  const inspect = () => a.server.rpc("mesh.quality", { action: "inspect", runId });
  const preview = () => a.server.rpc("mesh.release-preview", { runId, revision });
  assert.equal((await preview()).status, "unverified");
  const missing = await inspect();
  assert.equal(missing.ready, false);
  if (!portable) return assert.match(missing.reason, /clean/);
  assert.match(missing.reason, /ancestry/);
  await git("-C", repo, "fetch", "-q", fresh, "HEAD");
  const evidence = await inspect();
  assert.equal(evidence.ready, false);
  assert.equal((await preview()).status, "blocked");
  const verdict = { action: "passed", runId, candidateDigest: evidence.candidateDigest,
    revision: evidence.revision, criterionId: evidence.criteria[0].id };
  assert.equal((await a.server.rpc("mesh.quality", verdict)).ready, true);
  await assert.rejects(a.server.rpc("mesh.quality", verdict));
  assert.equal((await preview()).status, "verified");
}
