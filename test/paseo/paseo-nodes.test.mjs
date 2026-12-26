import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { act, useSyncExternalStore } from "react";
import * as core from "@agentmesh/core";
import { analyzeMeshTopology, mergePaseoNodes } from "@agentmesh/core";
import { analyzeClientMeshTopology, mergeClientPaseoNodes } from "../../packages/paseo-plugin/shared/paseo-nodes.ts";
import { clientHost, press, props, visible } from "./client-host.mjs";
import { entry } from "./host.mjs";

function hostRow(serverId, label, status = "online", targetDescription = "ws://100.92.3.90:6767", enabled = status !== "disabled", error = null) {
  return { serverId, registrationId: "hst_" + serverId, label, status, enabled, targetDescription, error };
}

function caps(provider, projectCount) {
  return {
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider,
            enabled: true,
            status: "ready",
            models: [{ id: "fast", isDefault: true }, { id: "full" }, { id: "hidden", isSelectable: false }],
            modes: [{ id: "edit" }, { id: "review" }],
          },
          { provider: "disabled-one", enabled: false, status: "ready", models: [], modes: [] },
        ],
      }),
    },
    projects: {
      list: async () => ({
        projects: Array.from({ length: projectCount }, () => ({ projectRootPath: "/CANARY/secret" })),
      }),
    },
  };
}

function serverHarness() {
  const rpcs = new Map();
  const tools = new Map();
  const hooks = new Map();
  const contribute = entry("index.server.ts", {
    "@agentmesh/core": core,
    "@getpaseo/plugin/server": {
      defineAgentTool: tool => tool,
    },
  });
  const cleanup = contribute({
    handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }),
    addHook: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
  });
  return { rpcs, tools, hooks, cleanup };
}

function appDirectory(initial, getPaseoClient = assert.fail) {
  let hosts = initial;
  const listeners = new Set();
  const subscribe = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return {
    sdk: {
      useHosts: () => useSyncExternalStore(subscribe, () => hosts),
      getPaseoClient,
    },
    update: next => act(async () => {
      hosts = next;
      listeners.forEach(listener => listener());
    }),
  };
}

test("server detects star SPOF, discovers peer-observed hosts, verifies identity, and strips secrets", async () => {
  const srv = serverHarness();
  const disposed = [];
  const remoteApis = {
    "mac-a": {
      hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [hostRow("mbp", "My MacBook Pro", "online", "relay://relay.paseo.sh:443/mbp"), hostRow("win-secret", "Windows", "online", "ws://100.91.45.76:6767")] }) },
      ...caps("claude", 2),
      dispose: async () => { disposed.push("mac-a"); },
    },
    "linux": {
      hosts: { list: async () => ({ self: { serverId: "linux", label: "TrueNAS" }, hosts: [hostRow("mbp", "My MacBook Pro", "online", "ws://100.92.3.90:6767")] }) },
      ...caps("codex", 4),
      dispose: async () => { disposed.push("linux"); },
    },
    "mismatch": {
      hosts: { list: async () => ({ self: { serverId: "imposter", label: "Imposter" }, hosts: [hostRow("mbp", "My MacBook Pro")] }) },
      providers: { snapshot: async () => assert.fail("Must not inspect capabilities after identity mismatch") },
      dispose: async () => { disposed.push("mismatch"); },
    },
  };

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "My MacBook Pro" },
        hosts: [
          hostRow("mac-a", "mac-a", "online", "relay://relay.paseo.sh:443/CANARY"),
          hostRow("linux", "TrueNAS", "online", "ws://100.65.160.59:6767"),
          hostRow("mismatch", "Mismatch Host", "online", "ws://192.168.1.9:6767"),
        ],
      }),
      client: async id => remoteApis[id],
    },
    ...caps("codex", 3),
  };

  const rpc = srv.rpcs.get("mesh.paseo-nodes");
  const result = rpc.contract.output.parse(await rpc.fn({ includeCapabilities: true }, { paseo }));
  const serialized = JSON.stringify(result);

  assert.equal(serialized.includes("CANARY"), false);
  assert.equal(serialized.includes("100.91.45.76"), false);
  assert.equal(serialized.includes("relay.paseo.sh"), false);
  assert.deepEqual(disposed.sort(), ["linux", "mac-a", "mismatch"]);

  // win-secret is only seen via mac-a, never falsely promoted to daemon-linked from mbp.
  assert.equal(result.nodes.find(n => n.serverId === "win-secret")?.linkKind, "peer-observed");
  assert.equal(result.topology.verdict, "partial-spof");
  // Both mac-a (bridges mbp -> win-secret) and mbp (bridges linux <-> mac-a) are cut vertices.
  assert.deepEqual(result.topology.singlePointsOfFailure, ["mac-a", "mbp"]);
  assert.ok(result.topology.unverifiedSources.includes("mismatch"));
  assert.ok(result.topology.unverifiedSources.includes("win-secret"));
  assert.ok(result.topology.missingLinks.some(p => p.from === "mbp" && p.to === "win-secret"));

  // mesh_discover_peers is attached via agent.open.before and returns the topology payload without requiring capabilities.
  const opened = await srv.hooks.get("agent.open.before")({
    request: {
      purpose: "turn",
      provider: "codex",
      tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  }, { paseo });
  const discoverTool = opened.tools.find(tool => tool.name === "mesh_discover_peers");
  assert.ok(discoverTool);
  const toolRes = await discoverTool.execute({}, { paseo });
  assert.equal(toolRes.isError, false);
  const parsed = JSON.parse(toolRes.text);
  assert.equal(parsed.ready, true);
  assert.equal(parsed.topology.verdict, "partial-spof");
  srv.cleanup();
});

