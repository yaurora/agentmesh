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

test("0.3.0 zero-friction flow: live project discovery, default-allow + blocklist, minimal dispatch, idempotency, identity, and task status", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-v3-test-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup());

  let wsCalls = 0;
  let lastSource = null;
  let failAgent = false;
  let remoteSelfId = "mac-a";
  let online = true;
  let listHasMore = false;
  let listEntries = [];
  let agentSnap = {
    id: "ag_1",
    workspaceId: "ws_1",
    status: "running",
    pendingPermissions: [],
    activeTurn: { turnId: "turn1", startedAt: "2026-12-23T06:00:00Z" },
    lastUsage: { inputTokens: 100, outputTokens: 25 },
  };
  const disposed = [];

  const remoteApi = {
    hosts: { list: async () => ({ self: { serverId: remoteSelfId, label: "mac-a" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-6.2-sol", isDefault: true }], modes: [{ id: "auto-review" }] }] }) },
    projects: {
      list: async () => ({
        projects: [
          { projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/Users/dev/repos/agentmesh", projectKind: "git" },
          { projectId: "prj_notes", projectDisplayName: "notes", projectRootPath: "/Users/dev/notes", projectKind: "non_git" },
        ],
      }),
    },
    workspaces: {
      create: async opts => {
        wsCalls++;
        lastSource = opts.source;
        return {
          id: `ws_${wsCalls}`,
          directory: `/remote/wt_${wsCalls}`,
          agents: {
            create: async agentOpts => {
              if (failAgent) throw new Error("network dropped");
              assert.equal(agentOpts.config.provider, "codex/gpt-6.2-sol");
              return { id: `ag_${wsCalls}` };
            },
          },
        };
      },
    },
    agents: {
      list: async () => ({ entries: listEntries, pageInfo: { hasMore: listHasMore } }),
      ref: id => ({
        id,
        current: () => agentSnap,
        refresh: async () => ({ agent: { ...agentSnap, id } }),
        timeline: { refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "Smoke passed." } }] }) },
      }),
    },
    dispose: async () => { disposed.push("remote"); },
  };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MacBook" },
        hosts: [{ serverId: "mac-a", registrationId: "hst_1", label: "mac-a", status: online ? "online" : "offline", enabled: true, targetDescription: "relay://relay.paseo.sh:443/mac-a" }],
      }),
      client: async () => remoteApi,
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
  };

  // Live projects appear with zero manual registration, defaulting to allowed (blocked: false).
  const listed = await srv.call("mesh.repos", {}, paseo);
  assert.equal(listed.trustBoundary, "host-level-guardrail");
  assert.equal(listed.mode, "default-allow-denylist");
  assert.equal(listed.projects.length, 2);
  assert.equal(listed.projects.find(p => p.name === "agentmesh")?.blocked, false);

  // Identity mismatch fails closed before any side effect.
  remoteSelfId = "imposter";
  const mis = await srv.call("mesh.dispatch", { targetServerId: "mac-a", project: "agentmesh", prompt: "Check status" }, paseo);
  assert.equal(mis.ok, false);
  assert.equal(mis.errorCode, "NODE_IDENTITY_MISMATCH");
  assert.equal(wsCalls, 0);
  remoteSelfId = "mac-a";

  // Minimal 3-field dispatch works out of the box (auto-resolves path, provider, model, taskId, attemptId, idempotencyKey).
  const first = await srv.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    prompt: "Check status",
  }, paseo);
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  assert.deepEqual(lastSource, { kind: "worktree", cwd: "/Users/dev/repos/agentmesh" });

  // Non-git folder dispatches with kind: "directory".
  const folder = await srv.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "notes",
    prompt: "Summarize notes",
  }, paseo);
  assert.equal(folder.ok, true);
  assert.deepEqual(lastSource, { kind: "directory", path: "/Users/dev/notes" });

  // Stable key idempotent retry & conflict check.
  const intent = { targetServerId: "mac-a", project: "agentmesh", idempotencyKey: "k-idem", prompt: "Run tests" };
  const a = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(a.ok, true);
  assert.equal(a.reused, false);
  const b = await srv.call("mesh.dispatch", intent, paseo);
  assert.equal(b.ok, true);
  assert.equal(b.reused, true);
  assert.equal(b.receipt.agentId, a.receipt.agentId);
  const conflict = await srv.call("mesh.dispatch", { ...intent, prompt: "Changed" }, paseo);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, "DISPATCH_CONFLICT");

  // Blocking by name blocks even dispatch by projectId.
  await srv.call("mesh.project-block", { serverId: "mac-a", project: "agentmesh", blocked: true }, paseo);
  const blocked = await srv.call("mesh.dispatch", { targetServerId: "mac-a", project: "prj_am", prompt: "Nope" }, paseo);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, "PROJECT_BLOCKED");
  await srv.call("mesh.project-block", { serverId: "mac-a", project: "agentmesh", blocked: false }, paseo);

  // Unknown dispatch holds fail closed; complete empty list returns not_started; orphan label auto-reconciles.
  failAgent = true;
  const unk = await srv.call("mesh.dispatch", { targetServerId: "mac-a", project: "agentmesh", idempotencyKey: "k-unk", taskId: "t-unk", attemptId: "a2", prompt: "Test" }, paseo);
  assert.equal(unk.ok, false);
  assert.equal(unk.errorCode, "DISPATCH_OUTCOME_UNKNOWN");

  listHasMore = true;
  let st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.state, "unreachable");
  assert.equal(st.safeToRedistribute, false);

  listHasMore = false;
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.state, "not_started");
  assert.equal(st.safeToRedistribute, true);

  listEntries = [{ agent: { id: "ag_orphan", workspaceId: "ws_4", labels: { "agentmesh.task": "t-unk", "agentmesh.attempt": "a2" } } }];
  agentSnap = { ...agentSnap, id: "ag_orphan", status: "idle", activeTurn: null };
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.reconciled, true);
  assert.equal(st.state, "completed");
  assert.equal(st.outcomeExcerpt, "Smoke passed.");

  // Offline target holds safely.
  online = false;
  st = await srv.call("mesh.task-status", { idempotencyKey: "k-unk" }, paseo);
  assert.equal(st.state, "unreachable");
  assert.equal(st.safeToRedistribute, false);

  // State lives under agentmesh-v2/ and never creates legacy agentmesh/.
  const v2Dir = await stat(join(home, "plugins", "agentmesh-v2"));
  assert.equal(v2Dir.isDirectory(), true);
  await assert.rejects(() => stat(join(home, "plugins", "agentmesh")));
  assert.ok(disposed.length >= 2);
});
