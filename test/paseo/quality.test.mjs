import { openWorkspaceTasks, workspaceScan } from "./client-host.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

test("operator evidence is blocked without verified outputs, and agents cannot attest via a tool", async t => {
  const node = await startNode(t, "tcp", "lead");
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["alpha"] };
  const server = await serverHost(t, node.dataDir, { settings });
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
  const { tools } = await server.open();
  assert.ok(!tools.some(tool => tool.name.includes("quality")));
  const result = await server.execute(tools.find(tool => tool.name === "mesh_plan_run"), {
    title: "Sign in", members: [{ id: "member", role: "Developer", peerId: "builder" }],
    tasks: [{ id: "feature", title: "Login", projectId: "alpha", memberId: "member" }],
  });
  const runId = result.structuredContent.id;
  const evidence = await server.rpc("mesh.quality", { action: "inspect", runId });
  assert.equal(evidence.ready, false);
  assert.match(evidence.reason, /completed/i);
  await server.update({ ...settings, allowedProjectIds: [] });
  await assert.rejects(server.rpc("mesh.quality", { action: "inspect", runId }));
});

import { readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

test("a local operator inspects the verified team revision before a manual verdict and stale approval cannot repeat", async t => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const agent = { id: "worker", cwd: "/tmp", current: () => ({ provider: "codex" }), async send() {} };
  const workspace = { id: "ws", projectId: "alpha", directory: "/tmp", agents: { async create() { return agent; } } };
  const paseo = {
    agents: { ref: () => agent },
    providers: { async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; } },
    projects: { async list() { return { projects: [{ projectId: "alpha", projectRootPath: "/tmp" }] }; } },
    workspaces: { async create() { return workspace; }, ref: () => workspace },
  };
  let verified = false;
  async function peer(id) {
    const node = await startNode(t, "tcp", id);
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["alpha"],
      defaultProvider: "codex", defaultModel: "model" };
    const lead = id === "local";
    const server = await serverHost(t, node.dataDir, { settings, paseo,
      connections: [{ local: id, peerId: lead ? "builder" : "local", projects: lead ? [] : ["alpha"], phase: lead ? "mutual" : "accepted" }],
      async execCommand(command, args) {
        assert.equal(command, "git");
        if (args[0] === "status") return { stdout: "# branch.oid " + head + "\n# branch.head main\n" };
        assert.deepEqual(args, ["merge-base", "--is-ancestor", base, head]);
        verified = true;
        return { stdout: "" };
      },
    });
    await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
    return { node, server, settings, target: { port: server.bridgePort, token: await readFile(server.tokenFile, "utf8") } };
  }
  const a = await peer("local"), b = await peer("builder");
  a.node.targets.set("/mesh/builder/mcp/paseo", b.target);
  b.node.targets.set("/mesh/local/mcp/paseo", a.target);
  const { tools } = await a.server.open();
  async function execute(name, args) {
    const result = await a.server.execute(tools.find(tool => tool.name === name), args);
    assert.equal(result.isError, false, result.text);
    return result.structuredContent;
  }
  const plan = await execute("mesh_plan_run", {
    title: "Sign in", members: [{ id: "member", role: "Developer", peerId: "builder" }],
    tasks: [{ id: "feature", title: "Login", projectId: "alpha", memberId: "member",
      baseCommit: base, criteria: ["Login works", "Logout works"] }],
  });
  const runId = plan.id;
  await execute("mesh_spawn_task", {
    peerId: "builder", projectId: "alpha", createWorktree: { action: "branch-off", baseBranch: base },
    title: "Login", prompt: "Implement", assignment: { runId, revision: plan.revision, taskId: "feature" },
  });
  await b.server.hook("agent.turn.after", { agent, outcome: { kind: "completed" } });
  await t.waitFor(async () => assert.equal((await execute("mesh_run_status", { runId })).completed, 1));
  const inspect = () => a.server.rpc("mesh.quality", { runId, action: "inspect" });
  const status = await execute("mesh_run_status", { runId });
  const { meshTaskId, reviewDigest } = status.tasks[0];
  const output = { runId, revision: plan.revision, taskId: "feature", meshTaskId, head, reviewDigest };
  await assert.rejects(a.server.rpc("mesh.accept-output", { ...output, head: "c".repeat(40) }));
  assert.equal((await a.server.rpc("mesh.accept-output", output)).accepted, true);
  assert.equal((await execute("mesh_run_status", { runId })).tasks[0].acceptedHead, head);
  const file = join(dirname(a.server.tokenFile), "quality.json");
  await writeFile(file, "{");
  await assert.rejects(inspect(), /quality evidence store/i);
  await assert.rejects(a.server.rpc("mesh.release-preview", { runId, revision: plan.revision }), /quality evidence store/i);
  await assert.rejects(a.server.rpc("mesh.knowledge", { runId, projectId: "alpha", action: "inspect" }), /quality evidence store/i);
  await unlink(file);
  const before = await inspect();
  assert.equal(verified, true);
  assert.equal(before.ready, false);
  const result = () => a.server.rpc("mesh.run-result", { runId, revision: plan.revision });
  // The project is allowed but this task declared no paths for a Git preview.
  await assert.rejects(a.server.rpc("mesh.review-changes", {
    runId, revision: plan.revision, candidateDigest: before.candidateDigest, projectId: "alpha",
  }), /access/i);
  const pending = await result();
  assert.equal(pending.verified, false);
  assert.equal(pending.owner, "local");
  assert.match(pending.next, /Inspect/);
  assert.deepEqual(before.criteria.map(c => c.title), ["Login works", "Logout works"]);
  const confirm = (view, index) => a.server.rpc("mesh.quality", {
    action: "passed", runId, candidateDigest: view.candidateDigest, revision: view.revision, criterionId: view.criteria[index].id,
  });
  const first = await confirm(before, 0);
  assert.equal(first.ready, false);
  await assert.rejects(confirm(before, 1));
  assert.equal((await confirm(first, 1)).ready, true);
  assert.equal((await inspect()).ready, true);
  const accepted = await result();
  assert.equal(accepted.verified, true);
  assert.equal(accepted.releaseAuthorized, false);
  assert.equal(accepted.candidateDigest, before.candidateDigest);
  assert.deepEqual(accepted.criteria.map(c => [c.title, c.verdict, c.attempt, c.head]),
    [["Login works", "passed", meshTaskId, head], ["Logout works", "passed", meshTaskId, head]]);
  assert.equal(accepted.cost, null);
  await assert.rejects(a.server.rpc("mesh.run-result", { runId, revision: plan.revision + 1 }));
  const knowledge = await a.server.rpc("mesh.knowledge", { runId, projectId: "alpha", action: "inspect" });
  assert.equal(knowledge.source.digest, before.candidateDigest);
  const curate = command => a.server.rpc("mesh.knowledge", { runId, projectId: "alpha", ...command });
  const proposal = { action: "propose", digest: knowledge.source.digest, kind: "test",
    claim: "Verify logout after login", expiresAt: Date.now() + 60_000 };
  await assert.rejects(curate({ ...proposal, expiresAt: Date.now() + 365 * 86_400_000 }));
  const [lesson] = (await curate(proposal)).lessons;
  assert.equal(lesson.status, "proposed");
  assert.equal((await curate(proposal)).lessons.length, 1);
  const approve = { action: "approve", id: lesson.id, version: lesson.version };
  const [approved] = (await curate(approve)).lessons;
  assert.equal(approved.status, "approved");
  await assert.rejects(curate(approve));
  const revoked = await curate({ action: "revoke", id: lesson.id, version: approved.version });
  assert.deepEqual(revoked.lessons, []);
  const draft = await a.server.rpc("mesh.release-preview", { runId, revision: plan.revision });
  assert.equal(draft.status, "verified");
  await a.server.update(a.settings);
  await t.waitFor(async () => assert.equal((await a.server.rpc("mesh.status")).ready, true));
  assert.equal((await a.server.rpc("mesh.release-preview", { runId, revision: plan.revision })).status, "unverified");
  assert.equal((await inspect()).ready, true);
  await a.server.update({ ...a.settings, allowedProjectIds: [] });
  await assert.rejects(inspect());
  await assert.rejects(result());
});