test("server keeps online links alive despite duplicate_host shadows and surfaces cleanup issues", async () => {
  const srv = serverHarness();
  const remoteApis = {
    "mac-a": {
      hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [hostRow("mbp", "My MacBook Pro"), hostRow("truenas", "truenas")] }) },
      dispose: async () => {},
    },
    "truenas": {
      hosts: { list: async () => ({ self: { serverId: "truenas", label: "truenas" }, hosts: [hostRow("mbp", "My MacBook Pro"), hostRow("mac-a", "mac-a")] }) },
      dispose: async () => {},
    },
  };
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "My MacBook Pro" },
        hosts: [
          hostRow("mac-a", "mac-a", "online", "relay://relay.paseo.sh:443/mac-a"),
          { ...hostRow("mac-a", "SWO", "error", "relay://relay.paseo.sh:443/mac-a"), registrationId: "hst_dup_maca", error: { code: "duplicate_host", message: "CANARY" } },
          hostRow("truenas", "truenas", "online", "relay://relay.paseo.sh:443/truenas"),
          { ...hostRow("truenas", "truenas", "error", "relay://relay.paseo.sh:443/truenas"), registrationId: "hst_dup_nas", error: { code: "duplicate_host", message: "CANARY" } },
          { ...hostRow(null, "MacBook-Pro", "error", "relay://relay.paseo.sh:443/mbp"), registrationId: "hst_self_bad", error: { code: "authentication_failed", message: "CANARY" } },
        ],
      }),
      client: async id => remoteApis[id],
    },
  };

  const rpc = srv.rpcs.get("mesh.paseo-nodes");
  const result = rpc.contract.output.parse(await rpc.fn({ includeCapabilities: false }, { paseo }));
  assert.equal(JSON.stringify(result).includes("CANARY"), false);
  assert.equal(result.topology.verdict, "full-mesh");
  assert.equal(result.topology.fullMesh, true);
  assert.equal(result.topology.unverifiedSources.length, 0);
  assert.equal(result.issues?.length, 3);
  assert.deepEqual(
    result.issues?.map(i => [i.registrationId, i.errorCode]),
    [
      ["hst_dup_maca", "duplicate_host"],
      ["hst_dup_nas", "duplicate_host"],
      ["hst_self_bad", "authentication_failed"],
    ],
  );
  srv.cleanup();
});

