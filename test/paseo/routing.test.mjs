import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { act } from "react";
import * as core from "@agentmesh/core";
import { clientHost, press, props, visible } from "./client-host.mjs";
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

test("0.5.0 routing store upgrades v1->v2 losslessly, preserves legacy dir, and mesh_plan_task plans read-only with live load & identity checks", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-routing-v5-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  // Seed legacy canary under ~/.paseo/plugins/agentmesh/ AND a 0.4.0 v1 routing.json under agentmesh-v2/
  const legacyDir = join(home, "plugins", "agentmesh");
  const v2Dir = join(home, "plugins", "agentmesh-v2");
  await mkdir(legacyDir, { recursive: true });
  await mkdir(v2Dir, { recursive: true });
  const legacyFile = join(legacyDir, "mesh.json");
  await writeFile(legacyFile, JSON.stringify({ legacy: true, token: "keep-untouched" }));
  await writeFile(join(v2Dir, "routing.json"), JSON.stringify({
    version: 1,
    tagsByServerId: { srv_maca: ["xcode", "mac"] },
  }));

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  let wsCreateCalls = 0;
  let agentCreateCalls = 0;
  let winIdentityOverride = "srv_win";
  let macaAgents = [{ agent: { id: "a1", status: "running" } }];
  let macaHasMore = false;
  let winAgents = [
    { agent: { id: "w1", status: "running" } },
    { agent: { id: "w2", status: "idle", attentionReason: "permission" } },
    { agent: { id: "w3", status: "running" } },
  ];

  const remoteMaca = {
    hosts: { list: async () => ({ self: { serverId: "srv_maca", label: "mac-a" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }] }) },
    projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/Users/dev/repos/agentmesh", projectKind: "git" }] }) },
    agents: {
      list: async () => ({ entries: macaAgents, pageInfo: { hasMore: macaHasMore } }),
      create: async () => { agentCreateCalls++; return { id: "nope" }; },
    },
    workspaces: { create: async () => { wsCreateCalls++; return { id: "nope" }; } },
    dispose: async () => {},
  };

  const remoteWin = {
    hosts: { list: async () => ({ self: { serverId: winIdentityOverride, label: "X-TOOL-8966" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }] }) },
    projects: { list: async () => ({ projects: [{ projectId: "prj_am_w", projectDisplayName: "agentmesh", projectRootPath: "C:\\repo\\agentmesh", projectKind: "git" }] }) },
    agents: {
      list: async () => ({ entries: winAgents, pageInfo: { hasMore: false } }),
      create: async () => { agentCreateCalls++; return { id: "nope" }; },
    },
    workspaces: { create: async () => { wsCreateCalls++; return { id: "nope" }; } },
    dispose: async () => {},
  };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "My MacBook Pro" },
        hosts: [
          { serverId: "srv_maca", label: "mac-a", status: "online", enabled: true, targetDescription: "relay://secret-token@relay.paseo.sh/1" },
          { serverId: "srv_win", label: "X-TOOL-8966", status: "online", enabled: true, targetDescription: "ws://100.92.10.20:6767?token=CANARY_SECRET" },
        ],
      }),
      client: async id => {
        if (id === "srv_maca") return remoteMaca;
        if (id === "srv_win") return remoteWin;
        throw new Error("unknown host");
      },
    },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }] }) },
    projects: { list: async () => ({ projects: [{ projectId: "prj_am_s", projectDisplayName: "agentmesh", projectRootPath: "/Users/yang/repos/agentmesh", projectKind: "git" }] }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      create: async () => { agentCreateCalls++; return { id: "nope" }; },
    },
    workspaces: { create: async () => { wsCreateCalls++; return { id: "nope" }; } },
  };

  // AC-4.1: v1 routing.json lifts losslessly via mesh.routing-policy(get)
  const initial = await srv.call("mesh.routing-policy", { action: "get" }, paseo);
  assert.equal(initial.trustBoundary, "coordinator-local-policy");
  assert.deepEqual(initial.policy.hostsByServerId.srv_maca?.tags, ["xcode", "mac"]);

  // Set explicit remote OS/arch/maxConcurrent, then verify mesh.node-tags preserves those fields
  await srv.call("mesh.routing-policy", {
    action: "setHost",
    serverId: "srv_maca",
    patch: { role: "worker", os: "darwin", arch: "arm64", maxConcurrent: 3 },
  }, paseo);
  await srv.call("mesh.routing-policy", {
    action: "setHost",
    serverId: "srv_win",
    patch: { role: "worker", os: "win32", arch: "x64", maxConcurrent: 3 },
  }, paseo);
  await srv.call("mesh.node-tags", { serverId: "srv_maca", tags: ["xcode", "build"] }, paseo);
  const afterTags = await srv.call("mesh.routing-policy", { action: "get" }, paseo);
  assert.equal(afterTags.policy.hostsByServerId.srv_maca?.os, "darwin");
  assert.equal(afterTags.policy.hostsByServerId.srv_maca?.maxConcurrent, 3);
  assert.deepEqual(afterTags.policy.hostsByServerId.srv_maca?.tags, ["xcode", "build"]);

  // AC-4.4 & tool injection: mesh_plan_task is injected by agent.open.before
  const hook = srv.hooks.get("agent.open.before");
  assert.ok(hook);
  const launched = await hook({
    request: {
      purpose: "chat",
      provider: "codex",
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true },
      tools: [],
      appendSystemPrompt: [],
    },
  });
  const planTool = launched.tools.find(tool => tool.name === "mesh_plan_task");
  assert.ok(planTool, "mesh_plan_task must be injected");

  // AC-2.3: win has 2 running + 1 waiting_permission = 3/3 (AT_CAPACITY); mac-a (1/3) wins over idle self (offload bias)
  const toolRes = await planTool.execute({ project: "agentmesh" }, { paseo });
  assert.equal(toolRes.isError, false);
  assert.equal(toolRes.structuredContent.action, "dispatch");
  assert.equal(toolRes.structuredContent.selectedServerId, "srv_maca");
  const winEval = toolRes.structuredContent.candidates.find(c => c.serverId === "srv_win");
  assert.ok(winEval.disqualifications.includes("AT_CAPACITY"));

  // AC-4.3: zero secret leakage
  const serializedOut = JSON.stringify(toolRes);
  assert.ok(!serializedOut.includes("CANARY_SECRET"));
  assert.ok(!serializedOut.includes("secret-token"));
  assert.ok(!serializedOut.includes("100.92.10.20"));

  // AC-2.4: hasMore: true on mac-a fails closed with LOAD_UNAVAILABLE -> falls back to self (srv_mbp)
  macaHasMore = true;
  const hasMorePlan = await srv.call("mesh.plan-route", { project: "agentmesh" }, paseo);
  assert.equal(hasMorePlan.action, "dispatch");
  assert.equal(hasMorePlan.selectedServerId, "srv_mbp");
  assert.equal(hasMorePlan.isSelf, true);
  assert.ok(hasMorePlan.candidates.find(c => c.serverId === "srv_maca")?.disqualifications.includes("LOAD_UNAVAILABLE"));
  macaHasMore = false;

  // Identity mismatch on remote host fails closed with NODE_IDENTITY_MISMATCH
  winIdentityOverride = "srv_imposter";
  const mismatchPlan = await srv.call("mesh.plan-route", { project: "agentmesh", targetServerId: "srv_win" }, paseo);
  assert.equal(mismatchPlan.action, "blocked");
  assert.equal(mismatchPlan.reasonCode, "EXPLICIT_TARGET_UNAVAILABLE");
  assert.ok(mismatchPlan.candidates.find(c => c.serverId === "srv_win")?.disqualifications.includes("NODE_IDENTITY_MISMATCH"));

  // AC-4.4: Read-only guarantee — zero workspace/agent creations and no receipts written
  assert.equal(wsCreateCalls, 0);
  assert.equal(agentCreateCalls, 0);
  await assert.rejects(() => stat(join(v2Dir, "dispatch-receipts-v3.json")));

  // AC-4.2: Legacy directory untouched
  assert.deepEqual(JSON.parse(await readFile(legacyFile, "utf8")), { legacy: true, token: "keep-untouched" });
});