import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

test("wide and compact team panels disclose evidence details and bind the action to the displayed revision", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  query.notifyManager.setScheduler(queueMicrotask);
  const run = { id: "3e077298-c063-4281-97ac-53dd6135388c", lead: "agent1", owner: "local", title: "Sign-in",
    revision: 1, workspaceId: "ws", members: [], tasks: [], completed: 1, total: 1 };
  const calls = [], panels = new Map();
  let push, root;
  const digest = "a".repeat(64), criterion = "b".repeat(64);
  const project = { projectId: "app", base: "a".repeat(40), head: "b".repeat(40) };
  let denied, pending;
  const register = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", Pressable: "Pressable", View: "View" },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView" },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ projectId: "app", id, name: "Workspace" }),
      useSubscription: (_, input, onEvent) => { push = onEvent; return { status: "live" }; },
      useRpc: contract => async input => {
        if (contract.name === "mesh.delivery") return workspaceScan();
        calls.push([contract.name, contract.input.parse(input)]);
        if (contract.name === "mesh.review-changes") {
          if (denied) throw new Error("denied");
          return contract.output.parse({ ...project, patch: "diff --git a/login b/login\n+return success",
            files: 1, omitted: true, truncated: true });
        }
        await pending;
        return contract.output.parse({ candidateDigest: digest, ready: false, revision: 3, repositories: [project],
          criteria: [{ id: criterion, title: "Login works", status: "untested", invalidated: true,
            cells: [{ id: "inspection", checkId: "feature", peerId: "local", status: "untested" }] }] });
      },
    },
  });
  const add = item => { panels.set(item.id, item.Component); return () => {}; };
  const cleanup = register({ addScreen: add, addWorkspacePanel: add, addComposerPillItem: add,
    addSettingsScreen: add, addComposerItem: add, addSidebarHeaderItem: add, onNotificationOpen: () => () => {} });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(async () => { await act(async () => root?.unmount()); cleanup(); client.clear(); });
  const colors = { accent: "blue", foreground: "black", foregroundMuted: "gray" };
  for (const compact of [false, true]) {
    denied = false;
    calls.length = 0;
    const child = h(panels.get("mesh-tasks"), {
      host: { id: "host" }, theme: { colors }, layout: { compact }, workspaceId: "ws",
    });
    await act(async () => { root = create(h(query.QueryClientProvider, { client }, child)); });
    await openWorkspaceTasks(root);
    await act(async () => push({ tasks: [], runs: [run] }));
    const choose = label => act(async () => {
      const action = root.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === label);
      assert.ok(action, label);
      await action.props.onPress();
    });
    await choose("Run tools");
    await choose("Evidence");
    await choose("Login works · untested");
    const text = () => root.root.findAllByType("Text").map(n => n.children.join("")).join("\n");
    assert.match(text(), /Earlier evidence/);
    assert.ok(!calls.some(([name]) => name === "mesh.review-changes"));
    await choose("View changes · app");
    assert.deepEqual(calls.at(-1), ["mesh.review-changes", {
      runId: run.id, revision: run.revision, candidateDigest: digest, projectId: "app",
    }]);
    assert.match(text(), /return success/);
    assert.match(text(), /truncated/i);
    assert.match(text(), /omitted/i);
    let resume, refresh;
    pending = new Promise(resolve => { resume = resolve; });
    await act(async () => { refresh = client.refetchQueries({ queryKey: ["agentmesh", "host", "mesh.quality"] }); });
    assert.doesNotMatch(text(), /return success/);
    await act(async () => { resume(); await refresh; });
    assert.match(text(), /return success/);
    assert.equal(calls.filter(([name]) => name === "mesh.review-changes").length, 2);
    await choose("Hide changes · app");
    assert.doesNotMatch(text(), /return success/);
    denied = true;
    await choose("View changes · app");
    assert.doesNotMatch(text(), /return success/);
    assert.match(text(), /Preview unavailable/);
    await choose("Mark inspection passed");
    assert.deepEqual(calls.filter(([_, input]) => input.action === "passed"), [["mesh.quality", {
      action: "passed", runId: run.id, candidateDigest: digest, revision: 3, criterionId: criterion,
    }]]);
    await act(async () => root.unmount());
  }
});
