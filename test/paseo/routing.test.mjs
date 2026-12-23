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
          targetServerId: input.targetServerId,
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
  assert.equal(dispatchCalls[0].targetServerId, "srv_maca");
  assert.equal(dispatchCalls[0].project, "agentmesh");
});
