import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import * as core from "@agentmesh/core";
import { entry } from "./host.mjs";

const require = createRequire(import.meta.url);

function loadServerModule(file) {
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

function makeDirectDispatchHarness(home, dispatchOpts = {}) {
  const rpcs = new Map();
  const serverCtx = {
    handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }),
    addHook: () => () => {},
  };
  const blocksMod = loadServerModule("server/blocks.ts");
  const routingMod = loadServerModule("server/routing.ts");
  const dispatchMod = loadServerModule("server/dispatch.ts");
  const blocks = blocksMod.registerBlocks(serverCtx, { storePath: join(home, "blocks.json") });
  const routing = routingMod.registerRouting(serverCtx, blocks, { storePath: join(home, "routing.json") });
  const dispatcher = dispatchMod.registerDispatch(serverCtx, blocks, routing, {
    storePath: join(home, "dispatch-receipts-v3.json"),
    ...dispatchOpts,
  });
  const call = async (name, input, paseo) => {
    const rpc = rpcs.get(name);
    assert.ok(rpc, `missing rpc ${name}`);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo }));
  };
  return { blocks, routing, dispatcher, call };
}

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

test("Ticket 01: stalled status check does not block healthy dispatch, remote timeouts fail closed, and transport errors are sanitized", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t01-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const harness = makeDirectDispatchHarness(home, { remoteTimeoutMs: 60, createTimeoutMs: 60 });

  let hangStatusHost = false;
  let hangCapsHost = false;
  let hangCreateHost = false;
  let throwClientHost = false;
  let statusStartedResolve;
  const statusStarted = new Promise(resolve => { statusStartedResolve = resolve; });
  const never = () => new Promise(() => {});

  function makeRemote(serverId) {
    return {
      hosts: {
        list: async () => {
          if (serverId === "host-a" && hangStatusHost) {
            statusStartedResolve?.();
            return never();
          }
          return { self: { serverId, label: serverId }, hosts: [] };
        },
      },
      providers: {
        snapshot: async () => {
          if (serverId === "host-caps-hang" && hangCapsHost) return never();
          return {
            entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }],
          };
        },
      },
      projects: {
        list: async () => ({
          projects: [{ projectId: `prj_${serverId}`, projectDisplayName: "agentmesh", projectRootPath: `/repo/${serverId}/agentmesh`, projectKind: "git" }],
        }),
      },
      workspaces: {
        create: async () => {
          if (serverId === "host-create-hang" && hangCreateHost) return never();
          return {
            id: `ws_${serverId}`,
            directory: `/wt/${serverId}`,
            agents: { create: async () => ({ id: `ag_${serverId}` }) },
          };
        },
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
        ref: id => ({
          id,
          current: () => ({ id, status: "idle", pendingPermissions: [], activeTurn: null }),
          refresh: async () => ({ agent: { id, status: "idle", pendingPermissions: [], activeTurn: null } }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      dispose: async () => {},
    };
  }

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MacBook" },
        hosts: ["host-a", "host-b", "host-caps-hang", "host-create-hang", "host-throw"].map(id => ({
          serverId: id,
          registrationId: `reg_${id}`,
          label: id,
          status: "online",
          enabled: true,
          targetDescription: `relay://relay.paseo.sh/${id}`,
        })),
      }),
      client: async serverId => {
        if (serverId === "host-throw" && throwClientHost) {
          throw new Error("connect ECONNREFUSED https://secret-host.internal/path?token=CANARY_SECRET");
        }
        return makeRemote(serverId);
      },
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
  };

  // Seed receipt on host-a
  const seeded = await harness.call("mesh.dispatch", {
    targetServerId: "host-a",
    project: "agentmesh",
    idempotencyKey: "k-a",
    prompt: "Seed A",
  }, paseo);
  assert.equal(seeded.ok, true);

  // Start hanging status check on host-a, then concurrently dispatch to healthy host-b.
  hangStatusHost = true;
  const statusPromise = harness.call("mesh.task-status", { idempotencyKey: "k-a" }, paseo);
  await statusStarted;
  const bStart = Date.now();
  const healthyB = await harness.call("mesh.dispatch", {
    targetServerId: "host-b",
    project: "agentmesh",
    idempotencyKey: "k-b",
    prompt: "Run B",
  }, paseo);
  assert.equal(healthyB.ok, true);
  assert.ok(Date.now() - bStart < 500, "healthy dispatch must not wait on stalled status check");
  const statusRes = await statusPromise;
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.state, "unreachable");
  hangStatusHost = false;

  // Throwing hosts.client must return sanitized NODE_OFFLINE with zero secret leakage.
  throwClientHost = true;
  const thrown = await harness.call("mesh.dispatch", {
    targetServerId: "host-throw",
    project: "agentmesh",
    idempotencyKey: "k-throw",
    prompt: "Try throw",
  }, paseo);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.errorCode, "NODE_OFFLINE");
  assert.equal(JSON.stringify(thrown).includes("CANARY_SECRET"), false);
  assert.equal(JSON.stringify(thrown).includes("secret-host.internal"), false);
  throwClientHost = false;

  // Hanging capabilities read times out cleanly to NODE_OFFLINE.
  hangCapsHost = true;
  const capTimeout = await harness.call("mesh.dispatch", {
    targetServerId: "host-caps-hang",
    project: "agentmesh",
    idempotencyKey: "k-caps-hang",
    prompt: "Try caps hang",
  }, paseo);
  assert.equal(capTimeout.ok, false);
  assert.equal(capTimeout.errorCode, "NODE_OFFLINE");
  hangCapsHost = false;

  // Hanging workspace create times out cleanly to DISPATCH_OUTCOME_UNKNOWN.
  hangCreateHost = true;
  const createTimeout = await harness.call("mesh.dispatch", {
    targetServerId: "host-create-hang",
    project: "agentmesh",
    idempotencyKey: "k-create-hang",
    prompt: "Try create hang",
  }, paseo);
  assert.equal(createTimeout.ok, false);
  assert.equal(createTimeout.errorCode, "DISPATCH_OUTCOME_UNKNOWN");
});