test("0.5.0 lean UI: Machine Inspector Config tab edits Host routing policy and QuickDispatchModal shows Recommend + Why?", async t => {
  let policyState = {
    version: 2,
    defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true },
    hostsByServerId: {
      srv_maca: { role: "worker", os: "darwin", arch: "arm64", maxConcurrent: 3, drain: false, tags: ["xcode"] },
    },
    projectAffinity: {},
  };
  const policyWrites = [];
  const dispatchCalls = [];

  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: {
          serverId: "srv_mbp",
          name: "My MacBook Pro",
          status: "online",
          enabled: true,
          linkKind: "self",
          capabilities: {
            os: "darwin",
            arch: "arm64",
            providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: ["edit"] }],
            projectCount: 1,
            projects: [{ projectId: "prj_am", name: "agentmesh", rootPath: "/Users/yang/repos/agentmesh", kind: "git" }],
            observedAt: Date.now(),
          },
        },
        nodes: [
          {
            serverId: "srv_mbp",
            name: "My MacBook Pro",
            status: "online",
            enabled: true,
            linkKind: "self",
            capabilities: {
              os: "darwin",
              arch: "arm64",
              providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: ["edit"] }],
              projectCount: 1,
              projects: [{ projectId: "prj_am", name: "agentmesh", rootPath: "/Users/yang/repos/agentmesh", kind: "git" }],
              observedAt: Date.now(),
            },
          },
          {
            serverId: "srv_maca",
            name: "mac-a",
            status: "online",
            enabled: true,
            linkKind: "daemon-linked",
            routeKind: "relay",
            tags: ["xcode"],
            capabilities: {
              providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: ["edit"] }],
              projectCount: 1,
              projects: [{ projectId: "prj_am_m", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh", kind: "git" }],
              observedAt: Date.now(),
            },
          },
        ],
        observations: [
          { sourceServerId: "srv_mbp", observedVia: "daemon", links: [{ targetServerId: "srv_maca", label: "mac-a", status: "online", enabled: true, routeKind: "relay" }] },
          { sourceServerId: "srv_maca", observedVia: "daemon", links: [{ targetServerId: "srv_mbp", label: "My MacBook Pro", status: "online", enabled: true, routeKind: "relay" }] },
        ],
        edges: [
          { from: "srv_mbp", to: "srv_maca", status: "online", routeKind: "relay", observedVia: "daemon" },
          { from: "srv_maca", to: "srv_mbp", status: "online", routeKind: "relay", observedVia: "daemon" },
        ],
        topology: {
          verdict: "two-node-link",
          vertices: ["srv_mbp", "srv_maca"],
          fullMesh: true,
          survivesAnySingleLoss: true,
          singlePointsOfFailure: [],
          missingLinks: [],
          asymmetricLinks: [],
          inactiveLinks: [],
          unverifiedSources: [],
          appOnlyNodes: [],
          relayEdgeCount: 2,
        },
      };
    }
    if (name === "mesh.routing-policy") {
      if (input.action === "setHost") {
        policyWrites.push(input);
        policyState = {
          ...policyState,
          hostsByServerId: {
            ...policyState.hostsByServerId,
            [input.serverId]: {
              ...policyState.hostsByServerId[input.serverId],
              ...input.patch,
            },
          },
        };
      }
      return { trustBoundary: "coordinator-local-policy", policy: policyState };
    }
    if (name === "mesh.repos") {
      return {
        trustBoundary: "host-level-guardrail",
        mode: "default-allow-denylist",
        projects: [
          { serverId: "srv_mbp", hostName: "My MacBook Pro", projectId: "prj_am", name: "agentmesh", rootPath: "/Users/yang/repos/agentmesh", kind: "git", blocked: false },
          { serverId: "srv_maca", hostName: "mac-a", projectId: "prj_am_m", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh", kind: "git", blocked: false },
        ],
        blocked: [],
      };
    }
    if (name === "mesh.plan-route") {
      return {
        action: "dispatch",
        selectedServerId: "srv_maca",
        selectedHostName: "mac-a",
        isSelf: false,
        resolvedProject: { projectId: "prj_am_m", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh", kind: "git" },
        matchedRules: ["Offload bias (keep coordinator free)", "Load 1/3"],
        trustBoundary: "coordinator-local-policy",
        candidates: [
          {
            serverId: "srv_maca",
            hostName: "mac-a",
            eligible: true,
            disqualifications: [],
            effectiveRole: "worker",
            effectiveOs: "darwin",
            effectiveArch: "arm64",
            routeKind: "relay",
            activeCount: 1,
            maxConcurrent: 3,
            utilizationRatio: 1 / 3,
            preferredTagMatches: 0,
          },
          {
            serverId: "srv_mbp",
            hostName: "My MacBook Pro",
            eligible: true,
            disqualifications: [],
            effectiveRole: "coordinator",
            effectiveOs: "darwin",
            effectiveArch: "arm64",
            activeCount: 0,
            maxConcurrent: 2,
            utilizationRatio: 0,
            preferredTagMatches: 0,
          },
        ],
      };
    }
    if (name === "mesh.dispatch") {
      dispatchCalls.push(input);
      return {
        ok: true,
        reused: false,
        trustBoundary: "host-level-guardrail",
        receipt: {
          targetServerId: input.targetServerId === "auto" ? "srv_maca" : input.targetServerId,
          ...(input.targetServerId === "auto" ? { selectionMode: "auto" } : {}),
          project: input.project,
          taskId: "t1",
          attemptId: "a1",
          idempotencyKey: "disp-test",
          normalizedConfigDigest: "a".repeat(64),
          status: "confirmed",
          workspaceId: "ws1",
          agentId: "ag1",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }
    if (name === "mesh.inspect-host") {
      return {
        ok: true,
        serverId: input.serverId,
        observedAt: Date.now(),
        agents: [],
        agentsTotal: 0,
        agentsHasMore: false,
        workspaces: [],
        workspacesTotal: 0,
        workspacesHasMore: false,
      };
    }
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    throw new Error(`unexpected rpc ${name}`);
  });

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); await flush(); });

  // Open mac-a Machine Inspector -> Config tab
  await press(view, "Mesh node mac-a");
  await act(async () => { await flush(); await flush(); });
  await press(view, "Inspector tab Config");
  const configText = visible(view);
  assert.match(configText, /Host routing policy/);
  assert.match(configText, /Coordinator-local/);
  assert.equal(/Pin project affinity/.test(configText), false, "Per-project affinity toggle is omitted in lean 0.5.0 UI");

  await press(view, "Set OS Windows");
  await act(async () => { await flush(); await flush(); });
  await press(view, "Increase max concurrent");
  await act(async () => { await flush(); await flush(); });
  await press(view, "Drain host");
  await act(async () => { await flush(); await flush(); });
  assert.equal(policyWrites.length, 3);
  assert.deepEqual(policyWrites[0].patch, { os: "win32" });
  assert.deepEqual(policyWrites[1].patch, { maxConcurrent: 4 });
  assert.deepEqual(policyWrites[2].patch, { drain: true });

  // Open QuickDispatchModal without host pin -> defaults to ✦ Recommend + 1-line verdict + collapsible Why?
  await press(view, "Quick Dispatch");
  await act(async () => { await flush(); await flush(); });
  const modalText = visible(view);
  assert.match(modalText, /✦ Recommend/);
  assert.match(modalText, /Recommended: mac-a/);
  assert.match(modalText, /Why\?/);
  assert.equal(/Execution hint/.test(modalText), false, "Manual constraint inputs omitted in lean modal");

  await press(view, "Show route explanation");
  assert.match(visible(view), /selected/);

  const promptInput = view.root.find(node => node.props?.accessibilityLabel === "Task prompt");
  await act(async () => { promptInput.props.onChangeText("Run tests on worker"); });
  await press(view, "Send dispatch");
  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0].targetServerId, "auto");
  assert.equal(dispatchCalls[0].project, "agentmesh");
  assert.match(visible(view), /Dispatched to mac-a/);
});

