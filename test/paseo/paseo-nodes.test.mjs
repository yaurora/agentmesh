import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { act, useSyncExternalStore } from "react";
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
    "@agentmesh/core": {
      SERVER_ID_RE: /^[\w-][\w.-]{0,127}$/,
      analyzeMeshTopology,
      mergePaseoNodes,
      sanitizePaseoHostName(label, fallback) {
        if (!label || /\p{Cc}/u.test(label)) return fallback;
        const name = label.trim();
        return name.length <= 80 && /^[\p{L}\p{M}\p{N} _()·-]+$/u.test(name) ? name : fallback;
      },
      classifyRouteKind(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "unknown";
        if (raw.startsWith("relay://") || raw.includes("relay.paseo.sh")) return "relay";
        if (raw.includes("100.92.") || raw.includes("100.65.") || raw.includes("100.91.") || raw.includes(".ts.net")) return "tailscale";
        return "direct";
      },
    },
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

test("Machines screen renders SPOF verdict, merges App-only observations without overriding daemon status, and switches to Settings", async t => {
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

  const host = clientHost(t, async name => {
    if (name === "mesh.repos") {
      return {
        trustBoundary: "host-level-guardrail",
        mode: "default-allow-denylist",
        projects: [
          { serverId: "mbp", hostName: "My MacBook Pro", projectId: "prj_1", name: "agentmesh", rootPath: "/Users/dev/repos/agentmesh", kind: "git", blocked: false },
        ],
        blocked: [],
      };
    }
    if (name === "mesh.dispatch-receipts") return { receipts: [] };
    assert.equal(name, "mesh.paseo-nodes");
    return {
      observedAt: Date.now(),
      total: 1,
      self: { serverId: "mbp", name: "My MacBook Pro", status: "online", enabled: true, linkKind: "self" },
      nodes: [
        { serverId: "mbp", name: "My MacBook Pro", status: "online", enabled: true, linkKind: "self" },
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

  const text1 = visible(view);
  assert.match(text1, /Incomplete/);
  assert.match(text1, /Peer-to-peer mesh/);
  assert.match(text1, /Projects across hosts \(1\)/);
  assert.match(text1, /Default-allow · Host-level guardrail/);
  assert.equal(/Register repository/.test(text1), false);
  assert.match(text1, /Stale host registrations \(1\)/);
  assert.match(text1, /paseo host rm hst_dup_1/);
  assert.match(text1, /X-TOOL-8966/);
  assert.match(text1, /App only/);
  assert.match(text1, /App connected · Background route unavailable/);
  assert.match(text1, /Unreachable/);

  // Verify real mesh graph nodes are interactive and toggle cleanly to Matrix and back.
  const meshNodeBtn = view.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === "Mesh node My MacBook Pro");
  assert.ok(meshNodeBtn);
  await press(view, "Matrix view");
  await act(async () => { await flush(); });
  assert.match(visible(view), /Directed link matrix \(from → to\)/);
  await press(view, "Mesh view");
  await act(async () => { await flush(); });
  assert.match(visible(view), /Peer-to-peer mesh/);

  // Switch to Settings tab and verify no Google / Anchor / Teams controls or tabs exist.
  await press(view, "Settings");
  const settingsText = visible(view);
  assert.match(settingsText, /Pure Paseo full-mesh/);
  const buttonLabels = view.root.findAllByType("Pressable").map(node => node.props.accessibilityLabel ?? "");
  assert.equal(buttonLabels.some(label => /Google AgentMesh|Teams|Overview|Tasks|Anchor/i.test(label)), false);

  // Return to Machines and verify node merge helper honors priority.
  await press(view, "Machines");
  await act(async () => { await flush(); await flush(); });
  assert.match(visible(view), /Peer-to-peer mesh/);
  const merged = mergeClientPaseoNodes({
    self: { serverId: "mbp", name: "My MacBook Pro", status: "online", enabled: true, linkKind: "self" },
    daemonHosts: [{ serverId: "mac-a", name: "mac-a", status: "offline", enabled: true, linkKind: "daemon-linked" }],
    appHosts: [{ serverId: "mac-a", name: "mac-a", status: "online", enabled: true, linkKind: "app-only" }],
  });
  assert.equal(merged.find(n => n.serverId === "mac-a")?.status, "offline");
  const mbpBtn = view.root.findAllByType("Pressable").find(node => node.props.accessibilityLabel === "Select machine My MacBook Pro");
  assert.equal(mbpBtn?.props.accessibilityState?.selected, true);
});