test("Ticket 02: dispatch receipt store prunes oldest terminal entries below 1 MiB and fails closed on corrupt store", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t02-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const storePath = join(home, "dispatch-receipts-v3.json");
  const receipts = {};
  const longProj = "p".repeat(200);
  // Seed ~1,700 confirmed receipts (~950 KiB compact / >1.2 MiB pretty) plus pending and unknown entries.
  for (let i = 0; i < 1700; i++) {
    const key = `k-old-${String(i).padStart(5, "0")}`;
    receipts[key] = {
      targetServerId: "mac-a",
      project: longProj,
      taskId: `task-${String(i).padStart(5, "0")}`,
      attemptId: "a1",
      idempotencyKey: key,
      normalizedConfigDigest: "a".repeat(64),
      status: "confirmed",
      workspaceId: `ws_${i}`,
      agentId: `ag_${i}`,
      agentLabel: "worker#0001",
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
    };
  }
  receipts["k-keep-pending"] = {
    targetServerId: "mac-a",
    project: "agentmesh",
    taskId: "t-pending",
    attemptId: "a1",
    idempotencyKey: "k-keep-pending",
    normalizedConfigDigest: "b".repeat(64),
    status: "pending",
    createdAt: 1,
    updatedAt: 1,
  };
  receipts["k-keep-unknown"] = {
    targetServerId: "mac-a",
    project: "agentmesh",
    taskId: "t-unknown",
    attemptId: "a1",
    idempotencyKey: "k-keep-unknown",
    normalizedConfigDigest: "c".repeat(64),
    status: "unknown",
    createdAt: 2,
    updatedAt: 2,
  };
  await writeFile(storePath, JSON.stringify({ version: 1, receipts }));
  const beforeSize = (await stat(storePath)).size;
  assert.ok(beforeSize > 500_000, `expected large seeded store, got ${beforeSize}`);

  const harness = makeDirectDispatchHarness(home, { now: () => 9_999_999 });
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MBP" },
        hosts: [{ serverId: "mac-a", registrationId: "h1", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/repo/agentmesh", projectKind: "git" }] }) },
        workspaces: { create: async () => ({ id: "ws_new", directory: "/wt/new", agents: { create: async () => ({ id: "ag_new" }) } }) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
  };

  const added = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    idempotencyKey: "k-newest",
    prompt: "Keep store bounded",
  }, paseo);
  assert.equal(added.ok, true);

  const afterSize = (await stat(storePath)).size;
  assert.ok(afterSize <= 1_048_576, `store exceeded 1 MiB: ${afterSize}`);
  const parsed = JSON.parse(await readFile(storePath, "utf8"));
  assert.ok(Object.keys(parsed.receipts).length <= 1000, `expected <= 1000 receipts, got ${Object.keys(parsed.receipts).length}`);
  assert.ok(parsed.receipts["k-keep-pending"], "pending receipt must never be evicted");
  assert.ok(parsed.receipts["k-keep-unknown"], "unknown receipt must never be evicted");
  assert.ok(parsed.receipts["k-newest"], "new receipt must be preserved");
  assert.equal(parsed.receipts["k-old-00000"], undefined, "oldest confirmed receipt should be pruned");

  // Corrupt store fails closed cleanly across mesh.task-status and mesh.dispatch-receipts.
  await writeFile(storePath, "{corrupt json");
  const badStatus = await harness.call("mesh.task-status", { idempotencyKey: "k-newest" }, paseo);
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.errorCode, "DISPATCH_CONFIG_INVALID");
  const badList = await harness.call("mesh.dispatch-receipts", {}, paseo);
  assert.deepEqual(badList.receipts, []);
  assert.ok(typeof badList.storeError === "string" && badList.storeError.length > 0);
});