test("0.5.1 automatic dispatch: serialized fan-out, live load TOCTOU re-check, fail-closed errors, and auto idempotency/reconciliation", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-auto-v51-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  let wsSeq = 0;
  const createdOn = [];
  let macaAgents = [];
  let winAgents = [];
  let macaAgentsCalls = 0;
  let injectExternalOnRecheck = false;
  let injectHasMoreOnRecheck = false;
  let failAgentCreate = false;

  function makeRemote(serverId, label, rootPath, getAgents, onAddAgent) {
    return {
      hosts: { list: async () => ({ self: { serverId, label }, hosts: [] }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }],
        }),
      },
      projects: {
        list: async () => ({
          projects: [{ projectId: `prj_${serverId}`, projectDisplayName: "agentmesh", projectRootPath: rootPath, projectKind: "git" }],
        }),
      },
      agents: {
        list: async () => {
          if (serverId === "srv_maca") {
            macaAgentsCalls++;
            // Every odd call is planRoute(); the immediately following even call is dispatch()'s Step 6d re-check.
            if (injectHasMoreOnRecheck && macaAgentsCalls % 2 === 0) {
              return { entries: getAgents(), pageInfo: { hasMore: true } };
            }
            if (injectExternalOnRecheck && macaAgentsCalls % 2 === 0) {
              return {
                entries: [...getAgents(), { agent: { id: "ext_perm", status: "idle", attentionReason: "permission" } }],
                pageInfo: { hasMore: false },
              };
            }
          }
          return { entries: getAgents(), pageInfo: { hasMore: false } };
        },
        ref: id => ({
          id,
          refresh: async () => ({ agent: { id, status: "idle", requiresAttention: false } }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
      workspaces: {
        create: async () => {
          wsSeq++;
          const wsId = `ws_${serverId}_${wsSeq}`;
          createdOn.push(serverId);
          return {
            id: wsId,
            directory: `${rootPath}/wt_${wsSeq}`,
            agents: {
              create: async opts => {
                if (failAgentCreate) throw new Error("dropped reply");
                const agId = `ag_${serverId}_${wsSeq}`;
                onAddAgent({ agent: { id: agId, status: "running", labels: opts.labels } });
                return { id: agId };
              },
            },
          };
        },
      },
      dispose: async () => {},
    };
  }

  const remoteMaca = makeRemote("srv_maca", "mac-a", "/Users/dev/repos/agentmesh", () => macaAgents, a => { macaAgents.push(a); });
  const remoteWin = makeRemote("srv_win", "X-TOOL-8966", "C:\\repo\\agentmesh", () => winAgents, a => { winAgents.push(a); });

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "My MacBook Pro" },
        hosts: [
          { serverId: "srv_maca", label: "mac-a", status: "online", enabled: true, targetDescription: "relay://relay.paseo.sh/1" },
          { serverId: "srv_win", label: "X-TOOL-8966", status: "online", enabled: true, targetDescription: "relay://relay.paseo.sh/2" },
        ],
      }),
      client: async id => {
        if (id === "srv_maca") return remoteMaca;
        if (id === "srv_win") return remoteWin;
        throw new Error("unknown host");
      },
    },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }],
      }),
    },
    projects: {
      list: async () => ({
        projects: [{ projectId: "prj_mbp", projectDisplayName: "agentmesh", projectRootPath: "/Users/yang/repos/agentmesh", projectKind: "git" }],
      }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    workspaces: { create: async () => { throw new Error("self workspace should not be created"); } },
  };

  // Configure maxConcurrent: 1 on both remote workers and 0 on self so fan-out saturates cleanly.
  await srv.call("mesh.routing-policy", { action: "setHost", serverId: "srv_mbp", patch: { role: "coordinator", maxConcurrent: 0 } }, paseo);
  await srv.call("mesh.routing-policy", { action: "setHost", serverId: "srv_maca", patch: { role: "worker", os: "darwin", arch: "arm64", maxConcurrent: 1 } }, paseo);
  await srv.call("mesh.routing-policy", { action: "setHost", serverId: "srv_win", patch: { role: "worker", os: "win32", arch: "x64", maxConcurrent: 1 } }, paseo);

  // AC-1.1 & AC-1.2: invalid input combos rejected fail-closed with zero remote calls
  const badCwd = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "x", cwd: "/tmp/x" }, paseo);
  assert.equal(badCwd.ok, false);
  assert.equal(badCwd.errorCode, "DISPATCH_CONFIG_INVALID");
  const badExplicitRouting = await srv.call("mesh.dispatch", { targetServerId: "srv_maca", project: "agentmesh", prompt: "x", routing: { requiredOs: "darwin" } }, paseo);
  assert.equal(badExplicitRouting.ok, false);
  assert.equal(badExplicitRouting.errorCode, "DISPATCH_CONFIG_INVALID");
  assert.equal(createdOn.length, 0);

  // AC-2.5: stay_in_session & blocked verdicts stop fail-closed with zero side effects
  const stayRes = await srv.call("mesh.dispatch", {
    targetServerId: "auto",
    project: "agentmesh",
    prompt: "Edit local file",
    routing: { requiresLocalState: true },
  }, paseo);
  assert.equal(stayRes.ok, false);
  assert.equal(stayRes.errorCode, "ROUTE_STAY_IN_SESSION");
  const conflictRes = await srv.call("mesh.dispatch", {
    targetServerId: "auto",
    project: "agentmesh",
    prompt: "Build on Windows with local state",
    routing: { requiresLocalState: true, requiredOs: "win32" },
  }, paseo);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.errorCode, "ROUTE_BLOCKED");
  assert.equal(createdOn.length, 0);

  // AC-2.3: external permission-waiting agent appearing between planRoute() and Step 6d re-check -> ROUTE_CAPACITY_CHANGED
  macaAgentsCalls = 0;
  injectExternalOnRecheck = true;
  const toctouRes = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "TOCTOU check" }, paseo);
  assert.equal(toctouRes.ok, false);
  assert.equal(toctouRes.errorCode, "ROUTE_CAPACITY_CHANGED");
  assert.equal(createdOn.length, 0);
  injectExternalOnRecheck = false;

  // AC-2.4: hasMore: true on Step 6d re-check -> ROUTE_LOAD_UNAVAILABLE
  macaAgentsCalls = 0;
  injectHasMoreOnRecheck = true;
  const hasMoreRes = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "hasMore check" }, paseo);
  assert.equal(hasMoreRes.ok, false);
  assert.equal(hasMoreRes.errorCode, "ROUTE_LOAD_UNAVAILABLE");
  assert.equal(createdOn.length, 0);
  injectHasMoreOnRecheck = false;

  // AC-2.1 & AC-2.2: Concurrent fan-out of 2 auto dispatches serializes cleanly -> #1 on srv_maca, #2 on srv_win, #3 ROUTE_BLOCKED
  const [d1, d2, d3] = await Promise.all([
    srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Task 1", idempotencyKey: "k-fan-1" }, paseo),
    srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Task 2", idempotencyKey: "k-fan-2" }, paseo),
    srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Task 3", idempotencyKey: "k-fan-3" }, paseo),
  ]);
  assert.equal(d1.ok, true);
  assert.equal(d1.receipt.targetServerId, "srv_maca");
  assert.equal(d1.receipt.selectionMode, "auto");
  assert.equal(d1.routeSummary?.selectionMode, "auto");
  assert.equal(d2.ok, true);
  assert.equal(d2.receipt.targetServerId, "srv_win");
  assert.equal(d2.receipt.selectionMode, "auto");
  assert.equal(d3.ok, false);
  assert.equal(d3.errorCode, "ROUTE_BLOCKED");
  assert.deepEqual(createdOn, ["srv_maca", "srv_win"]);

  // AC-3.1: Retry k-fan-1 with targetServerId: "auto" while all hosts are full -> reuses confirmed receipt (never re-routes!)
  const retry1 = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Task 1", idempotencyKey: "k-fan-1" }, paseo);
  assert.equal(retry1.ok, true);
  assert.equal(retry1.reused, true);
  assert.equal(retry1.receipt.targetServerId, "srv_maca");
  assert.equal(createdOn.length, 2);

  // AC-3.3: Conflict when changing prompt or switching to explicit serverId on k-fan-1
  const conflictMode = await srv.call("mesh.dispatch", { targetServerId: "srv_maca", project: "agentmesh", prompt: "Task 1", idempotencyKey: "k-fan-1" }, paseo);
  assert.equal(conflictMode.ok, false);
  assert.equal(conflictMode.errorCode, "DISPATCH_CONFLICT");

  // AC-3.2: Dropped agent creation holds DISPATCH_OUTCOME_UNKNOWN bound to concrete winner and reconciles via mesh.task-status
  macaAgents = [];
  failAgentCreate = true;
  const dropped = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Dropped", idempotencyKey: "k-drop" }, paseo);
  assert.equal(dropped.ok, false);
  assert.equal(dropped.errorCode, "DISPATCH_OUTCOME_UNKNOWN");
  assert.equal(dropped.receipt?.targetServerId, "srv_maca");
  assert.equal(dropped.receipt?.selectionMode, "auto");
  failAgentCreate = false;

  const heldRetry = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Dropped", idempotencyKey: "k-drop" }, paseo);
  assert.equal(heldRetry.ok, false);
  assert.equal(heldRetry.errorCode, "DISPATCH_OUTCOME_UNKNOWN");

  const reconciled = await srv.call("mesh.task-status", { idempotencyKey: "k-drop" }, paseo);
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.targetServerId, "srv_maca");
  assert.equal(reconciled.state, "not_started");
  assert.equal(reconciled.safeToRedistribute, true);

  // AC-1.3: Corrupt routing.json fails closed with DISPATCH_CONFIG_INVALID (never falls back to default/allow)
  await writeFile(join(home, "plugins", "agentmesh-v2", "routing.json"), "{not-valid-json");
  const corruptRes = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Corrupt config" }, paseo);
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.errorCode, "DISPATCH_CONFIG_INVALID");
});

