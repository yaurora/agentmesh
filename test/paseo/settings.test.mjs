import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { serverHost, entry } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("host setup RPCs use the saved endpoints, binary versions and actual static config", async t => {
  const node = await startNode(t, "tcp");
  const nodeConfigPath = join(node.dataDir, "agentmesh-node.yaml");
  const settings = {
    nodeTransport: "tcp", nodePort: node.server.address().port, nodeConfigPath,
    mcpServiceName: "build", a2aServiceName: "build-chat",
  };
  const host = await serverHost(t, node.dataDir, {
    settings, async execCommand(command, args) {
      assert.deepEqual(args, ["--version"]);
      return { stdout: command === "paseo" ? "0.21.3" : "agentmesh-node version v1.2.3" };
    },
  });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  const { yaml } = await host.rpc("mesh.generate-node-config");
  assert.ok(yaml.includes(host.tokenFile));
  assert.ok(yaml.includes(":" + host.bridgePort + "/mcp"));
  await writeFile(nodeConfigPath, yaml);
  const { checks } = await host.rpc("mesh.doctor");
  assert.ok(checks.length >= 5 && checks.every(check => check.ok));
  assert.match(JSON.stringify(checks), /1\.2\.3/);
  assert.equal(host.definition.schema.safeParse({ mcpServiceName: "one", a2aServiceName: "one" }).success, false);
});

test("Doctor recognizes upstream node development builds without accepting them as Paseo versions", async t => {
  const node = await startNode(t, "unix");
  let stdout;
  const host = await serverHost(t, node.dataDir, { async execCommand() { return { stdout }; } });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  for (const expected of ["devel", "devel-2cd63a294023-dirty", "v0.0.0-20261214082148-2cd63a294023+dirty"]) {
    stdout = `agentmesh-node version ${expected}\n`;
    const { checks } = await host.rpc("mesh.doctor");
    assert.deepEqual(checks.find(row => row.check === "agentmesh-node"),
      { check: "agentmesh-node", ok: true, detail: expected });
    assert.equal(checks.find(row => row.check === "paseo").ok, false);
  }
  stdout = "agentmesh-node version devel-unknown";
  const { checks } = await host.rpc("mesh.doctor");
  assert.equal(checks.find(row => row.check === "agentmesh-node").ok, false);
});

import { act, createElement as h } from "react";
import * as query from "@tanstack/react-query";
import { create } from "react-test-renderer";
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

test("compact and wide settings keep drafts on conflicts, reset invalid values, and copy saved config", async t => {
  const host = await serverHost(t);
  const actions = [];
  query.notifyManager.setScheduler(queueMicrotask);
  const client = new query.QueryClient();
  const api = {
    projects: { list: async () => ({ projects: [{ projectId: "repo", projectDisplayName: "Checkout" }] }) },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }, { provider: "pi", available: true }] }),
      listModels: async provider => ({ models: [{ id: provider + "-model" }] }),
    },
  };
  const ui = Object.fromEntries(["SettingsCard", "SettingsSection", "SettingsInput", "SettingsSelect",
    "SettingsAction", "SettingsRow", "SettingsSwitch", "ScrollView"].map(name => [name, name]));
  let state = { status: "loading" };
  let screen, tree;
  const add = () => () => {};
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View" },
    "@getpaseo/plugin/client/ui": {
      ...ui, copyText: async value => actions.push(value), useToast: () => ({ show: msg => actions.push(msg), error: assert.fail }),
    },
    "@getpaseo/plugin/client": {
      usePaseo: () => api,
      useSubscription: () => ({ status: "live" }),
      useSettings: () => state,
      useRpc: () => async () => ({ yaml: "services: []" }),
    },
  })({ onNotificationOpen: add, addWorkspacePanel: add, addComposerPillItem: add, addSettingsScreen(item) { screen = item; return () => {}; }, addScreen: add, addComposerItem: add, addSidebarHeaderItem: add });
  t.after(async () => { await act(() => tree?.unmount()); client.clear(); dispose(); });
  const render = async compact => act(async () => {
    const view = h(query.QueryClientProvider, { client }, h(screen.Component, { host: { id: "a" }, layout: { compact }, theme: { colors: {} } }));
    if (tree) tree.update(view);
    else tree = create(view);
  });
  const action = label => tree.root.findAllByType("SettingsAction").find(item => item.props.actionLabel === label);
  assert.equal(screen.id, "mesh-settings");
  await render(true);
  assert.match(JSON.stringify(tree.toJSON()), /Loading/);
  state = { status: "invalid", reset: () => actions.push("reset") };
  await render(true);
  await act(() => { action("Reset").props.onPress(); });
  const save = async (values, revision) => { actions.push([values.bridgePort, revision]); return false; };
  state = { status: "ready", revision: "1", values: host.definition.schema.parse({}), save };
  await render(true);
  const input = () => tree.root.findAllByType("SettingsInput").find(item => item.props.label === "Bridge port");
  assert.equal(input(), undefined);
  await act(() => action("Set up coordination").props.onPress());
  assert.ok(action("Save").props.disabled);
  await act(() => action("Discard setup").props.onPress());
  assert.equal(host.definition.schema.safeParse({ coordination: { authority: "x",
    projects: ["shop","other"].map(repositoryId => ({ peerId: "x", projectId: "repo", repositoryId })) } }).success, false);
  await act(() => action("Advanced").props.onPress());
  await act(() => { input().props.onChangeText("70000"); });
  assert.ok(action("Save").props.disabled);
  await act(() => { input().props.onChangeText("7890"); });
  await act(async () => action("Save").props.onPress());
  state = { ...state, revision: "2" };
  await render(false);
  assert.equal(input().props.initialValue, "7890");
  assert.match(JSON.stringify(tree.toJSON()), /changed/);
  await act(async () => action("Copy YAML").props.onPress());
  await act(() => action("Choose").props.onPress());
  const project = tree.root.findAllByType("SettingsSwitch").find(item => item.props.label === "Checkout");
  assert.ok(project);
  await act(() => project.props.onValueChange(true));
  const select = label => tree.root.findAllByType("SettingsSelect").find(item => item.props.label === label);
  await act(() => select("Model").props.onValueChange("codex-model"));
  await act(() => select("Agent provider").props.onValueChange("pi"));
  assert.equal(select("Model").props.value, "");
  assert.deepEqual(actions.slice(0, 3), ["reset", [7890, "1"], "services: []"]);
});

