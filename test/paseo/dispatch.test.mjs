import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as core from "@agentmesh/core";
import { entry } from "./host.mjs";

function makeServerHarness() {
  const rpcs = new Map();
  const hooks = new Map();
  const contribute = entry("index.server.ts", {
    "@agentmesh/core": core,
    "@getpaseo/plugin/server": { defineAgentTool: tool => tool },
  });
  const cleanup = contribute({
    handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }),
    addHook: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
  });
  const call = async (name, input, paseo) => {
    const rpc = rpcs.get(name);
    assert.ok(rpc, `missing rpc ${name}`);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo }));
  };
  return { call, hooks, cleanup };
}

test("repo guardrails and cross-host idempotent dispatch enforce grants, identity, reuse, conflict, and unknown hold", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-v2-test-"));
  const repoDir = await mkdtemp(join(tmpdir(), "agentmesh-repo-test-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup());

  let wsCalls = 0;
  let agentCalls = 0;
  let failAgent = false;
  let remoteSelfId = "mac-a";
  const disposed = [];

  const remoteApi = {
    hosts: { list: async () => ({ self: { serverId: remoteSelfId, label: "mac-a" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5" }], modes: [{ id: "edit" }] }] }) },
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      create: async opts => {
        wsCalls++;
        assert.deepEqual(opts.source, { kind: "worktree", cwd: "/remote/agentmesh" });
        return {
          id: `ws_${wsCalls}`,
          directory: `/remote/wt_${wsCalls}`,
          agents: {
            create: async agentOpts => {
              agentCalls++;
              if (failAgent) throw new Error("network dropped");
              assert.equal(agentOpts.config.provider, "codex/gpt-5");
              return { id: `ag_${agentCalls}` };
            },
          },
        };
      },
    },
    dispose: async () => { disposed.push("remote"); },
  };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MacBook" },
        hosts: [{ serverId: "mac-a", registrationId: "hst_1", label: "mac-a", status: "online", enabled: true, targetDescription: "relay://relay.paseo.sh:443/mac-a" }],
      }),
      client: async id => {
        assert.equal(id, "mac-a");
        return remoteApi;
      },
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
  };

  // Register rejects credential URL.
  const bad = await srv.call("mesh.repo-register", {
    displayName: "bad",
    gitRemoteUrl: "https://token@github.com/yaurora/agentmesh.git",
  }, paseo);
  assert.equal(bad.ok, false);
  assert.equal(bad.errorCode, "INVALID_GIT_URL");

  // Register valid repo + localPath.
  const reg = await srv.call("mesh.repo-register", {
    displayName: "agentmesh",
    gitRemoteUrl: "https://github.com/yaurora/agentmesh.git",
    localPath: repoDir,
  }, paseo);
  assert.equal(reg.ok, true);

  // Dispatch fails closed without grants.
  const intent = {
    targetServerId: "mac-a",
    repoId: "github.com/yaurora/agentmesh",
    taskId: "t1",
    attemptId: "a1",
    idempotencyKey: "idem-1",
    prompt: "Run checks",
    provider: "codex",
    model: "gpt-5",
    modeId: "edit",
  };
  const noRead = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(noRead.ok, false);
  assert.equal(noRead.errorCode, "REPO_NODE_UNAUTHORIZED");

  // Grant read + execute and save target checkout path.
  const g1 = await srv.call("mesh.repo-grant", {
    repoId: intent.repoId, serverId: "mac-a", read: true, execute: true, targetPath: "/remote/agentmesh",
  }, paseo);
  assert.equal(g1.ok, true);

  // Identity mismatch fails closed before any side effect.
  remoteSelfId = "wrong-host";
  const mis = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(mis.ok, false);
  assert.equal(mis.errorCode, "NODE_IDENTITY_MISMATCH");
  assert.equal(wsCalls, 0);
  remoteSelfId = "mac-a";

  // First dispatch succeeds and records host-level-guardrail trust boundary.
  const first = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  assert.equal(first.trustBoundary, "host-level-guardrail");
  assert.equal(first.receipt.status, "confirmed");
  assert.equal(wsCalls, 1);
  assert.equal(agentCalls, 1);

  // Identical retry reuses receipt with zero duplicate workspace/agent creation.
  const retry = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(retry.ok, true);
  assert.equal(retry.reused, true);
  assert.equal(wsCalls, 1);
  assert.equal(agentCalls, 1);

  // Same key with changed prompt fails closed with DISPATCH_CONFLICT.
  const conflict = await srv.call("mesh.dispatch", { ...intent, prompt: "Different" }, paseo);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, "DISPATCH_CONFLICT");

  // Dropped agent creation persists unknown and blocks blind retry.
  failAgent = true;
  const dropped = await srv.call("mesh.dispatch", { ...intent, idempotencyKey: "idem-2", attemptId: "a2" }, paseo);
  assert.equal(dropped.ok, false);
  assert.equal(dropped.errorCode, "DISPATCH_OUTCOME_UNKNOWN");
  assert.equal(wsCalls, 2);
  const blockedRetry = await srv.call("mesh.dispatch", { ...intent, idempotencyKey: "idem-2", attemptId: "a2" }, paseo);
  assert.equal(blockedRetry.ok, false);
  assert.equal(blockedRetry.errorCode, "DISPATCH_OUTCOME_UNKNOWN");
  assert.equal(wsCalls, 2);

  // Revoking read blocks even confirmed receipt reuse.
  await srv.call("mesh.repo-grant", { repoId: intent.repoId, serverId: "mac-a", read: false }, paseo);
  const revoked = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(revoked.ok, false);
  assert.equal(revoked.errorCode, "REPO_NODE_UNAUTHORIZED");

  // Verify storage lives under agentmesh-v2/ and never touches legacy agentmesh/.
  const v2Dir = await stat(join(home, "plugins", "agentmesh-v2"));
  assert.equal(v2Dir.isDirectory(), true);
  await assert.rejects(() => stat(join(home, "plugins", "agentmesh")));
  assert.ok(disposed.length >= 2);
});