test("Ticket 04: routing load counts idle agents with non-empty pendingPermissions toward AT_CAPACITY", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t04-route-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP" },
        hosts: [{ serverId: "srv_maca", label: "mac-a", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "srv_maca", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/repo/am", projectKind: "git" }] }) },
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "ag_perm", status: "idle", pendingPermissions: [{ id: "p1" }] } }],
            pageInfo: { hasMore: false },
          }),
        },
        dispose: async () => {},
      }),
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  await srv.call("mesh.routing-policy", { action: "setHost", serverId: "srv_maca", patch: { role: "worker", maxConcurrent: 1 } }, paseo);
  const plan = await srv.call("mesh.plan-route", { project: "agentmesh" }, paseo);
  const maca = plan.candidates.find(c => c.serverId === "srv_maca");
  assert.ok(maca?.disqualifications.includes("AT_CAPACITY"));
  assert.equal(maca?.activeCount, 1);
});

test("Ticket 06: auto-dispatch returns NODE_OFFLINE on host directory failure and malformed agents.list fails closed with LOAD_UNAVAILABLE", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t06-route-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  let dirThrows = false;
  const paseo = {
    hosts: {
      list: async () => {
        if (dirThrows) throw new Error("local daemon directory offline");
        return {
          self: { serverId: "srv_mbp", label: "MBP" },
          hosts: [{ serverId: "srv_maca", label: "mac-a", status: "online", enabled: true }],
        };
      },
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "srv_maca", label: "mac-a" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/repo/am", projectKind: "git" }] }) },
        agents: {
          list: async () => ({ entries: null, pageInfo: { hasMore: false } }),
        },
        dispose: async () => {},
      }),
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  // Malformed agents.list() entries: null must yield LOAD_UNAVAILABLE (never activeCount: 0).
  const plan = await srv.call("mesh.plan-route", { project: "agentmesh" }, paseo);
  const maca = plan.candidates.find(c => c.serverId === "srv_maca");
  assert.ok(maca?.disqualifications.includes("LOAD_UNAVAILABLE"));

  // Local directory failure during auto-dispatch returns NODE_OFFLINE (not ROUTE_BLOCKED).
  dirThrows = true;
  const autoFail = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Test" }, paseo);
  assert.equal(autoFail.ok, false);
  assert.equal(autoFail.errorCode, "NODE_OFFLINE");
});