test("Ticket 03: explicit cwd enforces host-level blocklist across root and subdirectory and picks directory workspace for non_git projects", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t03-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const harness = makeDirectDispatchHarness(home);
  let lastSource = null;
  let wsCalls = 0;

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MBP" },
        hosts: [{ serverId: "mac-a", registrationId: "h1", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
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
            return { id: `ws_${wsCalls}`, directory: `/wt/${wsCalls}`, agents: { create: async () => ({ id: `ag_${wsCalls}` }) } };
          },
        },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
  };

  await harness.call("mesh.project-block", { serverId: "mac-a", project: "agentmesh", blocked: true }, paseo);

  // Blocked by name -> explicit cwd at exact root and subdirectory with arbitrary alias must fail PROJECT_BLOCKED.
  const rootBlocked = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "unrelated-alias",
    cwd: "/Users/dev/repos/agentmesh",
    idempotencyKey: "k-cwd-root",
    prompt: "Bypass attempt",
  }, paseo);
  assert.equal(rootBlocked.ok, false);
  assert.equal(rootBlocked.errorCode, "PROJECT_BLOCKED");

  const subBlocked = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "unrelated-alias",
    cwd: "/Users/dev/repos/agentmesh/packages/mesh-core",
    idempotencyKey: "k-cwd-sub",
    prompt: "Subdir bypass attempt",
  }, paseo);
  assert.equal(subBlocked.ok, false);
  assert.equal(subBlocked.errorCode, "PROJECT_BLOCKED");
  assert.equal(wsCalls, 0);

  // Unblocked non_git explicit cwd selects kind: "directory".
  const notesOk = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "notes-alias",
    cwd: "/Users/dev/notes",
    idempotencyKey: "k-cwd-notes",
    prompt: "Summarize notes",
  }, paseo);
  assert.equal(notesOk.ok, true);
  assert.deepEqual(lastSource, { kind: "directory", path: "/Users/dev/notes" });
});