test("client and core topology analyzers match on full mesh, SPOF, and unverified graphs", () => {
  const cases = [
    {
      selfServerId: "mbp",
      observations: [
        { sourceServerId: "mbp", observedVia: "daemon", links: [{ targetServerId: "a", label: "a", status: "online", enabled: true, routeKind: "tailscale" }, { targetServerId: "b", label: "b", status: "online", enabled: true, routeKind: "relay" }] },
        { sourceServerId: "a", observedVia: "daemon", links: [{ targetServerId: "mbp", label: "mbp", status: "online", enabled: true, routeKind: "tailscale" }] },
        { sourceServerId: "b", observedVia: "daemon", links: [{ targetServerId: "mbp", label: "mbp", status: "online", enabled: true, routeKind: "relay" }] },
      ],
    },
    {
      selfServerId: "mbp",
      observations: [
        { sourceServerId: "mbp", observedVia: "daemon", links: [{ targetServerId: "a", label: "a", status: "online", enabled: true, routeKind: "direct" }, { targetServerId: "b", label: "b", status: "online", enabled: true, routeKind: "direct" }] },
        { sourceServerId: "a", observedVia: "daemon", links: [{ targetServerId: "mbp", label: "mbp", status: "online", enabled: true, routeKind: "direct" }, { targetServerId: "b", label: "b", status: "online", enabled: true, routeKind: "direct" }] },
        { sourceServerId: "b", observedVia: "daemon", links: [{ targetServerId: "mbp", label: "mbp", status: "online", enabled: true, routeKind: "direct" }, { targetServerId: "a", label: "a", status: "online", enabled: true, routeKind: "direct" }] },
      ],
    },
  ];
  for (const input of cases) {
    assert.deepEqual(analyzeClientMeshTopology(input), analyzeMeshTopology(input));
  }
});

test("inspect-host verifies identity, strips secrets, hides archived/background items, and flags partial unavailability", async () => {
  const srv = serverHarness();
  const disposed = [];
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "My MacBook Pro" },
        hosts: [
          hostRow("mac-a", "mac-a", "online", "relay://relay.paseo.sh:443/CANARY"),
          hostRow("imposter-slot", "Imposter", "online", "ws://192.168.1.9:6767"),
        ],
      }),
      client: async id => {
        if (id === "imposter-slot") {
          return {
            hosts: { list: async () => ({ self: { serverId: "wrong-id", label: "Wrong" }, hosts: [] }) },
            agents: { list: async () => assert.fail("Must not list agents after identity mismatch") },
            dispose: async () => { disposed.push("imposter-slot"); },
          };
        }
        return {
          hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
          agents: {
            list: async () => ({
              entries: [
                {
                  agent: {
                    id: "agt-1",
                    title: "Fix mesh layout",
                    provider: "codex",
                    model: "gpt-6.2-sol",
                    status: "running",
                    cwd: "/CANARY/secret/path",
                    updatedAt: "2026-12-23T06:45:00.000Z",
                  },
                },
                {
                  agent: { id: "agt-arch", title: "Archived", provider: "codex", status: "closed", archivedAt: "2026-12-23T01:00:00.000Z" },
                },
              ],
              pageInfo: { hasMore: false },
            }),
          },
          workspaces: {
            list: async () => { throw new Error("CANARY raw error"); },
          },
          dispose: async () => { disposed.push("mac-a"); },
        };
      },
    },
  };

  const rpc = srv.rpcs.get("mesh.inspect-host");
  const okRes = rpc.contract.output.parse(await rpc.fn({ serverId: "mac-a" }, { paseo }));
  const serialized = JSON.stringify(okRes);
  assert.equal(okRes.ok, true);
  assert.equal(serialized.includes("CANARY"), false);
  assert.equal(okRes.agents.length, 1);
  assert.equal(okRes.agents[0].title, "Fix mesh layout");
  assert.equal(okRes.workspacesUnavailable, true);
  assert.equal(okRes.workspaces.length, 0);

  const badRes = rpc.contract.output.parse(await rpc.fn({ serverId: "imposter-slot" }, { paseo }));
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errorCode, "NODE_IDENTITY_MISMATCH");
  assert.deepEqual(disposed.sort(), ["imposter-slot", "mac-a"]);
  srv.cleanup();
});