test("Ticket 09: planning opens at most one verified client handle per peer and auto-dispatch opens two on winner, one on non-winner", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t09-route-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  const opened = { srv_maca: 0, srv_win: 0 };
  const disposed = { srv_maca: 0, srv_win: 0 };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP" },
        hosts: [
          { serverId: "srv_maca", label: "mac-a", status: "online", enabled: true },
          { serverId: "srv_win", label: "win", status: "online", enabled: true },
        ],
      }),
      client: async id => {
        opened[id]++;
        return {
          hosts: { list: async () => ({ self: { serverId: id, label: id }, hosts: [] }) },
          providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
          projects: { list: async () => ({ projects: [{ projectId: `prj_${id}`, projectDisplayName: "agentmesh", projectRootPath: `/repo/${id}`, projectKind: "git" }] }) },
          agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
          workspaces: { create: async () => ({ id: `ws_${id}`, directory: `/wt/${id}`, agents: { create: async () => ({ id: `ag_${id}` }) } }) },
          dispose: async () => { disposed[id]++; },
        };
      },
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  const plan = await srv.call("mesh.plan-route", { project: "agentmesh" }, paseo);
  assert.equal(plan.action, "dispatch");
  assert.equal(plan.selectedServerId, "srv_maca");
  assert.equal(opened.srv_maca, 1);
  assert.equal(opened.srv_win, 1);
  assert.equal(disposed.srv_maca, 1);
  assert.equal(disposed.srv_win, 1);

  opened.srv_maca = 0;
  opened.srv_win = 0;
  disposed.srv_maca = 0;
  disposed.srv_win = 0;
  const auto = await srv.call("mesh.dispatch", { targetServerId: "auto", project: "agentmesh", prompt: "Single handle check" }, paseo);
  assert.equal(auto.ok, true);
  assert.equal(auto.receipt.targetServerId, "srv_maca");
  assert.equal(opened.srv_maca, 2); // 1 during planning + 1 serialized pre-write re-check & create
  assert.equal(opened.srv_win, 1);  // 1 during planning only
  assert.equal(disposed.srv_maca, 2);
  assert.equal(disposed.srv_win, 1);
});

test("Ticket 10: QuickDispatchModal disables blocked submits, reuses stable idempotencyKey across retries, disambiguates same-name projects, and expands past 12", async t => {
  const dispatchCalls = [];
  const planCalls = [];
  let planMode = "blocked";
  let throwNextDispatch = true;

  const projects = [
    { serverId: "srv_maca", hostName: "mac-a", projectId: "prj_notes_a", name: "notes", rootPath: "/Users/dev/a/notes", kind: "non_git", blocked: false },
    { serverId: "srv_maca", hostName: "mac-a", projectId: "prj_notes_b", name: "notes", rootPath: "/Users/dev/b/notes", kind: "non_git", blocked: false },
    ...Array.from({ length: 13 }, (_, idx) => ({
      serverId: "srv_maca",
      hostName: "mac-a",
      projectId: `prj_extra_${idx + 3}`,
      name: `proj-${String(idx + 3).padStart(2, "0")}`,
      rootPath: `/Users/dev/repos/proj-${idx + 3}`,
      kind: "git",
      blocked: false,
    })),
  ];

  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: {
          serverId: "srv_mbp",
          name: "MBP",
          status: "online",
          enabled: true,
          linkKind: "self",
          capabilities: { os: "darwin", arch: "arm64", providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }], projectCount: 0, projects: [], observedAt: Date.now() },
        },
        nodes: [
          {
            serverId: "srv_mbp",
            name: "MBP",
            status: "online",
            enabled: true,
            linkKind: "self",
            capabilities: { os: "darwin", arch: "arm64", providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }], projectCount: 0, projects: [], observedAt: Date.now() },
          },
          {
            serverId: "srv_maca",
            name: "mac-a",
            status: "online",
            enabled: true,
            linkKind: "daemon-linked",
            routeKind: "tailscale",
            capabilities: { providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }], projectCount: projects.length, projects: projects.map(p => ({ projectId: p.projectId, name: p.name, rootPath: p.rootPath, kind: p.kind })), observedAt: Date.now() },
          },
        ],
        observations: [],
        edges: [],
        topology: {
          verdict: "two-node-link",
          vertices: ["srv_mbp", "srv_maca"],
          fullMesh: true,
          survivesAnySingleLoss: true,
          singlePointsOfFailure: [],
          missingLinks: [],
          asymmetricLinks: [],
          inactiveLinks: [],
          unverifiedSources: [],
          appOnlyNodes: [],
          relayEdgeCount: 0,
        },
      };
    }
    if (name === "mesh.routing-policy") {
      return {
        trustBoundary: "coordinator-local-policy",
        policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: {}, projectAffinity: {} },
      };
    }
    if (name === "mesh.repos") {
      return { trustBoundary: "host-level-guardrail", mode: "default-allow-denylist", projects, blocked: [] };
    }
    if (name === "mesh.plan-route") {
      planCalls.push(input);
      if (planMode === "blocked") {
        return {
          action: "blocked",
          reasonCode: "EXPLICIT_TARGET_UNAVAILABLE",
          reason: "Target host is draining.",
          trustBoundary: "coordinator-local-policy",
          candidates: [],
        };
      }
      return {
        action: "dispatch",
        selectedServerId: "srv_maca",
        selectedHostName: "mac-a",
        isSelf: false,
        resolvedProject: { projectId: "prj_notes_b", name: "notes", rootPath: "/Users/dev/b/notes", kind: "non_git" },
        matchedRules: ["Explicit target pin", "Load 0/3"],
        trustBoundary: "coordinator-local-policy",
        candidates: [],
      };
    }
    if (name === "mesh.dispatch") {
      dispatchCalls.push(input);
      if (throwNextDispatch) {
        throwNextDispatch = false;
        throw new Error("timeout");
      }
      return {
        ok: true,
        reused: false,
        trustBoundary: "host-level-guardrail",
        receipt: {
          targetServerId: "srv_maca",
          project: input.project,
          taskId: input.idempotencyKey ?? "t1",
          attemptId: "a1",
          idempotencyKey: input.idempotencyKey ?? "disp-1",
          normalizedConfigDigest: "a".repeat(64),
          status: "confirmed",
          workspaceId: "ws1",
          agentId: "ag1",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }
    if (name === "mesh.inspect-host") {
      return { ok: true, serverId: input.serverId, observedAt: Date.now(), agents: [], agentsTotal: 0, agentsHasMore: false, workspaces: [], workspacesTotal: 0, workspacesHasMore: false };
    }
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    throw new Error(`unexpected rpc ${name}`);
  });

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); await flush(); });

  await press(view, "Quick Dispatch");
  await act(async () => { await flush(); await flush(); });
  await press(view, "Dispatch host mac-a");
  await act(async () => { await flush(); await flush(); });

  // Duplicate names are disambiguated with parent folder and Show all (15) expands past 12 projects.
  const modalText = visible(view);
  assert.match(modalText, /notes \(a\)/);
  assert.match(modalText, /notes \(b\)/);
  assert.match(modalText, /Show all \(15\)/);

  // When plan returns blocked, Send dispatch is disabled and does not call mesh.dispatch.
  const promptInput = view.root.find(node => node.props?.accessibilityLabel === "Task prompt");
  await act(async () => { promptInput.props.onChangeText("Try blocked"); });
  const sendBtnBlocked = view.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === "Send dispatch");
  assert.equal(sendBtnBlocked?.props.disabled, true);
  await act(async () => { sendBtnBlocked?.props.onPress?.(); await flush(); });
  assert.equal(dispatchCalls.length, 0);

  // Expand past 12, pick proj-15, then pick notes (b), switch plan to dispatch -> retry reuses exact idempotencyKey.
  planMode = "dispatch";
  await press(view, "Show all projects");
  await act(async () => { await flush(); });
  assert.match(visible(view), /proj-15/);
  await press(view, "Dispatch project notes (b)");
  await act(async () => { await flush(); await flush(); });

  assert.equal(planCalls.at(-1)?.project, "prj_notes_b");
  await press(view, "Send dispatch");
  await act(async () => { await flush(); });
  await press(view, "Send dispatch");
  await act(async () => { await flush(); });
  assert.equal(dispatchCalls.length, 2);
  assert.equal(dispatchCalls[0].project, "prj_notes_b");
  assert.ok(dispatchCalls[0].idempotencyKey);
  assert.equal(dispatchCalls[0].idempotencyKey, dispatchCalls[1].idempotencyKey, "retry must reuse same idempotencyKey");

  // Editing prompt starts a fresh submission with a new idempotencyKey.
  await act(async () => { promptInput.props.onChangeText("New task after success"); await flush(); });
  await press(view, "Send dispatch");
  await act(async () => { await flush(); });
  assert.equal(dispatchCalls.length, 3);
  assert.notEqual(dispatchCalls[2].idempotencyKey, dispatchCalls[0].idempotencyKey);
});