test("Ticket 04: task-status respects attentionReason permission, running precedence over lastError, strict idle completion, and error redaction", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t04-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const harness = makeDirectDispatchHarness(home);
  let snap = { id: "ag_1", status: "idle", attentionReason: "permission", pendingPermissions: [], activeTurn: null };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MBP" },
        hosts: [{ serverId: "mac-a", registrationId: "h1", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/repo/agentmesh", projectKind: "git" }] }) },
        workspaces: { create: async () => ({ id: "ws_1", directory: "/wt/1", agents: { create: async () => ({ id: "ag_1" }) } }) },
        agents: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
          ref: id => ({
            id,
            current: () => snap,
            refresh: async () => ({ agent: { ...snap, id } }),
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
        dispose: async () => {},
      }),
    },
  };

  const d = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    idempotencyKey: "k-t04",
    prompt: "Check lifecycle",
  }, paseo);
  assert.equal(d.ok, true);

  // idle + attentionReason: "permission" with empty pendingPermissions -> waiting_permission
  let st = await harness.call("mesh.task-status", { idempotencyKey: "k-t04" }, paseo);
  assert.equal(st.state, "waiting_permission");
  assert.equal(st.safeToRedistribute, false);

  // running + stale lastError with secrets -> still running (never failed/redistributable) and errorSummary redacted
  snap = {
    id: "ag_1",
    status: "running",
    pendingPermissions: [],
    activeTurn: { turnId: "t1", startedAt: "2026-12-26T00:00:00Z" },
    lastError: "Retry failed https://secret.example/api?token=CANARY_TOK from 192.168.1.9 Bearer MYJWT",
  };
  st = await harness.call("mesh.task-status", { idempotencyKey: "k-t04" }, paseo);
  assert.equal(st.state, "running");
  assert.equal(st.safeToRedistribute, false);
  assert.equal(st.errorSummary?.includes("CANARY_TOK"), false);
  assert.equal(st.errorSummary?.includes("192.168.1.9"), false);
  assert.equal(st.errorSummary?.includes("MYJWT"), false);

  // Unrecognized status fails closed to unreachable (never falsely completed)
  snap = { id: "ag_1", status: "paused", pendingPermissions: [], activeTurn: null };
  st = await harness.call("mesh.task-status", { idempotencyKey: "k-t04" }, paseo);
  assert.equal(st.state, "unreachable");
  assert.equal(st.safeToRedistribute, false);

  // Explicit idle with no active turn/error/permission -> completed
  snap = { id: "ag_1", status: "idle", pendingPermissions: [], activeTurn: null };
  st = await harness.call("mesh.task-status", { idempotencyKey: "k-t04" }, paseo);
  assert.equal(st.state, "completed");
});