test("Spatial Canvas supports 2-tab IA, live push streams, Pair host popover, Projects dot-matrix, Quick Dispatch, and New project modal", async t => {
  const app = appDirectory(
    [
      { serverId: "mac-a", label: "mac-a", status: "online" },
      { serverId: "win", label: "X-TOOL-8966", status: "online" },
    ],
    id => ({
      hosts: {
        list: async () => ({
          self: { serverId: id, label: "X-TOOL-8966" },
          hosts: [hostRow("mbp", "My MacBook Pro", "online", "ws://100.92.3.90:6767")],
        }),
      },
      ...caps("cursor", 1),
    }),
  );

  let inspectCalls = 0;
  let dispatchPayload;
  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.inspect-host") {
      inspectCalls += 1;
      return {
        ok: true,
        serverId: input.serverId,
        observedAt: Date.now(),
        agents: [
          {
            id: "agt-live-1",
            title: "Verify live stream",
            provider: "codex",
            model: "gpt-6.2-sol",
            status: "running",
            updatedAt: new Date().toISOString(),
          },
        ],
        agentsTotal: 1,
        agentsHasMore: false,
        workspaces: [
          {
            id: "wks-1",
            name: "mesh-ui",
            projectId: "prj_1",
            projectName: "agentmesh",
            projectKind: "git",
            workspaceKind: "worktree",
            branch: "rescue/paseo-mesh-slim",
            status: "running",
            diffStat: { additions: 12, deletions: 4 },
          },
        ],
        workspacesTotal: 1,
        workspacesHasMore: false,
      };
    }
    if (name === "mesh.dispatch") {
      dispatchPayload = input;
      return {
        ok: true,
        reused: false,
        trustBoundary: "host-level-guardrail",
        receipt: {
          targetServerId: input.targetServerId,
          project: input.project,
          taskId: "disp-test",
          attemptId: "a1",
          idempotencyKey: "disp-test",
          normalizedConfigDigest: "a".repeat(64),
          status: "confirmed",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }
    if (name === "mesh.repos") {
      return {
        trustBoundary: "host-level-guardrail",
        mode: "default-allow-denylist",
        projects: [
          { serverId: "mbp", hostName: "My MacBook Pro", projectId: "prj_1", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh", kind: "git", blocked: false },
          { serverId: "mac-a", hostName: "mac-a", projectId: "prj_2", name: "agentmesh", rootPath: "/Users/mac/repos/agentmesh", kind: "non_git", blocked: false },
          { serverId: "mbp", hostName: "My MacBook Pro", projectId: "prj_3", name: "notes", rootPath: "/Users/dev/repos/notes", kind: "non_git", blocked: true },
          { serverId: "win", hostName: "X-TOOL-8966", projectId: "prj_4", name: "AgenticRAG", rootPath: "C:\\repo\\AgenticRAG", kind: "git", blocked: false },
        ],
        blocked: [{ serverId: "mbp", project: "notes", blockedAt: Date.now() }],
      };
    }
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    assert.equal(name, "mesh.paseo-nodes");
    return {
      observedAt: Date.now(),
      total: 1,
      self: {
        serverId: "mbp",
        name: "My MacBook Pro",
        status: "online",
        enabled: true,
        linkKind: "self",
        capabilities: { os: "darwin", arch: "arm64", providers: [{ id: "codex", ready: true, models: ["gpt-6.2-sol"], modes: ["auto"] }], projectCount: 2, observedAt: Date.now() },
      },
      nodes: [
        {
          serverId: "mbp",
          name: "My MacBook Pro",
          status: "online",
          enabled: true,
          linkKind: "self",
          capabilities: { os: "darwin", arch: "arm64", providers: [{ id: "codex", ready: true, models: ["gpt-6.2-sol"], modes: ["auto"] }], projectCount: 2, observedAt: Date.now() },
        },
        { serverId: "mac-a", name: "mac-a", status: "offline", enabled: true, linkKind: "daemon-linked", routeKind: "relay" },
      ],
      observations: [
        {
          sourceServerId: "mbp",
          observedVia: "daemon",
          links: [{ targetServerId: "mac-a", label: "mac-a", status: "offline", enabled: true, routeKind: "relay" }],
        },
      ],
      edges: [{ from: "mbp", to: "mac-a", status: "offline", routeKind: "relay", observedVia: "daemon" }],
      topology: {
        verdict: "disconnected",
        vertices: ["mac-a", "mbp"],
        fullMesh: false,
        survivesAnySingleLoss: false,
        singlePointsOfFailure: [],
        missingLinks: [],
        asymmetricLinks: [],
        inactiveLinks: [{ from: "mbp", to: "mac-a", status: "offline" }],
        unverifiedSources: ["mac-a"],
        appOnlyNodes: [],
        relayEdgeCount: 0,
      },
      issues: [
        { sourceServerId: "mbp", registrationId: "hst_dup_1", targetServerId: "mac-a", label: "SWO", errorCode: "duplicate_host" },
      ],
    };
  }, app.sdk);

  const view = await host.render(host.screens.get("mesh").Component, props(false));
  await act(async () => { await flush(); await flush(); await flush(); });

  // Only 2 tabs: Canvas and Projects (no Matrix, no Settings, no legacy controls).
  const tabLabels = view.root.findAllByType("Pressable")
    .filter(node => node.props.accessibilityRole === "tab")
    .map(node => node.props.accessibilityLabel);
  assert.deepEqual(tabLabels, ["Canvas", "Projects"]);
  const buttonLabels = view.root.findAllByType("Pressable").map(node => node.props.accessibilityLabel ?? "");
  assert.equal(buttonLabels.some(label => /Google AgentMesh|Teams|Overview|Tasks|Anchor/i.test(label)), false);
  const initialText = visible(view);
  assert.match(initialText, /Incomplete/);
  assert.match(initialText, /X-TOOL-8966/);
  assert.match(initialText, /App only/);
  assert.match(initialText, /1 stale/);
  assert.equal(inspectCalls, 0);
  const mbpNode = view.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === "Mesh node My MacBook Pro");
  assert.equal(mbpNode?.props.accessibilityState?.selected, false);

  // + Pair host popover replaces static Settings tab and surfaces stale registrations.
  await press(view, "Pair host");
  const pairText = visible(view);
  assert.match(pairText, /paseo pair/);
  assert.match(pairText, /paseo host add/);
  assert.match(pairText, /Stale host registrations \(1\)/);
  assert.match(pairText, /paseo host rm hst_dup_1/);
  await press(view, "Close pairing popover");

  // Clicking a node opens its live Inspector immediately with stream controls & workspaces.
  await press(view, "Mesh node My MacBook Pro");
  await act(async () => { await flush(); await flush(); });
  assert.equal(inspectCalls, 1);
  const inspectorText = visible(view);
  assert.match(inspectorText, /Live stream/);
  assert.match(inspectorText, /Verify live stream/);
  assert.match(inspectorText, /\+12 -4/);
  await press(view, "Pause live stream");
  assert.match(visible(view), /Stream paused/);
  await press(view, "Inspector tab Config");
  assert.match(visible(view), /Routing tags/);
  await press(view, "Close machine inspector");

  // Clicking a curved route pill opens bidirectional Link Inspector with repair guidance.
  await press(view, "Inspect link mac-a and My MacBook Pro");
  assert.match(visible(view), /Repair this route/);
  assert.match(visible(view), /paseo pair/);
  await press(view, "Close link inspector");

  // Projects dot-matrix: search/filter, single guardrail note, expandable dot, Dispatch here, + New project.
  await press(view, "Projects");
  await act(async () => { await flush(); await flush(); });
  const projectsText = visible(view);
  assert.match(projectsText, /Projects/);
  assert.equal((projectsText.match(/host-level-guardrail/g) ?? []).length, 1);
  await press(view, "Inspect agentmesh on mac-a");
  assert.match(visible(view), /\/Users\/mac\/repos\/agentmesh/);
  assert.match(visible(view), /folder · mac-a/);
  await press(view, "Filter Blocked");
  assert.match(visible(view), /notes/);
  await press(view, "Filter All");

  // + New project modal shows copyable CLI command matching target host OS.
  await press(view, "New project");
  assert.match(visible(view), /paseo project create/);
  await press(view, "New project mode Clone Git");
  assert.match(visible(view), /paseo clone/);
  await press(view, "New project host X-TOOL-8966");
  await press(view, "New project mode Existing folder");
  assert.match(visible(view), /C:\\repo\\demo/);
  assert.equal(dispatchPayload, undefined);

  // Daemon-priority merge check remains intact.
  const merged = mergeClientPaseoNodes({
    self: { serverId: "mbp", name: "My MacBook Pro", status: "online", enabled: true, linkKind: "self" },
    daemonHosts: [{ serverId: "mac-a", name: "mac-a", status: "offline", enabled: true, linkKind: "daemon-linked" }],
    appHosts: [{ serverId: "mac-a", name: "mac-a", status: "online", enabled: true, linkKind: "app-only" }],
  });
  assert.equal(merged.find(n => n.serverId === "mac-a")?.status, "offline");
});