test("EP-6: QuickDispatchModal supports Ephemeral (no project) mode, previews route without project, and dispatches workspaceMode ephemeral", async t => {
  const planCalls = [];
  const dispatchCalls = [];
  const nodes = [
    {
      serverId: "srv_mbp",
      name: "My MacBook Pro",
      status: "online",
      enabled: true,
      linkKind: "self",
      capabilities: { os: "darwin", arch: "arm64", providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }], projectCount: 0, projects: [], observedAt: 1 },
    },
    {
      serverId: "srv_maca",
      name: "mac-a",
      status: "online",
      enabled: true,
      linkKind: "daemon-linked",
      routeKind: "tailscale",
      capabilities: { providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }], projectCount: 0, projects: [], observedAt: 1 },
    },
  ];

  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: nodes[0],
        nodes,
        observations: [],
        edges: [],
        topology: { verdict: "full-mesh", vertices: ["srv_mbp", "srv_maca"], fullMesh: true, survivesAnySingleLoss: true, singlePointsOfFailure: [], missingLinks: [], asymmetricLinks: [], inactiveLinks: [], unverifiedSources: [], appOnlyNodes: [], relayEdgeCount: 0 },
      };
    }
    if (name === "mesh.repos") return { trustBoundary: "host-level-guardrail", mode: "default-allow-denylist", projects: [] };
    if (name === "mesh.routing-policy") {
      return { trustBoundary: "coordinator-local-policy", policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: {}, projectAffinity: {} } };
    }
    if (name === "mesh.plan-route") {
      planCalls.push(input);
      return {
        action: "dispatch",
        selectedServerId: "srv_maca",
        selectedHostName: "mac-a",
        isSelf: false,
        matchedRules: ["Offload bias (keep coordinator free)", "Ephemeral (no project)", "Load 0/3"],
        trustBoundary: "coordinator-local-policy",
        candidates: [],
      };
    }
    if (name === "mesh.dispatch") {
      dispatchCalls.push(input);
      return {
        ok: true,
        reused: false,
        trustBoundary: "host-level-guardrail",
        receipt: {
          targetServerId: "srv_maca",
          selectionMode: "auto",
          workspaceMode: "ephemeral",
          project: "__ephemeral__",
          taskId: "t-ep",
          attemptId: "a1",
          idempotencyKey: input.idempotencyKey ?? "ui-ep-1",
          normalizedConfigDigest: "b".repeat(64),
          status: "confirmed",
          workspaceId: "wks_ep1",
          agentId: "ag_ep1",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }
    if (name === "mesh.inspect-host") {
      return { ok: true, serverId: input.serverId, observedAt: Date.now(), agents: [], agentsTotal: 0, agentsHasMore: false, workspaces: [], workspacesTotal: 0, workspacesHasMore: false };
    }
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    throw new Error(`unexpected rpc ${name}`);
  });

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); await flush(); });

  await press(view, "Quick Dispatch");
  await act(async () => { await flush(); await flush(); });
  // Switch to Ephemeral (no project) mode
  await press(view, "Workspace mode Ephemeral (no project)");
  await act(async () => { await flush(); await flush(); });

  assert.equal(planCalls.at(-1)?.workspaceMode, "ephemeral");
  assert.equal(planCalls.at(-1)?.project, undefined);
  assert.match(visible(view), /Ephemeral \(no project\)/);

  const promptInput = view.root.find(node => node.props?.accessibilityLabel === "Task prompt");
  await act(async () => { promptInput.props.onChangeText("Check disk free space"); await flush(); });
  await press(view, "Send dispatch");
  await act(async () => { await flush(); });

  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0].workspaceMode, "ephemeral");
  assert.equal(dispatchCalls[0].project, undefined);
  assert.equal(dispatchCalls[0].targetServerId, "auto");
});