test("Ticket 05: duplicate (taskId, attemptId) conflicts and unknown-outcome reconciliation matches idempotencyKey uniquely with archived & legacy fallback", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t05-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const harness = makeDirectDispatchHarness(home);
  let wsCalls = 0;
  let lastListOpts = null;
  let entries = [];
  let failCreate = false;
  let agentsListThrows = false;
  let agentSnap = { id: "ag_old", status: "idle", pendingPermissions: [], activeTurn: null };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MBP" },
        hosts: [{ serverId: "mac-a", registrationId: "h1", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/repo/agentmesh", projectKind: "git" }] }) },
        workspaces: {
          create: async () => {
            wsCalls++;
            return {
              id: `ws_${wsCalls}`,
              directory: `/wt/${wsCalls}`,
              agents: {
                create: async opts => {
                  assert.equal(opts.labels["agentmesh.idempotencyKey"], opts.idempotencyKey);
                  if (failCreate) throw new Error("reply dropped");
                  return { id: `ag_${wsCalls}` };
                },
              },
            };
          },
        },
        agents: {
          list: async opts => {
            lastListOpts = opts;
            if (agentsListThrows) throw new Error("unsupported includeArchived");
            return { entries, pageInfo: { hasMore: false } };
          },
          ref: id => ({
            id,
            current: () => ({ ...agentSnap, id }),
            refresh: async () => ({ agent: { ...agentSnap, id } }),
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
        dispose: async () => {},
      }),
    },
  };

  // First dispatch succeeds for (mac-a, t-dup, a1).
  const first = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    taskId: "t-dup",
    attemptId: "a1",
    idempotencyKey: "k-first",
    prompt: "First run",
  }, paseo);
  assert.equal(first.ok, true);

  // Different idempotencyKey colliding on (mac-a, t-dup, a1) must fail DISPATCH_CONFLICT before workspace create.
  const collision = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    taskId: "t-dup",
    attemptId: "a1",
    idempotencyKey: "k-second",
    prompt: "Forgot attempt bump",
  }, paseo);
  assert.equal(collision.ok, false);
  assert.equal(collision.errorCode, "DISPATCH_CONFLICT");
  assert.equal(wsCalls, 1);

  // Seed an unknown receipt for k-uniq and place an unrelated agent with same task/attempt but different idempotencyKey.
  failCreate = true;
  const unk = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    taskId: "t-uniq",
    attemptId: "a1",
    idempotencyKey: "k-uniq",
    prompt: "Dropped reply",
  }, paseo);
  assert.equal(unk.ok, false);
  assert.equal(unk.errorCode, "DISPATCH_OUTCOME_UNKNOWN");
  failCreate = false;

  entries = [
    { agent: { id: "ag_wrong", workspaceId: "ws_wrong", labels: { "agentmesh.task": "t-uniq", "agentmesh.attempt": "a1", "agentmesh.idempotencyKey": "k-other" } } },
  ];
  let st = await harness.call("mesh.task-status", { idempotencyKey: "k-uniq" }, paseo);
  assert.deepEqual(lastListOpts, { includeBackground: true, filter: { includeArchived: true } });
  assert.equal(st.state, "not_started");
  assert.equal(st.reconciled, false);

  // Unsupported includeArchived fails closed to unreachable instead of not_started.
  agentsListThrows = true;
  st = await harness.call("mesh.task-status", { idempotencyKey: "k-uniq" }, paseo);
  assert.equal(st.state, "unreachable");
  assert.equal(st.safeToRedistribute, false);
  agentsListThrows = false;

  // Archived agent matching exact agentmesh.idempotencyKey IS found and reconciled (not falsely not_started).
  entries = [
    { agent: { id: "ag_wrong", workspaceId: "ws_wrong", labels: { "agentmesh.task": "t-uniq", "agentmesh.attempt": "a1", "agentmesh.idempotencyKey": "k-other" } } },
    { agent: { id: "ag_exact", workspaceId: "ws_exact", archivedAt: "2026-12-26T01:00:00Z", labels: { "agentmesh.task": "t-uniq", "agentmesh.attempt": "a1", "agentmesh.idempotencyKey": "k-uniq" } } },
  ];
  agentSnap = { id: "ag_exact", status: "closed", archivedAt: "2026-12-26T01:00:00Z", pendingPermissions: [], activeTurn: null };
  st = await harness.call("mesh.task-status", { idempotencyKey: "k-uniq" }, paseo);
  assert.equal(st.reconciled, true);
  assert.equal(st.agentId, "ag_exact");
  assert.equal(st.state, "failed");

  // Legacy session lacking agentmesh.idempotencyKey still falls back to (taskId, attemptId).
  failCreate = true;
  await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    project: "agentmesh",
    taskId: "t-legacy",
    attemptId: "a1",
    idempotencyKey: "k-legacy",
    prompt: "Legacy dropped",
  }, paseo);
  failCreate = false;
  entries = [
    { agent: { id: "ag_legacy", workspaceId: "ws_legacy", labels: { "agentmesh.task": "t-legacy", "agentmesh.attempt": "a1" } } },
  ];
  agentSnap = { id: "ag_legacy", status: "idle", pendingPermissions: [], activeTurn: null };
  st = await harness.call("mesh.task-status", { idempotencyKey: "k-legacy" }, paseo);
  assert.equal(st.reconciled, true);
  assert.equal(st.agentId, "ag_legacy");
});

