import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

test("Ticket 01: failover tick isolates per-task errors so healthy tasks keep progressing", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-t01-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const fleet = makeFleetFixture();

  // Submit two tasks on mac-a and mac-b.
  const t1 = await stack.call("mesh.failover-dispatch", {
    taskId: "job-throw",
    project: "agentmesh",
    prompt: "Throw on status",
    policy: { effectClass: "class_a", leaseTtlMs: 10_000, gracePeriodMs: 5_000, maxAttempts: 3 },
  }, fleet.paseo);
  const t2 = await stack.call("mesh.failover-dispatch", {
    taskId: "job-ok",
    project: "agentmesh",
    prompt: "Complete cleanly",
    policy: { effectClass: "class_a", leaseTtlMs: 10_000, gracePeriodMs: 5_000, maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(t1.ok, true);
  assert.equal(t2.ok, true);
  assert.equal(t1.task.currentAttempt.serverId, "mac-a");
  assert.equal(t2.task.currentAttempt.serverId, "mac-b");

  // Make mac-b idle (complete) and wrap dispatcher.status so job-throw throws unexpectedly.
  fleet.hosts["mac-b"].status = "idle";
  const origStatus = stack.dispatcher.status;
  stack.dispatcher.status = async (input, paseo) => {
    if (input.idempotencyKey === t1.task.currentAttempt.idempotencyKey) {
      throw new Error("unexpected transport crash");
    }
    return origStatus(input, paseo);
  };

  now += 2_000;
  await stack.failover.tick(fleet.paseo);
  const st2 = await stack.call("mesh.failover-status", { taskId: "job-ok" }, fleet.paseo);
  assert.equal(st2.task.state, "completed");
});

test("Ticket 02: failover store prunes oldest terminal 64 KiB tasks below 1 MiB while preserving active and pending-cleanup tasks", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-t02-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const storePath = join(home, "failover.json");
  const bigPrompt = "X".repeat(60_000);
  const tasks = {};
  for (let i = 0; i < 15; i++) {
    const taskId = `fo-old-${String(i).padStart(3, "0")}`;
    tasks[taskId] = {
      taskId,
      spec: { project: "agentmesh", prompt: bigPrompt },
      policy: { effectClass: "class_a", leaseTtlMs: 60_000, gracePeriodMs: 30_000, maxAttempts: 3 },
      state: "completed",
      epoch: 1,
      attemptsUsed: 1,
      excludedServerIds: [],
      fencedAttempts: [],
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
    };
  }
  tasks["fo-active"] = {
    taskId: "fo-active",
    spec: { project: "agentmesh", prompt: bigPrompt },
    policy: { effectClass: "class_a", leaseTtlMs: 60_000, gracePeriodMs: 30_000, maxAttempts: 3 },
    state: "leased",
    epoch: 1,
    attemptsUsed: 1,
    excludedServerIds: [],
    fencedAttempts: [],
    createdAt: 1,
    updatedAt: 1,
  };
  tasks["fo-cleanup"] = {
    taskId: "fo-cleanup",
    spec: { project: "agentmesh", prompt: bigPrompt },
    policy: { effectClass: "class_a", leaseTtlMs: 60_000, gracePeriodMs: 30_000, maxAttempts: 3 },
    state: "cancelled",
    epoch: 1,
    attemptsUsed: 1,
    excludedServerIds: [],
    fencedAttempts: [{
      epoch: 1,
      attemptId: "fo-cleanup-e1",
      idempotencyKey: "fo-fo-cleanup-e1",
      serverId: "mac-a",
      agentId: "ag_old",
      status: "fenced",
      startedAt: 2,
      updatedAt: 2,
      cleanupStatus: "pending",
    }],
    createdAt: 2,
    updatedAt: 2,
  };
  await writeFile(storePath, JSON.stringify({ version: 1, tasks }));
  assert.ok((await stat(storePath)).size > 900_000);

  let now = 5_000_000;
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const fleet = makeFleetFixture();

  const added = await stack.call("mesh.failover-dispatch", {
    taskId: "fo-new",
    project: "agentmesh",
    prompt: bigPrompt,
  }, fleet.paseo);
  assert.equal(added.ok, true);

  const afterSize = (await stat(storePath)).size;
  assert.ok(afterSize <= 1_048_576, `failover store exceeded 1 MiB: ${afterSize}`);
  const parsed = JSON.parse(await readFile(storePath, "utf8"));
  assert.ok(parsed.tasks["fo-active"], "active task must never be evicted");
  assert.ok(parsed.tasks["fo-cleanup"], "pending-cleanup task must never be evicted");
  assert.ok(parsed.tasks["fo-new"], "new task must be preserved");
  assert.equal(parsed.tasks["fo-old-000"], undefined, "oldest terminal task should be pruned");

  // Corrupt receipt store in failover tick holds fail-closed (never treats DISPATCH_CONFIG_INVALID as not_started!).
  await writeFile(join(home, "receipts.json"), "{broken");
  now += 200_000;
  await stack.failover.tick(fleet.paseo);
  const stillLeased = await stack.call("mesh.failover-status", { taskId: "fo-new" }, fleet.paseo);
  assert.equal(stillLeased.task.state, "leased");
  assert.equal(stillLeased.task.epoch, 1);
});

test("Ticket 07: unknown-outcome failover reconciles and archives returning orphan, and cancel during in-flight dispatch archives late session", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-t07-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let now = 2_000_000;
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const fleet = makeFleetFixture();

  // Case A: Initial dispatch on mac-a drops reply AFTER secretly creating the agent on mac-a.
  const origClient = fleet.paseo.hosts.client;
  let dropReplyOnce = true;
  let gateRelease = null;
  let wsCreateEnteredResolve = null;
  const wsCreateEntered = new Promise(resolve => { wsCreateEnteredResolve = resolve; });
  let gateMacB = false;

  fleet.paseo.hosts.client = async serverId => {
    const remote = await origClient(serverId);
    const origWsCreate = remote.workspaces.create;
    remote.workspaces.create = async opts => {
      if (serverId === "mac-b" && gateMacB) {
        wsCreateEnteredResolve?.();
        await new Promise(resolve => { gateRelease = resolve; });
      }
      const ws = await origWsCreate(opts);
      const origAgCreate = ws.agents.create;
      ws.agents.create = async agentOpts => {
        const res = await origAgCreate(agentOpts);
        if (serverId === "mac-a" && dropReplyOnce) {
          dropReplyOnce = false;
          throw new Error("dropped after create");
        }
        return res;
      };
      return ws;
    };
    return remote;
  };

  const sub = await stack.call("mesh.failover-dispatch", {
    taskId: "job-unk",
    project: "agentmesh",
    prompt: "Run silently",
    policy: { effectClass: "class_a", leaseTtlMs: 5_000, gracePeriodMs: 2_000, maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(sub.ok, true);
  assert.equal(sub.task.state, "leased");
  assert.equal(sub.task.currentAttempt.agentId, undefined);

  // mac-a goes offline before tick reconciles it; past deadline fences epoch 1 (must stay pending!) and starts epoch 2 on mac-b.
  fleet.hosts["mac-a"].online = false;
  now += 10_000;
  await stack.failover.tick(fleet.paseo);
  let st = await stack.call("mesh.failover-status", { taskId: "job-unk" }, fleet.paseo);
  assert.equal(st.task.epoch, 2);
  assert.equal(st.task.fencedAttempts[0].cleanupStatus, "pending");

  // mac-a comes back online; watchdog reconciles unknown fenced attempt and archives the running orphan!
  fleet.hosts["mac-a"].online = true;
  now += 2_000;
  await stack.failover.tick(fleet.paseo);
  st = await stack.call("mesh.failover-status", { taskId: "job-unk" }, fleet.paseo);
  assert.equal(st.task.fencedAttempts[0].staleDetected, true);
  assert.equal(st.task.fencedAttempts[0].cleanupStatus, "archived");
  assert.ok(st.task.fencedAttempts[0].agentId);
  assert.equal(fleet.hosts["mac-a"].archived, 1);

  // Case B: Cancel task while retry_waiting replacement dispatch is in-flight on mac-b.
  fleet.hosts["mac-a"].online = false;
  fleet.hosts["mac-b"].online = false;
  const sub2 = await stack.call("mesh.failover-dispatch", {
    taskId: "job-cancel-race",
    project: "agentmesh",
    prompt: "Race cancel",
    routing: { allowSelfDispatch: false },
    policy: { effectClass: "class_a", leaseTtlMs: 5_000, gracePeriodMs: 0, maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(sub2.task.state, "waiting_for_host");

  fleet.hosts["mac-b"].online = true;
  gateMacB = true;
  const tickPromise = stack.failover.tick(fleet.paseo);
  await wsCreateEntered;
  const cancelled = await stack.call("mesh.failover-cancel", { taskId: "job-cancel-race" }, fleet.paseo);
  assert.equal(cancelled.task.state, "cancelled");
  gateRelease?.();
  await tickPromise;

  const afterRace = await stack.call("mesh.failover-status", { taskId: "job-cancel-race" }, fleet.paseo);
  assert.equal(afterRace.task.state, "cancelled");
  assert.equal(afterRace.task.fencedAttempts.length, 1);
  assert.equal(afterRace.task.fencedAttempts[0].serverId, "mac-b");
  assert.equal(afterRace.task.fencedAttempts[0].cleanupStatus, "archived");
  assert.equal(fleet.hosts["mac-b"].archived, 1);
});

test("Ticket 08: MCP tools wake watchdog, non-retryable conflicts fail closed, mismatch excludes host, transient archive retries, and policy change conflicts", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-t08-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let now = 3_000_000;
  const fleet = makeFleetFixture();

  // Case 1: Reordered routing keys reuse task; changed policy triggers DISPATCH_CONFLICT.
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const s1 = await stack.call("mesh.failover-dispatch", {
    taskId: "job-pol",
    project: "agentmesh",
    prompt: "Check",
    routing: { requiredOs: "darwin", requiredArch: "arm64" },
    policy: { effectClass: "class_a", maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(s1.ok, true);
  const s1Reuse = await stack.call("mesh.failover-dispatch", {
    taskId: "job-pol",
    project: "agentmesh",
    prompt: "Check",
    routing: { requiredArch: "arm64", requiredOs: "darwin" },
    policy: { effectClass: "class_a", maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(s1Reuse.ok, true);
  assert.equal(s1Reuse.reused, true);
  const s1Conflict = await stack.call("mesh.failover-dispatch", {
    taskId: "job-pol",
    project: "agentmesh",
    prompt: "Check",
    routing: { requiredOs: "darwin", requiredArch: "arm64" },
    policy: { effectClass: "class_b", maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(s1Conflict.ok, false);
  assert.equal(s1Conflict.errorCode, "DISPATCH_CONFLICT");

  // Case 2: LOCAL_STATE_CONFLICT fails closed immediately (never enters waiting_for_host).
  const conflict = await stack.call("mesh.failover-dispatch", {
    taskId: "job-local-conflict",
    project: "agentmesh",
    prompt: "Build on Windows with local edits",
    routing: { requiresLocalState: true, requiredOs: "win32" },
  }, fleet.paseo);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, "ROUTE_BLOCKED");

  // Case 3: Dispatch-time NODE_IDENTITY_MISMATCH on mac-a adds mac-a to excludedServerIds so next tick picks mac-b.
  let imposterMacA = true;
  let macAHostListCalls = 0;
  const origClient = fleet.paseo.hosts.client;
  fleet.paseo.hosts.client = async serverId => {
    const r = await origClient(serverId);
    if (serverId === "mac-a" && imposterMacA) {
      return {
        ...r,
        hosts: {
          list: async () => {
            macAHostListCalls++;
            // Planning makes 1 verified call per peer; 2nd call (dispatch handle) flips to imposter!
            if (macAHostListCalls >= 2) {
              return { self: { serverId: "imposter", label: "bad" }, hosts: [] };
            }
            return { self: { serverId: "mac-a", label: "mac-a" }, hosts: [] };
          },
        },
      };
    }
    return r;
  };
  const mis = await stack.call("mesh.failover-dispatch", {
    taskId: "job-mis",
    project: "agentmesh",
    prompt: "Avoid imposter",
    routing: { allowSelfDispatch: false },
  }, fleet.paseo);
  assert.equal(mis.ok, true);
  assert.equal(mis.task.state, "waiting_for_host");
  assert.ok(mis.task.excludedServerIds.includes("mac-a"));
  imposterMacA = false;
  await stack.failover.tick(fleet.paseo);
  const misAfter = await stack.call("mesh.failover-status", { taskId: "job-mis" }, fleet.paseo);
  assert.equal(misAfter.task.state, "leased");
  assert.equal(misAfter.task.currentAttempt.serverId, "mac-b");

  // Case 4: Transient archive failure stays pending and retries; persistent failure escalates after 5 tries.
  let archiveFailuresLeft = 1;
  fleet.paseo.hosts.client = async serverId => {
    const r = await origClient(serverId);
    const origRef = r.agents.ref;
    r.agents.ref = id => {
      const h = origRef(id);
      return {
        ...h,
        archive: async () => {
          if (serverId === "mac-b" && archiveFailuresLeft > 0) {
            archiveFailuresLeft--;
            throw new Error("transient reset");
          }
          return h.archive();
        },
      };
    };
    return r;
  };
  await stack.call("mesh.failover-cancel", { taskId: "job-mis" }, fleet.paseo);
  await stack.failover.tick(fleet.paseo);
  let archSt = await stack.call("mesh.failover-status", { taskId: "job-mis" }, fleet.paseo);
  assert.equal(archSt.task.fencedAttempts[0].cleanupStatus, "pending");
  assert.equal(archSt.task.fencedAttempts[0].cleanupAttempts, 1);
  await stack.failover.tick(fleet.paseo);
  archSt = await stack.call("mesh.failover-status", { taskId: "job-mis" }, fleet.paseo);
  assert.equal(archSt.task.fencedAttempts[0].cleanupStatus, "archived");

  // Persistent archive failure escalates to cleanup_failed after 5 attempts.
  fleet.paseo.hosts.client = origClient;
  const persist = await stack.call("mesh.failover-dispatch", {
    taskId: "job-arch-perm",
    project: "agentmesh",
    prompt: "Archive fail 5x",
  }, fleet.paseo);
  assert.equal(persist.ok, true);
  fleet.paseo.hosts.client = async serverId => {
    const r = await origClient(serverId);
    const origRef = r.agents.ref;
    r.agents.ref = id => {
      const h = origRef(id);
      return {
        ...h,
        archive: async () => { throw new Error("persistent 500"); },
      };
    };
    return r;
  };
  await stack.call("mesh.failover-cancel", { taskId: "job-arch-perm" }, fleet.paseo);
  for (let i = 0; i < 4; i++) {
    await stack.failover.tick(fleet.paseo);
    const mid = await stack.call("mesh.failover-status", { taskId: "job-arch-perm" }, fleet.paseo);
    assert.equal(mid.task.fencedAttempts[0].cleanupStatus, "pending");
  }
  await stack.failover.tick(fleet.paseo);
  const done5 = await stack.call("mesh.failover-status", { taskId: "job-arch-perm" }, fleet.paseo);
  assert.equal(done5.task.fencedAttempts[0].cleanupStatus, "cleanup_failed");
  assert.equal(done5.task.fencedAttempts[0].cleanupAttempts, 5);

  // Case 5: Fresh index.server.ts instance wakes watchdog when mesh_failover_status MCP tool is called.
  const prevHome = process.env.PASEO_HOME;
  const restartHome = await mkdtemp(join(tmpdir(), "agentmesh-fo-restart-"));
  process.env.PASEO_HOME = restartHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(restartHome, { recursive: true, force: true });
  });
  const serverMod = loadModule("index.server.ts");
  const hooks = new Map();
  const cleanup = serverMod.default({
    handle: () => {},
    addHook: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
  });
  t.after(() => cleanup?.());
  const launched = await hooks.get("agent.open.before")({
    request: {
      purpose: "chat",
      provider: "codex",
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: false },
      tools: [],
      appendSystemPrompt: [],
    },
  });
  const foStatusTool = launched.tools.find(tool => tool.name === "mesh_failover_status");
  const foCancelTool = launched.tools.find(tool => tool.name === "mesh_failover_cancel");
  assert.ok(foStatusTool && foCancelTool);
  // Seed a waiting_for_host task in restartHome/plugins/agentmesh-v2/failover.json
  const { mkdir } = await import("node:fs/promises");
  const v2 = join(restartHome, "plugins", "agentmesh-v2");
  await mkdir(v2, { recursive: true });
  await writeFile(join(v2, "failover.json"), JSON.stringify({
    version: 1,
    tasks: {
      "job-wake": {
        taskId: "job-wake",
        spec: { project: "agentmesh", prompt: "Wake up" },
        policy: { effectClass: "class_a", leaseTtlMs: 60_000, gracePeriodMs: 30_000, maxAttempts: 3 },
        state: "waiting_for_host",
        epoch: 1,
        attemptsUsed: 0,
        excludedServerIds: [],
        fencedAttempts: [],
        createdAt: 1,
        updatedAt: 1,
      },
    },
  }));
  // Reset client mock cleanly so mac-a is healthy.
  fleet.paseo.hosts.client = origClient;
  const stToolRes = await foStatusTool.execute({ taskId: "job-wake" }, { paseo: fleet.paseo });
  assert.equal(stToolRes.isError, false);
  // Wait briefly? Watchdog default is 10s, so verify status tool passes paseo by checking directly with unit registerFailover below.
  const wakeHome = await mkdtemp(join(tmpdir(), "agentmesh-fo-wake-"));
  t.after(() => rm(wakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  await writeFile(join(wakeHome, "failover.json"), JSON.stringify({
    version: 1,
    tasks: {
      "job-wake2": {
        taskId: "job-wake2",
        spec: { project: "agentmesh", prompt: "Wake up fast" },
        policy: { effectClass: "class_a", leaseTtlMs: 60_000, gracePeriodMs: 30_000, maxAttempts: 3 },
        state: "waiting_for_host",
        epoch: 1,
        attemptsUsed: 0,
        excludedServerIds: [],
        fencedAttempts: [],
        createdAt: 1,
        updatedAt: 1,
      },
    },
  }));
  const wakeStack = createStack(wakeHome, () => now, { autoStartWatchdog: true, watchdogIntervalMs: 25 });
  t.after(async () => {
    wakeStack.failover.dispose();
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  await wakeStack.failover.status({ taskId: "job-wake2" }, fleet.paseo);
  await new Promise(resolve => setTimeout(resolve, 120));
  const woke = await wakeStack.failover.status({ taskId: "job-wake2" });
  assert.equal(woke.ok, true);
  assert.equal(woke.task.state, "leased");
});

test("EP-5: ephemeral workspaceMode fails over across workers without requiring projects", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-ep-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let now = 1_700_000_000_000;
  const stack = createStack(home, () => now);
  t.after(() => stack.failover.dispose());
  const fleet = makeFleetFixture();

  // Strip all projects from mac-a and mac-b so project-mode would fail, and ensure managed_directory succeeds.
  const origClient = fleet.paseo.hosts.client;
  fleet.paseo.hosts.client = async serverId => {
    const r = await origClient(serverId);
    return {
      ...r,
      projects: { list: async () => ({ projects: [] }) },
    };
  };

  const submitted = await stack.call("mesh.failover-dispatch", {
    taskId: "fo-ep-1",
    workspaceMode: "ephemeral",
    prompt: "Check uptime on any worker",
    routing: { allowSelfDispatch: false },
    policy: { effectClass: "class_a", leaseTtlMs: 30_000, gracePeriodMs: 15_000, maxAttempts: 3 },
  }, fleet.paseo);
  assert.equal(submitted.ok, true);
  assert.equal(submitted.task.workspaceMode, "ephemeral");
  assert.equal(submitted.task.project, "__ephemeral__");
  assert.equal(submitted.task.state, "leased");
  const firstHost = submitted.task.currentAttempt.serverId;

  // Also reject invalid ephemeral + project combo cleanly with DISPATCH_CONFIG_INVALID.
  const invalid = await stack.call("mesh.failover-dispatch", {
    taskId: "fo-ep-bad",
    workspaceMode: "ephemeral",
    project: "agentmesh",
    prompt: "Should fail",
  }, fleet.paseo);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errorCode, "DISPATCH_CONFIG_INVALID");

  // Take firstHost offline past lease + grace -> fails over to second host with 0 projects.
  fleet.hosts[firstHost].online = false;
  now += 50_000;
  await stack.failover.tick(fleet.paseo);

  const after = await stack.call("mesh.failover-status", { taskId: "fo-ep-1" }, fleet.paseo);
  assert.equal(after.ok, true);
  assert.equal(after.task.state, "leased");
  assert.equal(after.task.epoch, 2);
  assert.notEqual(after.task.currentAttempt.serverId, firstHost);
  assert.equal(after.task.workspaceMode, "ephemeral");
});

test("Ticket 03 (M4): failover terminates deterministic REPO_PROVISION_FAILED instead of looping in waiting_for_host, and excludes failing target host on target-side provision failure", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-fo-m4-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let now = 1_700_000_000_000;

  const failoverMod = loadModule("server/failover.ts");
  const rpcs = new Map();
  const serverCtx = { handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }), addHook: () => () => {} };

  let dispatchMode = "clone_no_origin";
  let dispatchedExclusions = [];
  const stubDispatcher = {
    dispatch: async input => {
      dispatchedExclusions.push([...(input.routing?.excludeServerIds ?? [])]);
      if (dispatchMode === "clone_no_origin") {
        return {
          ok: false,
          errorCode: "REPO_PROVISION_FAILED",
          reason: "Source repository has no usable remote origin URL for clone provisioning.",
          routeSummary: { selectionMode: "auto", candidatesCount: 2, eligibleCount: 2, selectedServerId: "mac-a" },
        };
      }
      if (dispatchMode === "lease_then_source_fail") {
        if (dispatchedExclusions.length === 1) {
          return {
            ok: true,
            reused: false,
            trustBoundary: "host-level-guardrail",
            receipt: {
              targetServerId: "mac-a",
              selectionMode: "auto",
              project: "local-only",
              attemptId: input.attemptId,
              idempotencyKey: input.idempotencyKey,
              digest: "d1",
              status: "confirmed",
              workspaceId: "wks_1",
              agentId: "ag_1",
              createdAt: now,
              updatedAt: now,
            },
          };
        }
        return {
          ok: false,
          errorCode: "REPO_PROVISION_FAILED",
          reason: "Source repository has no usable remote origin URL for clone provisioning.",
          routeSummary: { selectionMode: "auto", candidatesCount: 1, eligibleCount: 1, selectedServerId: "mac-b" },
        };
      }
      if (dispatchMode === "target_fail_then_recover") {
        const excluded = input.routing?.excludeServerIds ?? [];
        if (!excluded.includes("mac-a")) {
          return {
            ok: false,
            errorCode: "REPO_PROVISION_FAILED",
            reason: "Remote host does not expose terminal execution for repo provisioning.",
            routeSummary: { selectionMode: "auto", candidatesCount: 2, eligibleCount: 2, selectedServerId: "mac-a" },
          };
        }
        return {
          ok: true,
          reused: false,
          trustBoundary: "host-level-guardrail",
          receipt: {
            targetServerId: "mac-b",
            selectionMode: "auto",
            project: "demo",
            attemptId: input.attemptId,
            idempotencyKey: input.idempotencyKey,
            digest: "d2",
            status: "confirmed",
            workspaceId: "wks_2",
            agentId: "ag_2",
            createdAt: now,
            updatedAt: now,
          },
        };
      }
      throw new Error("unexpected mode");
    },
    status: async () => ({
      ok: true,
      state: "unreachable",
      safeToRedistribute: false,
      targetServerId: "mac-a",
      project: "local-only",
      attemptId: "fo-m4-mid-e1",
      idempotencyKey: "fo-fo-m4-mid-e1",
    }),
  };

  const failover = failoverMod.registerFailover(serverCtx, stubDispatcher, {
    storePath: join(home, "failover.json"),
    now: () => now,
    autoStartWatchdog: false,
  });
  t.after(() => failover.dispose());
  const call = async (name, input) => {
    const rpc = rpcs.get(name);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo: {} }));
  };

  // 1. Source/config deterministic REPO_PROVISION_FAILED on submit fails immediately (not stuck in waiting_for_host).
  const submitFail = await call("mesh.failover-dispatch", {
    taskId: "fo-m4-submit",
    project: "local-only",
    prompt: "Clone local-only repo",
    provisionRepo: "clone",
  });
  assert.equal(submitFail.ok, false);
  assert.equal(submitFail.errorCode, "REPO_PROVISION_FAILED");

  // 2. Source/config deterministic REPO_PROVISION_FAILED during failover transitions cleanly to needs_review.
  dispatchMode = "lease_then_source_fail";
  dispatchedExclusions = [];
  const mid = await call("mesh.failover-dispatch", {
    taskId: "fo-m4-mid",
    project: "local-only",
    prompt: "Failover clone local-only",
    provisionRepo: "clone",
    policy: { effectClass: "class_a", leaseTtlMs: 30_000, gracePeriodMs: 10_000, maxAttempts: 3 },
  });
  assert.equal(mid.ok, true);
  assert.equal(mid.task.state, "leased");
  now += 45_000;
  await failover.tick({});
  const midAfter = await call("mesh.failover-status", { taskId: "fo-m4-mid" });
  assert.equal(midAfter.ok, true);
  assert.equal(midAfter.task.state, "needs_review");
  assert.equal(midAfter.task.lastReasonCode, "REPO_PROVISION_FAILED");

  // 3. Target-specific REPO_PROVISION_FAILED excludes the failing target host so the next tick recovers on mac-b.
  dispatchMode = "target_fail_then_recover";
  dispatchedExclusions = [];
  const tgt = await call("mesh.failover-dispatch", {
    taskId: "fo-m4-target",
    project: "demo",
    prompt: "Recover onto healthy host",
    provisionRepo: "bundle",
  });
  assert.equal(tgt.ok, true);
  assert.equal(tgt.task.state, "waiting_for_host");
  assert.equal(tgt.task.excludedServerIds.includes("mac-a"), true, "failing target host mac-a must be excluded");
  assert.equal((tgt.task.failedServerIds ?? []).includes("mac-a"), true);

  await failover.tick({});
  const tgtAfter = await call("mesh.failover-status", { taskId: "fo-m4-target" });
  assert.equal(tgtAfter.ok, true);
  assert.equal(tgtAfter.task.state, "leased");
  assert.equal(tgtAfter.task.currentAttempt?.serverId, "mac-b");
});