test("RP-1/RP-2 Seam 2: routing.json persists reposRoot & registerProvisionedRepos, plan-route supports provisionRepo, and Machine Inspector Config edits them", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-rp-route-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP" },
        hosts: [
          { serverId: "srv_win", label: "win-box", status: "online", enabled: true },
        ],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "srv_win", label: "win-box" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [] }) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
    projects: { list: async () => ({ projects: [{ projectId: "prj_am", projectDisplayName: "agentmesh", projectRootPath: "/Users/dev/agentmesh", projectKind: "git" }] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  // Persist reposRoot and registerProvisionedRepos via mesh.routing-policy.
  const updated = await srv.call("mesh.routing-policy", {
    action: "setHost",
    serverId: "srv_win",
    patch: { os: "win32", reposRoot: "C:\\repo", registerProvisionedRepos: true },
  }, paseo);
  assert.equal(updated.policy.hostsByServerId.srv_win?.reposRoot, "C:\\repo");
  assert.equal(updated.policy.hostsByServerId.srv_win?.registerProvisionedRepos, true);

  // Without provisionRepo, targeting win32 fails with PROJECT_NOT_FOUND.
  const blocked = await srv.call("mesh.plan-route", { project: "prj_am", requiredOs: "win32" }, paseo);
  assert.equal(blocked.action, "blocked");

  // With provisionRepo: "bundle", win-box becomes eligible with requiresRepoProvision: true.
  const planned = await srv.call("mesh.plan-route", { project: "prj_am", requiredOs: "win32", provisionRepo: "bundle" }, paseo);
  assert.equal(planned.action, "dispatch");
  assert.equal(planned.selectedServerId, "srv_win");
  assert.equal(planned.candidates.find(c => c.serverId === "srv_win")?.requiresRepoProvision, true);

  // Blocking by source project name ("agentmesh") also blocks provisioning when requested by projectId ("prj_am").
  await srv.call("mesh.project-block", { serverId: "srv_win", project: "agentmesh", blocked: true }, paseo);
  const blockedByName = await srv.call("mesh.plan-route", { project: "prj_am", requiredOs: "win32", provisionRepo: "bundle" }, paseo);
  assert.equal(blockedByName.action, "blocked");
  assert.ok(blockedByName.candidates.find(c => c.serverId === "srv_win")?.disqualifications.includes("PROJECT_BLOCKED"));

  // Machine Inspector Config UI edits reposRoot and registerProvisionedRepos cleanly in pure RN.
  const patches = [];
  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: { serverId: "srv_mbp", name: "MBP", status: "online", enabled: true, linkKind: "self", capabilities: { os: "darwin", arch: "arm64", providers: [], projectCount: 0, projects: [], observedAt: 1 } },
        nodes: [
          { serverId: "srv_mbp", name: "MBP", status: "online", enabled: true, linkKind: "self", capabilities: { os: "darwin", arch: "arm64", providers: [], projectCount: 0, projects: [], observedAt: 1 } },
          { serverId: "srv_win", name: "win-box", status: "online", enabled: true, linkKind: "daemon-linked", routeKind: "tailscale", capabilities: { providers: [], projectCount: 0, projects: [], observedAt: 1 } },
        ],
        observations: [],
        edges: [],
        topology: { verdict: "two-node-link", vertices: ["srv_mbp", "srv_win"], fullMesh: true, survivesAnySingleLoss: true, singlePointsOfFailure: [], missingLinks: [], asymmetricLinks: [], inactiveLinks: [], unverifiedSources: [], appOnlyNodes: [], relayEdgeCount: 0 },
      };
    }
    if (name === "mesh.repos") return { trustBoundary: "host-level-guardrail", mode: "default-allow-denylist", projects: [], blocked: [] };
    if (name === "mesh.routing-policy") {
      if (input.action === "setHost") patches.push(input.patch);
      return {
        trustBoundary: "coordinator-local-policy",
        policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: { srv_win: { os: "win32", reposRoot: "C:\\repo", registerProvisionedRepos: false } }, projectAffinity: {} },
      };
    }
    if (name === "mesh.inspect-host") return { ok: true, serverId: input.serverId, observedAt: Date.now(), agents: [], agentsTotal: 0, agentsHasMore: false, workspaces: [], workspacesTotal: 0, workspacesHasMore: false };
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    throw new Error(`unexpected rpc ${name}`);
  });

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); await flush(); });
  await press(view, "Mesh node win-box");
  await act(async () => { await flush(); });
  await press(view, "Inspector tab Config");
  await act(async () => { await flush(); });

  const rootInput = view.root.find(node => node.props?.accessibilityLabel === "Repos root path");
  await act(async () => { rootInput.props.onChangeText("D:\\workspaces"); await flush(); });
  await press(view, "Save repos root");
  await act(async () => { await flush(); });
  await press(view, "Auto-register provisioned repos");
  await act(async () => { await flush(); });

  assert.deepEqual(patches[0], { reposRoot: "D:\\workspaces" });
  assert.deepEqual(patches[1], { registerProvisionedRepos: true });
});

test("RP-8 UI: QuickDispatchModal supports Provision missing repo selector, Register as permanent project toggle, and provision badge", async t => {
  const planCalls = [];
  const dispatchCalls = [];
  const nodes = [
    {
      serverId: "srv_mbp",
      name: "MBP",
      status: "online",
      enabled: true,
      linkKind: "self",
      capabilities: {
        os: "darwin",
        arch: "arm64",
        providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }],
        projectCount: 1,
        projects: [{ projectId: "prj_am", name: "agentmesh", rootPath: "/Users/dev/agentmesh", kind: "git" }],
        observedAt: 1,
      },
    },
    {
      serverId: "srv_win",
      name: "win-box",
      status: "online",
      enabled: true,
      linkKind: "daemon-linked",
      routeKind: "tailscale",
      capabilities: {
        providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: [] }],
        projectCount: 0,
        projects: [],
        observedAt: 1,
      },
    },
  ];
  const projects = [
    { serverId: "srv_mbp", hostName: "MBP", projectId: "prj_am", name: "agentmesh", rootPath: "/Users/dev/agentmesh", kind: "git", blocked: false },
  ];

  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: nodes[0],
        nodes,
        observations: [],
        edges: [],
        topology: { verdict: "two-node-link", vertices: ["srv_mbp", "srv_win"], fullMesh: true, survivesAnySingleLoss: true, singlePointsOfFailure: [], missingLinks: [], asymmetricLinks: [], inactiveLinks: [], unverifiedSources: [], appOnlyNodes: [], relayEdgeCount: 0 },
      };
    }
    if (name === "mesh.repos") return { trustBoundary: "host-level-guardrail", mode: "default-allow-denylist", projects, blocked: [] };
    if (name === "mesh.routing-policy") {
      return { trustBoundary: "coordinator-local-policy", policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: {}, projectAffinity: {} } };
    }
    if (name === "mesh.plan-route") {
      planCalls.push(input);
      if (input.targetServerId === "srv_win" && input.provisionRepo === "bundle") {
        return {
          action: "dispatch",
          selectedServerId: "srv_win",
          selectedHostName: "win-box",
          isSelf: false,
          matchedRules: ["Explicit target pin", "Provision repo (bundle)", "Load 0/3"],
          trustBoundary: "coordinator-local-policy",
          candidates: [{
            serverId: "srv_win",
            hostName: "win-box",
            eligible: true,
            disqualifications: [],
            effectiveRole: "worker",
            activeCount: 0,
            maxConcurrent: 3,
            preferredTagMatches: 0,
            requiresRepoProvision: true,
          }],
        };
      }
      return {
        action: "blocked",
        reasonCode: "EXPLICIT_TARGET_UNAVAILABLE",
        reason: "Missing project.",
        trustBoundary: "coordinator-local-policy",
        candidates: [],
      };
    }
    if (name === "mesh.dispatch") {
      dispatchCalls.push(input);
      return {
        ok: true,
        reused: false,
        trustBoundary: "host-level-guardrail",
        receipt: {
          targetServerId: "srv_win",
          project: input.project,
          taskId: "t-rp-ui",
          attemptId: "a1",
          idempotencyKey: input.idempotencyKey ?? "ui-rp-1",
          normalizedConfigDigest: "c".repeat(64),
          status: "confirmed",
          workspaceId: "wks_rp1",
          agentId: "ag_rp1",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }
    if (name === "mesh.inspect-host") return { ok: true, serverId: input.serverId, observedAt: Date.now(), agents: [], agentsTotal: 0, agentsHasMore: false, workspaces: [], workspacesTotal: 0, workspacesHasMore: false };
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    throw new Error(`unexpected rpc ${name}`);
  });

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); await flush(); });

  await press(view, "Quick Dispatch");
  await act(async () => { await flush(); await flush(); });
  await press(view, "Dispatch host win-box");
  await act(async () => { await flush(); });
  await press(view, "Provision repo Bundle (E2EE)");
  await act(async () => { await flush(); await flush(); });
  await press(view, "Register as permanent project");
  await act(async () => { await flush(); await flush(); });

  assert.equal(planCalls.at(-1)?.provisionRepo, "bundle");
  assert.deepEqual(planCalls.at(-1)?.provisionOptions, { registerAsProject: true });
  assert.match(visible(view), /Will transfer repo \(bundle\)/);

  const promptInput = view.root.find(node => node.props?.accessibilityLabel === "Task prompt");
  await act(async () => { promptInput.props.onChangeText("Build on win-box"); await flush(); });
  await press(view, "Send dispatch");
  await act(async () => { await flush(); });

  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0].targetServerId, "srv_win");
  assert.equal(dispatchCalls[0].project, "agentmesh");
  assert.equal(dispatchCalls[0].provisionRepo, "bundle");
  assert.deepEqual(dispatchCalls[0].provisionOptions, { registerAsProject: true });
});