test("Ticket 10: explicit dispatch enforces coordinator-local drain, reserved, and maxConcurrent=0 policy fail-closed", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t10-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const harness = makeDirectDispatchHarness(home);
  let wsCalls = 0;
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MBP" },
        hosts: [{ serverId: "mac-a", registrationId: "h1", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/repo/agentmesh", projectKind: "git" }] }) },
        workspaces: { create: async () => { wsCalls++; return { id: "ws_1", directory: "/wt/1", agents: { create: async () => ({ id: "ag_1" }) } }; } },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
  };

  // drain: true blocks explicit dispatch with ROUTE_BLOCKED and zero remote calls.
  await harness.call("mesh.routing-policy", { action: "setHost", serverId: "mac-a", patch: { role: "worker", drain: true, maxConcurrent: 3 } }, paseo);
  const drained = await harness.call("mesh.dispatch", { targetServerId: "mac-a", project: "agentmesh", idempotencyKey: "k-drain", prompt: "Test drain" }, paseo);
  assert.equal(drained.ok, false);
  assert.equal(drained.errorCode, "ROUTE_BLOCKED");
  assert.equal(wsCalls, 0);

  // role: "reserved" blocks explicit dispatch with ROUTE_BLOCKED.
  await harness.call("mesh.routing-policy", { action: "setHost", serverId: "mac-a", patch: { role: "reserved", drain: false, maxConcurrent: 0 } }, paseo);
  const reserved = await harness.call("mesh.dispatch", { targetServerId: "mac-a", project: "agentmesh", idempotencyKey: "k-res", prompt: "Test reserved" }, paseo);
  assert.equal(reserved.ok, false);
  assert.equal(reserved.errorCode, "ROUTE_BLOCKED");
  assert.equal(wsCalls, 0);

  // Un-drain & restore worker -> succeeds.
  await harness.call("mesh.routing-policy", { action: "setHost", serverId: "mac-a", patch: { role: "worker", drain: false, maxConcurrent: 2 } }, paseo);
  const ok = await harness.call("mesh.dispatch", { targetServerId: "mac-a", project: "agentmesh", idempotencyKey: "k-ok", prompt: "Run" }, paseo);
  assert.equal(ok.ok, true);
  assert.equal(wsCalls, 1);

  // Corrupt routing.json fails closed with DISPATCH_CONFIG_INVALID on explicit dispatch.
  await writeFile(join(home, "routing.json"), "{bad-json");
  const bad = await harness.call("mesh.dispatch", { targetServerId: "mac-a", project: "agentmesh", idempotencyKey: "k-bad", prompt: "Run" }, paseo);
  assert.equal(bad.ok, false);
  assert.equal(bad.errorCode, "DISPATCH_CONFIG_INVALID");
});

