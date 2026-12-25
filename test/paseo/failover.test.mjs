import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as core from "@agentmesh/core";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

function loadModule(file) {
  const result = buildSync({
    entryPoints: ["packages/paseo-plugin/" + file],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  const modules = {
    "@agentmesh/core": core,
    "@getpaseo/plugin/server": { defineAgentTool: t => t },
  };
  const load = name => (Object.hasOwn(modules, name) ? modules[name] : require(name));
  new Function("module", "require", result.outputFiles[0].text)(mod, load);
  return mod.exports;
}

function makeFleetFixture() {
  const hosts = {
    "mac-a": { online: true, status: "running", archived: 0, agents: new Map(), wsSeq: 0 },
    "mac-b": { online: true, status: "running", archived: 0, agents: new Map(), wsSeq: 0 },
  };
  let selfOs = "darwin";

  function makeRemote(serverId) {
    const h = hosts[serverId];
    return {
      hosts: { list: async () => ({ self: { serverId, label: serverId }, hosts: [] }) },
      providers: {
        snapshot: async () => ({
          entries: [{
            provider: "codex",
            enabled: true,
            status: "ready",
            models: [{ id: "gpt-5", isDefault: true }],
            modes: [{ id: "edit" }],
          }],
        }),
      },
      projects: {
        list: async () => ({
          projects: [{
            projectId: `prj_${serverId}`,
            projectDisplayName: "agentmesh",
            projectRootPath: `/Users/dev/${serverId}/agentmesh`,
            projectKind: "git",
          }],
        }),
      },
      workspaces: {
        create: async () => {
          h.wsSeq++;
          const wsId = `ws_${serverId}_${h.wsSeq}`;
          return {
            id: wsId,
            directory: `/wt/${wsId}`,
            agents: {
              create: async opts => {
                const agId = `ag_${serverId}_${h.wsSeq}`;
                h.agents.set(agId, {
                  id: agId,
                  workspaceId: wsId,
                  labels: opts.labels ?? {},
                  status: h.status,
                  pendingPermissions: [],
                  activeTurn: h.status === "running" ? { turnId: "t1", startedAt: "2026-12-25T07:00:00Z" } : null,
                });
                return { id: agId };
              },
            },
          };
        },
      },
      agents: {
        list: async () => ({
          entries: [...h.agents.values()].map(a => ({ agent: a })),
          pageInfo: { hasMore: false },
        }),
        ref: id => ({
          id,
          current: () => h.agents.get(id) ?? null,
          refresh: async () => {
            const a = h.agents.get(id);
            return a ? { agent: { ...a, status: h.status, activeTurn: h.status === "running" ? { turnId: "t1", startedAt: "2026-12-25T07:00:00Z" } : null } } : null;
          },
          timeline: {
            refetch: async () => ({
              entries: [{ item: { type: "assistant_message", text: `Done on ${serverId}` } }],
            }),
          },
          archive: async () => {
            h.archived++;
            const a = h.agents.get(id);
            if (a) a.archivedAt = "2026-12-25T07:05:00Z";
            return { archivedAt: "2026-12-25T07:05:00Z" };
          },
        }),
      },
      dispose: async () => {},
    };
  }

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MacBook", os: selfOs },
        hosts: [
          { serverId: "mac-a", registrationId: "h1", label: "mac-a", status: hosts["mac-a"].online ? "online" : "offline", enabled: true, targetDescription: "relay://secret-url/mac-a" },
          { serverId: "mac-b", registrationId: "h2", label: "mac-b", status: hosts["mac-b"].online ? "online" : "offline", enabled: true, targetDescription: "relay://secret-url/mac-b" },
        ],
      }),
      client: async serverId => {
        if (!hosts[serverId]?.online) throw new Error("host offline");
        return makeRemote(serverId);
      },
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  return { hosts, paseo, setSelfOs: os => { selfOs = os; } };
}

function createStack(home, nowFn, failoverOpts = {}) {
  const rpcs = new Map();
  const serverCtx = {
    handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }),
    addHook: () => () => {},
  };
  const blocksMod = loadModule("server/blocks.ts");
  const routingMod = loadModule("server/routing.ts");
  const dispatchMod = loadModule("server/dispatch.ts");
  const failoverMod = loadModule("server/failover.ts");

  const blocks = blocksMod.registerBlocks(serverCtx, { storePath: join(home, "blocks.json") });
  const routing = routingMod.registerRouting(serverCtx, blocks, { storePath: join(home, "routing.json") });
  const dispatcher = dispatchMod.registerDispatch(serverCtx, blocks, routing, {
    storePath: join(home, "receipts.json"),
    now: nowFn,
  });
  const failover = failoverMod.registerFailover(serverCtx, dispatcher, {
    storePath: join(home, "failover.json"),
    now: nowFn,
    autoStartWatchdog: false,
    exclusionCooldownMs: 20_000,
    ...failoverOpts,
  });
  const call = async (name, input, paseo) => {
    const rpc = rpcs.get(name);
    assert.ok(rpc, `missing rpc ${name}`);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo }));
  };
  return { blocks, routing, dispatcher, failover, call };
}