test("Diagnostics requires a repair gesture and treats only absent optional A2A as a hint", async t => {
  const host = await serverHost(t);
  const values = host.definition.schema.parse({});
  const client = new query.QueryClient();
  const requests = [];
  const checks = [
    { check: "a2a://paseo", ok: false, optional: true, detail: "A2A missing" },
    { check: "Node connection", ok: false, detail: "Address mismatch" },
  ];
  const api = { projects: { list: async () => ({ projects: [] }) },
    providers: { listAvailable: async () => ({ providers: [] }) } };
  const add = () => () => {};
  let screen, tree;
  const dispose = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View" },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "SettingsCard", SettingsSection: "SettingsSection", SettingsInput: "SettingsInput",
      SettingsSelect: "SettingsSelect", SettingsAction: "SettingsAction", SettingsRow: "SettingsRow",
      SettingsSwitch: "SettingsSwitch", ScrollView: "ScrollView", useToast: () => ({ error: assert.fail }),
    },
    "@getpaseo/plugin/client": {
      usePaseo: () => api, useSubscription: () => ({ status: "live" }),
      useSettings: () => ({ status: "ready", revision: "1", values }),
      useRpc: contract => async input => {
        if (contract.name === "mesh.doctor") return { checks };
        if (contract.name !== "mesh.repair-node") return {};
        if (input.action === "repair") { requests.push(input); return { state: "repairing" }; }
        return { state: requests.length ? "connected" : "available" };
      },
    },
  })({ onNotificationOpen: add, addWorkspacePanel: add, addComposerPillItem: add, addScreen: add,
    addComposerItem: add, addSidebarHeaderItem: add, addSettingsScreen(item) { screen = item; return () => {}; } });
  t.after(async () => { await act(() => tree?.unmount()); client.clear(); dispose(); });
  await act(async () => {
    tree = create(h(query.QueryClientProvider, { client }, h(screen.Component,
      { host: { id: "local" }, layout: { compact: false }, theme: { colors: {} } })));
  });
  const action = label => tree.root.findAllByType("SettingsAction").find(x => x.props.actionLabel === label);
  const row = label => tree.root.findAllByType("SettingsRow").find(x => x.props.label === label)?.props;
  await act(async () => action("Run checks").props.onPress());
  assert.match(row("a2a://paseo").hint, /Optional.*MCP/);
  assert.equal(row("a2a://paseo").error, null);
  assert.equal(row("Node connection").error, "Address mismatch");
  assert.deepEqual(requests, []);
  await act(async () => action("Repair connection").props.onPress());
  assert.deepEqual(requests, [{ action: "repair", confirm: true }]);
  assert.match(row("Connection restored").hint, /original node.*router/);
  assert.equal(action("Repair connection"), undefined);
});