test("EP-3/EP-4/EP-5: ephemeral workspaceMode dispatches to managed_directory without projects, tracks status, and fails closed with PROJECTLESS_UNSUPPORTED", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-ep-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const harness = makeDirectDispatchHarness(home);
  const createdSources = [];
  let archivedCount = 0;
  let visibleOnRefresh = true;
  let rejectManagedDirectory = false;

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "MBP" },
        hosts: [{ serverId: "mac-a", registrationId: "h1", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [] }) },
        workspaces: {
          create: async opts => {
            createdSources.push(opts.source);
            if (rejectManagedDirectory) throw new Error("Update the host to use projectless workspaces.");
            return {
              id: "wks_eph_1",
              projectId: null,
              directory: "/paseo/workspaces/wks_eph_1",
              agents: { create: async () => ({ id: "ag_eph_1" }) },
              archive: async () => { archivedCount++; return { archivedAt: "2026-12-26T00:00:00Z" }; },
            };
          },
          archive: async () => { archivedCount++; return { archivedAt: "2026-12-26T00:00:00Z" }; },
        },
        agents: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
          ref: id => ({
            id,
            current: () => (visibleOnRefresh ? { id, status: "idle", pendingPermissions: [], activeTurn: null } : null),
            refresh: async () => ({ agent: visibleOnRefresh ? { id, status: "idle", pendingPermissions: [], activeTurn: null } : null }),
            timeline: { refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "ephemeral ok" } }] }) },
          }),
        },
        dispose: async () => {},
      }),
    },
  };

  // 1. Happy path: auto-dispatch ephemeral onto host with 0 projects -> managed_directory + confirmed + status completed
  const res = await harness.call("mesh.dispatch", {
    targetServerId: "auto",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-ep-1",
    prompt: "Check uptime without touching any repo",
  }, paseo);
  assert.equal(res.ok, true);
  assert.equal(res.reused, false);
  assert.equal(res.receipt.workspaceMode, "ephemeral");
  assert.equal(res.receipt.project, "__ephemeral__");
  assert.deepEqual(createdSources[0], { kind: "managed_directory" });

  // Exact replay reuses receipt
  const replay = await harness.call("mesh.dispatch", {
    targetServerId: "auto",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-ep-1",
    prompt: "Check uptime without touching any repo",
  }, paseo);
  assert.equal(replay.ok, true);
  assert.equal(replay.reused, true);
  assert.equal(createdSources.length, 1);

  // Flipping workspaceMode on same key rejects DISPATCH_CONFLICT
  const conflict = await harness.call("mesh.dispatch", {
    targetServerId: "auto",
    workspaceMode: "project",
    project: "__ephemeral__",
    idempotencyKey: "k-ep-1",
    prompt: "Check uptime without touching any repo",
  }, paseo);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, "DISPATCH_CONFLICT");

  // Status tracks completed cleanly
  const st = await harness.call("mesh.task-status", { idempotencyKey: "k-ep-1" }, paseo);
  assert.equal(st.ok, true);
  assert.equal(st.state, "completed");
  assert.equal(st.workspaceMode, "ephemeral");
  assert.equal(st.outcomeExcerpt, "ephemeral ok");

  // 2. EP-4a: older daemon rejects managed_directory -> PROJECTLESS_UNSUPPORTED
  rejectManagedDirectory = true;
  const unsupportedCreate = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-ep-old",
    prompt: "Old daemon probe",
  }, paseo);
  assert.equal(unsupportedCreate.ok, false);
  assert.equal(unsupportedCreate.errorCode, "PROJECTLESS_UNSUPPORTED");

  // 3. EP-4b: daemon/bridge hides created projectless agent on refresh() -> best-effort archive + PROJECTLESS_UNSUPPORTED
  rejectManagedDirectory = false;
  visibleOnRefresh = false;
  const invisible = await harness.call("mesh.dispatch", {
    targetServerId: "mac-a",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-ep-hidden",
    prompt: "Hidden bridge probe",
  }, paseo);
  assert.equal(invisible.ok, false);
  assert.equal(invisible.errorCode, "PROJECTLESS_UNSUPPORTED");
  assert.ok(archivedCount >= 1);
});