test("mesh.fleet-live and mesh.agent-stream push sanitized live summaries and clean up on abort", async () => {
  const srv = serverHarness();
  let disposed = false;
  let timelineUnsubbed = false;
  const pushedFleet = [];
  const pushedStream = [];
  const abort = new AbortController();

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "My MacBook Pro" },
        hosts: [hostRow("mac-a", "mac-a", "online", "relay://relay.paseo.sh:443/CANARY")],
      }),
      client: async () => ({
        hosts: { list: async () => ({ self: { serverId: "mac-a", label: "mac-a" }, hosts: [] }) },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "agt-1",
                  title: "Check https://secret.example/token?a=1",
                  provider: "codex",
                  model: "gpt-6.2-sol",
                  status: "running",
                  cwd: "/CANARY/path",
                  updatedAt: "2026-12-23T08:00:00.000Z",
                },
              },
            ],
            pageInfo: { hasMore: false },
          }),
          ref: () => ({
            current: () => ({ lastUsage: { inputTokens: 1200, outputTokens: 45 } }),
            timeline: {
              refetch: async () => ({
                entries: [
                  { item: { type: "tool_call", callId: "c1", name: "edit_file", status: "done", detail: { type: "edit", path: "/CANARY/secret/mesh-graph.tsx" } } },
                  { item: { type: "assistant_message", messageId: "m1", text: "Done checking https://secret.example/foo" } },
                  { item: { type: "error", message: "CANARY raw stack trace" } },
                ],
              }),
              subscribe: handler => {
                handler({ event: { type: "permission_requested" } });
                return () => { timelineUnsubbed = true; };
              },
            },
          }),
        },
        dispose: async () => { disposed = true; },
      }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
  };

  const fleetSub = srv.rpcs.get("mesh.fleet-live");
  const fleetCleanup = await fleetSub.fn({}, {
    paseo,
    signal: abort.signal,
    push: async ev => { pushedFleet.push(fleetSub.contract.event.parse(ev)); },
  });
  const streamSub = srv.rpcs.get("mesh.agent-stream");
  const streamCleanup = await streamSub.fn({ serverId: "mac-a", agentId: "agt-1" }, {
    paseo,
    signal: abort.signal,
    push: async ev => { pushedStream.push(streamSub.contract.event.parse(ev)); },
  });

  assert.equal(JSON.stringify(pushedFleet).includes("CANARY"), false);
  assert.equal(JSON.stringify(pushedFleet).includes("secret.example"), false);
  assert.equal(JSON.stringify(pushedStream).includes("CANARY"), false);
  assert.equal(JSON.stringify(pushedStream).includes("secret.example"), false);
  assert.equal(pushedStream[0].type, "reset");
  assert.equal(pushedStream[0].entries[0].label, "Edit mesh-graph.tsx");
  assert.equal(pushedStream[0].entries[2].label, "Error reported by agent");
  assert.equal(pushedStream[1].type, "append");
  assert.equal(pushedStream[1].entry.kind, "permission");

  abort.abort();
  fleetCleanup?.();
  streamCleanup?.();
  assert.equal(disposed, true);
  assert.equal(timelineUnsubbed, true);
  srv.cleanup();
});

test("Ticket 06: inspectPeer fails closed and skips reading capabilities when remote hosts.list throws", async () => {
  const srv = serverHarness();
  let providerReadCalls = 0;
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "mbp", label: "My MacBook Pro" },
        hosts: [hostRow("mac-a", "mac-a", "online", "relay://relay.paseo.sh:443/x")],
      }),
      client: async () => ({
        hosts: { list: async () => { throw new Error("directory read denied"); } },
        providers: {
          snapshot: async () => {
            providerReadCalls++;
            return { entries: [{ provider: "codex", enabled: true, status: "ready", models: [], modes: [] }] };
          },
        },
        projects: { list: async () => ({ projects: [] }) },
        dispose: async () => {},
      }),
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }) },
  };

  const rpc = srv.rpcs.get("mesh.paseo-nodes");
  const result = rpc.contract.output.parse(await rpc.fn({ includeCapabilities: true }, { paseo }));
  assert.equal(providerReadCalls, 0);
  const maca = result.nodes.find(n => n.serverId === "mac-a");
  assert.ok(maca?.capabilities?.error);
  srv.cleanup();
});