test("Ticket 04 (M1 & M2): mesh.plan-route blocks non_git/missing sources for repo provisioning, and Machine Inspector syncs asynchronously loaded reposRoot without clearing it", async t => {
  const home = await mkdtemp(join(tmpdir(), "agentmesh-t04-route-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const srv = makeServerHarness();
  t.after(() => srv.cleanup?.());

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP" },
        hosts: [{ serverId: "srv_win", label: "win-box", status: "online", enabled: true }],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "srv_win", label: "win-box" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
        projects: { list: async () => ({ projects: [] }) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [] }] }) },
    projects: {
      list: async () => ({
        projects: [
          { projectId: "prj_notes", projectDisplayName: "notes", projectRootPath: "/Users/dev/notes", projectKind: "non_git" },
        ],
      }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  await srv.call("mesh.routing-policy", { action: "setHost", serverId: "srv_win", patch: { os: "win32" } }, paseo);

  // M2: non_git source on coordinator must block mesh.plan-route instead of falsely reporting requiresRepoProvision: true.
  const nonGitPlan = await srv.call("mesh.plan-route", { project: "notes", requiredOs: "win32", provisionRepo: "bundle" }, paseo);
  assert.equal(nonGitPlan.action, "blocked");
  assert.equal(nonGitPlan.candidates.find(c => c.serverId === "srv_win")?.requiresRepoProvision, undefined);

  // M1: Machine Inspector Config tab mounted BEFORE routingPolicy resolves asynchronously must sync reposRoot once loaded.
  const patches = [];
  let resolvePolicy;
  let policyCallCount = 0;
  const deferredPolicy = new Promise(resolve => { resolvePolicy = resolve; });

  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: { serverId: "srv_mbp", name: "MBP", status: "online", enabled: true, linkKind: "self", capabilities: { os: "darwin", arch: "arm64", providers: [], projectCount: 0, projects: [], observedAt: 1 } },
        nodes: [
          { serverId: "srv_mbp", name: "MBP", status: "online", enabled: true, linkKind: "self", capabilities: { os: "darwin", arch: "arm64", providers: [], projectCount: 0, projects: [], observedAt: 1 } },
          { serverId: "srv_win", name: "win-box", status: "online", enabled: true, linkKind: "daemon-linked", routeKind: "tailscale", capabilities: { providers: [], projectCount: 0, projects: [], observedAt: 1 } },
        ],
        observations: [],
        edges: [],
        topology: { verdict: "two-node-link", vertices: ["srv_mbp", "srv_win"], fullMesh: true, survivesAnySingleLoss: true, singlePointsOfFailure: [], missingLinks: [], asymmetricLinks: [], inactiveLinks: [], unverifiedSources: [], appOnlyNodes: [], relayEdgeCount: 0 },
      };
    }
    if (name === "mesh.repos") return { trustBoundary: "host-level-guardrail", mode: "default-allow-denylist", projects: [], blocked: [] };
    if (name === "mesh.routing-policy") {
      policyCallCount++;
      if (input.action === "setHost") {
        patches.push(input.patch);
        return {
          trustBoundary: "coordinator-local-policy",
          policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: { srv_win: { os: "win32", reposRoot: input.patch.reposRoot ?? undefined } }, projectAffinity: {} },
        };
      }
      if (policyCallCount === 1) return deferredPolicy;
      return {
        trustBoundary: "coordinator-local-policy",
        policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: { srv_win: { os: "win32", reposRoot: "C:\\repo" } }, projectAffinity: {} },
      };
    }
    if (name === "mesh.inspect-host") return { ok: true, serverId: input.serverId, observedAt: Date.now(), agents: [], agentsTotal: 0, agentsHasMore: false, workspaces: [], workspacesTotal: 0, workspacesHasMore: false };
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    throw new Error(`unexpected rpc ${name}`);
  });

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); });
  // Open win-box Config tab BEFORE routingPolicy has resolved!
  await press(view, "Mesh node win-box");
  await act(async () => { await flush(); });
  await press(view, "Inspector tab Config");
  await act(async () => { await flush(); });

  const inputBefore = view.root.find(node => node.props?.accessibilityLabel === "Repos root path");
  assert.equal(inputBefore.props.value, "");

  // Now resolve routingPolicy asynchronously with reposRoot: "C:\\repo".
  await act(async () => {
    resolvePolicy({
      trustBoundary: "coordinator-local-policy",
      policy: {
        version: 2,
        defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true },
        hostsByServerId: { srv_win: { os: "win32", reposRoot: "C:\\repo" } },
        projectAffinity: {},
      },
    });
    await flush();
    await flush();
  });

  const inputAfter = view.root.find(node => node.props?.accessibilityLabel === "Repos root path");
  assert.equal(inputAfter.props.value, "C:\\repo", "Repos root input must sync when routingPolicy loads asynchronously");

  // Clicking Save without editing must preserve C:\\repo instead of clearing it to null!
  await press(view, "Save repos root");
  await act(async () => { await flush(); });
  assert.deepEqual(patches[0], { reposRoot: "C:\\repo" });
});