test("Ticket 03 (H4 & M3): older-host Zod managed_directory rejections return PROJECTLESS_UNSUPPORTED without locking receipt, timeouts stay UNKNOWN, and corrupt routing.json fails closed during provisioning", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentmesh-t03-disp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const blocksMod = loadServerModule("server/blocks.ts");
  const dispatchMod = loadServerModule("server/dispatch.ts");

  const rpcs = new Map();
  const serverCtx = {
    handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }),
    addHook: () => () => {},
  };
  const blocks = blocksMod.registerBlocks(serverCtx, { storePath: join(dir, "blocks.json") });

  let failPolicyReadOnProvision = false;
  let policyCalls = 0;
  const routing = {
    getAllTags: async () => new Map(),
    getPolicy: async () => {
      policyCalls++;
      // Succeed on initial checkExplicitHostPolicy (call 1), then simulate unreadable routing.json on provisioning lookup (call 2+).
      if (failPolicyReadOnProvision && policyCalls >= 2) {
        throw new Error("corrupt routing.json");
      }
      return { version: 2, defaults: { maxConcurrent: 2 }, hostsByServerId: {} };
    },
    plan: async () => { throw new Error("not used"); },
  };
  dispatchMod.registerDispatch(serverCtx, blocks, routing, {
    storePath: join(dir, "receipts.json"),
  });

  const call = async (name, input, paseo) => {
    const rpc = rpcs.get(name);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo }));
  };

  let createErr = null;
  const remoteApi = {
    hosts: { list: async () => ({ self: { serverId: "srv_old", label: "Old" }, hosts: [] }) },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }],
      }),
    },
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      create: async () => {
        if (createErr) throw createErr;
        throw new Error("unexpected");
      },
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    dispose: async () => {},
  };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP" },
        hosts: [{ serverId: "srv_old", label: "Old", status: "online", enabled: true }],
      }),
      client: async () => remoteApi,
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  // 1. Zod v3 discriminated-union error (no "managed_directory" keyword) must return PROJECTLESS_UNSUPPORTED & delete pending receipt.
  createErr = new Error("Invalid discriminator value. Expected 'worktree' | 'directory'");
  const z3 = await call("mesh.dispatch", {
    targetServerId: "srv_old",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-t03-z3",
    prompt: "Check Zod v3 rejection",
  }, paseo);
  assert.equal(z3.ok, false);
  assert.equal(z3.errorCode, "PROJECTLESS_UNSUPPORTED");
  const z3Status = await call("mesh.task-status", { idempotencyKey: "k-t03-z3" }, paseo);
  assert.equal(z3Status.ok, false);
  assert.equal(z3Status.errorCode, "RECEIPT_NOT_FOUND");

  // 2. Zod v4 enum/option error must also return PROJECTLESS_UNSUPPORTED & delete pending receipt.
  createErr = new Error('Invalid option: expected one of "worktree"|"directory" at source.kind');
  const z4 = await call("mesh.dispatch", {
    targetServerId: "srv_old",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-t03-z4",
    prompt: "Check Zod v4 rejection",
  }, paseo);
  assert.equal(z4.ok, false);
  assert.equal(z4.errorCode, "PROJECTLESS_UNSUPPORTED");

  // 3. Transient timeout error must NOT be misclassified as PROJECTLESS_UNSUPPORTED (remains DISPATCH_OUTCOME_UNKNOWN).
  createErr = new Error("Remote call timed out");
  const timeoutRes = await call("mesh.dispatch", {
    targetServerId: "srv_old",
    workspaceMode: "ephemeral",
    idempotencyKey: "k-t03-timeout",
    prompt: "Timeout stays unknown",
  }, paseo);
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.errorCode, "DISPATCH_OUTCOME_UNKNOWN");

  // 4. Corrupt/unreadable routing.json during provisioned dispatch must fail closed with DISPATCH_CONFIG_INVALID.
  failPolicyReadOnProvision = true;
  policyCalls = 0;
  const corruptRes = await call("mesh.dispatch", {
    targetServerId: "srv_old",
    project: "demo-app",
    provisionRepo: "bundle",
    idempotencyKey: "k-t03-corrupt",
    prompt: "Must fail closed on corrupt routing policy",
  }, paseo);
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.errorCode, "DISPATCH_CONFIG_INVALID");
});