test("0.6.0 failover: worker outage fences epoch 1, auto-dispatches epoch 2 on mac-b, and archives returning stale worker", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const fleet = makeFleetFixture();

  // Deterministic tie-breaker picks mac-a first.
  const sub = await stack.call("mesh.failover-dispatch", {
    taskId: "job-1",
    project: "agentmesh",
    prompt: "Run smoke tests",
    policy: { effectClass: "class_a", leaseTtlMs: 10_000, gracePeriodMs: 5_000, maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(sub.ok, true);
  assert.equal(sub.storeMode, "coordinator-local-cas");
  assert.equal(sub.task.state, "leased");
  assert.equal(sub.task.epoch, 1);
  assert.equal(sub.task.currentAttempt.serverId, "mac-a");
  assert.equal(JSON.stringify(sub).includes("secret-url"), false);

  // mac-a goes offline mid-task.
  fleet.hosts["mac-a"].online = false;

  // Before lease + grace deadline: holds without duplicating work.
  now += 12_000;
  await stack.failover.tick(fleet.paseo);
  let st = await stack.call("mesh.failover-status", { taskId: "job-1" }, fleet.paseo);
  assert.equal(st.task.state, "leased");
  assert.equal(st.task.epoch, 1);
  assert.equal(fleet.hosts["mac-b"].wsSeq, 0);

  // Past deadline: fences epoch 1 on mac-a and auto-dispatches epoch 2 on mac-b.
  now += 5_000;
  await stack.failover.tick(fleet.paseo);
  st = await stack.call("mesh.failover-status", { taskId: "job-1" }, fleet.paseo);
  assert.equal(st.task.state, "leased");
  assert.equal(st.task.epoch, 2);
  assert.equal(st.task.attemptsUsed, 2);
  assert.equal(st.task.currentAttempt.serverId, "mac-b");
  assert.equal(st.task.fencedAttempts.length, 1);
  assert.equal(st.task.fencedAttempts[0].serverId, "mac-a");
  assert.equal(st.task.fencedAttempts[0].cleanupStatus, "pending");

  // mac-a comes back online with its stale epoch 1 agent still running; mac-b finishes cleanly.
  fleet.hosts["mac-a"].online = true;
  fleet.hosts["mac-b"].status = "idle";
  now += 5_000;
  await stack.failover.tick(fleet.paseo);
  st = await stack.call("mesh.failover-status", { taskId: "job-1" }, fleet.paseo);
  assert.equal(st.task.state, "completed");
  assert.equal(st.task.epoch, 2);
  assert.equal(st.task.outcomeExcerpt, "Done on mac-b");
  assert.equal(st.task.fencedAttempts[0].staleDetected, true);
  assert.equal(st.task.fencedAttempts[0].cleanupStatus, "archived");
  assert.equal(fleet.hosts["mac-a"].archived, 1);
});

test("0.6.0 failover: class_b never auto-fails over, all-offline waits without burning budget, and corrupt store fails closed", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-safe-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const fleet = makeFleetFixture();

  // Class B task fails closed to needs_review on disconnect.
  const b = await stack.call("mesh.failover-dispatch", {
    taskId: "job-b",
    project: "agentmesh",
    prompt: "Publish release",
    policy: { effectClass: "class_b", leaseTtlMs: 5_000, gracePeriodMs: 1_000, maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(b.ok, true);
  assert.equal(b.task.currentAttempt.serverId, "mac-a");
  fleet.hosts["mac-a"].online = false;
  now += 10_000;
  await stack.failover.tick(fleet.paseo);
  const bSt = await stack.call("mesh.failover-status", { taskId: "job-b" }, fleet.paseo);
  assert.equal(bSt.task.state, "needs_review");
  assert.equal(bSt.task.lastReasonCode, "CLASS_B_NO_AUTO_FAILOVER");
  assert.equal(fleet.hosts["mac-b"].wsSeq, 0);

  // All workers offline: task enters waiting_for_host without burning attempts, recovers when mac-b returns.
  fleet.hosts["mac-a"].online = false;
  fleet.hosts["mac-b"].online = false;
  const w = await stack.call("mesh.failover-dispatch", {
    taskId: "job-wait",
    project: "agentmesh",
    prompt: "Check repo",
    routing: { allowSelfDispatch: false },
    policy: { effectClass: "class_a", leaseTtlMs: 5_000, gracePeriodMs: 0, maxAttempts: 2 },
  }, fleet.paseo);
  assert.equal(w.ok, true);
  assert.equal(w.task.state, "waiting_for_host");
  assert.equal(w.task.attemptsUsed, 0);

  fleet.hosts["mac-b"].online = true;
  now += 5_000;
  await stack.failover.tick(fleet.paseo);
  const wSt = await stack.call("mesh.failover-status", { taskId: "job-wait" }, fleet.paseo);
  assert.equal(wSt.task.state, "leased");
  assert.equal(wSt.task.attemptsUsed, 1);
  assert.equal(wSt.task.currentAttempt.serverId, "mac-b");

  // Non-retryable stay_in_session fails closed immediately.
  const localStay = await stack.call("mesh.failover-dispatch", {
    taskId: "job-local",
    project: "agentmesh",
    prompt: "Edit uncommitted file",
    routing: { requiresLocalState: true },
  }, fleet.paseo);
  assert.equal(localStay.ok, false);
  assert.equal(localStay.errorCode, "ROUTE_STAY_IN_SESSION");

  // Cancel fences active attempt.
  const c = await stack.call("mesh.failover-cancel", { taskId: "job-wait" }, fleet.paseo);
  assert.equal(c.ok, true);
  assert.equal(c.task.state, "cancelled");
  assert.equal(c.task.fencedAttempts.length, 1);

  // Corrupt failover.json fails closed rather than resetting silently.
  const badHome = await mkdtemp(join(tmpdir(), "agentmesh-fo-corrupt-"));
  t.after(() => rm(badHome, { recursive: true, force: true }));
  await writeFile(join(badHome, "failover.json"), "{broken json");
  const badStack = createStack(badHome, () => now);
  t.after(() => badStack.failover.dispose());
  const badRes = await badStack.call("mesh.failover-list", {}, fleet.paseo);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errorCode, "FAILOVER_STORE_INVALID");
});