test("0.2.2 closed loop: tags, capabilities flag, list_repos, live task status, outcome, orphan reconciliation, and redistribution guards", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-v2-status-"));
  const repoDir = await mkdtemp(join(tmpdir(), "agentmesh-repo-status-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup());

  let online = true;
  let dropAgentCreate = false;
  let listHasMore = false;
  let listEntries = [];
  let agentSnap = {
    id: "ag_live",
    workspaceId: "ws_live",
    status: "running",
    pendingPermissions: [],
    activeTurn: { turnId: "turn1", startedAt: "2026-12-23T05:00:00Z" },
    lastUsage: { inputTokens: 120, outputTokens: 45, totalCostUsd: 0.01 },
  };
  let timelineEntries = [{ item: { type: "assistant_message", text: "All tests passed cleanly." } }];

  const remoteApi = {
    hosts: { list: async () => ({ self: { serverId: "truenas", label: "truenas" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5" }], modes: [{ id: "edit" }] }] }) },
    projects: { list: async () => ({ projects: [{ id: "p1" }] }) },
    workspaces: {
      create: async () => ({
        id: "ws_live",
        directory: "/remote/wt",
        agents: {
          create: async () => {
            if (dropAgentCreate) throw new Error("reply dropped");
            return { id: "ag_live" };
          },
        },
      }),
    },
    agents: {
      list: async () => ({ entries: listEntries, pageInfo: { hasMore: listHasMore } }),
      ref: id => ({
        id,
        current: () => agentSnap,
        refresh: async () => ({ agent: { ...agentSnap, id } }),
        timeline: { refetch: async () => ({ entries: timelineEntries }) },
      }),
    },
    dispose: async () => {},
  };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MacBook" },
        hosts: [
          { serverId: "truenas", registrationId: "hst_nas", label: "truenas", status: online ? "online" : "offline", enabled: true, targetDescription: "ws://100.65.160.59:6767" },
        ],
      }),
      client: async () => remoteApi,
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
  };

  // Save role tags and verify mesh_discover_peers({ includeCapabilities: true }) returns tags + capabilities.
  await srv.call("mesh.node-tags", { serverId: "truenas", tags: ["linux", "always-on"] }, paseo);
  const opened = await srv.hooks.get("agent.open.before")({
    request: { purpose: "turn", provider: "codex", tools: [], capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] } },
  }, { paseo });
  const tool = name => opened.tools.find(entry => entry.name === name);
  assert.ok(tool("mesh_discover_peers"));
  assert.ok(tool("mesh_list_repos"));
  assert.ok(tool("mesh_dispatch_task"));
  assert.ok(tool("mesh_task_status"));

  const disc = JSON.parse((await tool("mesh_discover_peers").execute({ includeCapabilities: true }, { paseo })).text);
  const nas = disc.nodes.find(n => n.serverId === "truenas");
  assert.deepEqual(nas.tags, ["linux", "always-on"]);
  assert.equal(nas.capabilities.providers[0].id, "codex");

  // Register, grant, and verify mesh_list_repos exposes guardrails + targetPaths.
  await srv.call("mesh.repo-register", { displayName: "agentmesh", gitRemoteUrl: "https://github.com/yaurora/agentmesh.git", localPath: repoDir }, paseo);
  await srv.call("mesh.repo-grant", { repoId: "github.com/yaurora/agentmesh", serverId: "truenas", read: true, execute: true, targetPath: "/work/agentmesh" }, paseo);
  const repos = JSON.parse((await tool("mesh_list_repos").execute({}, { paseo })).text);
  assert.equal(repos.trustBoundary, "host-level-guardrail");
  assert.equal(repos.repos[0].targetPaths.truenas, "/work/agentmesh");

  // Dispatch -> running -> waiting_permission -> completed (with outcomeExcerpt & usage) -> failed -> unreachable.
  const intent = {
    targetServerId: "truenas",
    repoId: "github.com/yaurora/agentmesh",
    taskId: "t2",
    attemptId: "a1",
    idempotencyKey: "k-live",
    prompt: "Run tests",
    provider: "codex",
    model: "gpt-5",
  };
  await srv.call("mesh.dispatch", intent, paseo);

  let st = await srv.call("mesh.task-status", { idempotencyKey: "k-live" }, paseo);
  assert.equal(st.state, "running");
  assert.equal(st.safeToRedistribute, false);

  agentSnap = { ...agentSnap, pendingPermissions: [{ id: "perm1" }] };
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-live" }, paseo);
  assert.equal(st.state, "waiting_permission");
  assert.equal(st.pendingPermissionCount, 1);
  assert.equal(st.safeToRedistribute, false);

  agentSnap = { ...agentSnap, status: "idle", activeTurn: null, pendingPermissions: [] };
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-live" }, paseo);
  assert.equal(st.state, "completed");
  assert.equal(st.outcomeExcerpt, "All tests passed cleanly.");
  assert.equal(st.usage.outputTokens, 45);
  assert.equal(st.safeToRedistribute, false);

  agentSnap = { ...agentSnap, status: "error", lastError: "Provider quota exceeded" };
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-live" }, paseo);
  assert.equal(st.state, "failed");
  assert.equal(st.hasError, true);
  assert.equal(st.safeToRedistribute, true);

  online = false;
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-live" }, paseo);
  assert.equal(st.state, "unreachable");
  assert.equal(st.safeToRedistribute, false);

  // Unknown dispatch: truncated agent list fails closed; complete empty list returns not_started; matching label auto-reconciles.
  online = true;
  dropAgentCreate = true;
  await srv.call("mesh.dispatch", { ...intent, idempotencyKey: "k-unk", attemptId: "a2" }, paseo);

  listHasMore = true;
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.state, "unreachable");
  assert.equal(st.safeToRedistribute, false);

  listHasMore = false;
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.state, "not_started");
  assert.equal(st.safeToRedistribute, true);

  listEntries = [{ agent: { id: "ag_orphan", workspaceId: "ws_live", labels: { "agentmesh.task": "t2", "agentmesh.attempt": "a2" } } }];
  agentSnap = { ...agentSnap, id: "ag_orphan", status: "idle", lastError: undefined, activeTurn: null };
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.reconciled, true);
  assert.equal(st.agentId, "ag_orphan");
  assert.equal(st.state, "completed");
});
