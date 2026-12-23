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
