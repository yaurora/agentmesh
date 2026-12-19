import { openWorkspaceTasks, workspaceScan } from "./client-host.mjs";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

test("a planning-only run cannot claim verification, private projects and revoked runs return no history", async t => {
  const node = await startNode(t, "tcp");
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["alpha"] };
  const server = await serverHost(t, node.dataDir, { settings });
  await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
  const { tools } = await server.open();
  const plan = tools.find(tool => tool.name === "mesh_plan_run");
  assert.ok(plan);
  const result = await server.execute(plan, {
    title: "Sign in", members: [{ id: "developer", role: "Implement", peerId: "builder" }],
    tasks: [{ id: "feature", title: "Login", projectId: "alpha", memberId: "developer" }],
  });
  assert.equal(result.isError, false, result.text);
  const input = { action: "inspect", runId: result.structuredContent.id, projectId: "alpha" };
  const read = options => server.rpc("mesh.knowledge", { ...input, ...options });
  const file = join(dirname(server.tokenFile), "knowledge.json");
  await writeFile(file, "{");
  await assert.rejects(read(), /knowledge store/i);
  await writeFile(file, JSON.stringify({ schema: 1, lessons: [] }));
  const current = await read();
  assert.equal(current.metrics.length, 9);
  assert.ok(current.metrics.every(metric => metric.value === null));
  assert.deepEqual(current.lessons, []);
  assert.equal(current.source, null);
  await assert.rejects(read({ action: "propose", claim: "It worked", kind: "fix", expiresAt: Date.now() + 60_000, digest: "a".repeat(64) }));
  await assert.rejects(read({ projectId: "private" }));
  const scheduled = await server.execute(tools.find(tool => tool.name === "mesh_plan_run"), {
    title: "Sign in", members: [{ id: "developer", role: "Implement", peerId: "builder", provider: "codex" }],
    tasks: [{ id: "feature", title: "Login", projectId: "alpha", memberId: "developer",
      baseCommit: "b".repeat(40), criteria: ["Login succeeds"] }],
    schedule: { source: "product", digest: "c".repeat(64), maxParallel: 1,
      requirements: [{ id: "R1", text: "Support login", criteria: ["Login succeeds"] }] },
  });
  assert.equal(scheduled.isError, false, scheduled.text);
  const report = await read({ runId: scheduled.structuredContent.id });
  const coverage = report.metrics.find(metric => metric.id === "coverage");
  assert.equal(coverage.denominator, 1);
  assert.equal(coverage.value, 0);
  assert.deepEqual(coverage.changeIds, [scheduled.structuredContent.id]);
  await server.update({ ...settings, allowedProjectIds: [] });
  await assert.rejects(read());
});

import { act, createElement as h } from "react";
import { create } from "react-test-renderer";
import * as query from "@tanstack/react-query";
import { entry } from "./host.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
query.notifyManager.setScheduler(queueMicrotask);

test("compact knowledge view keeps missing spend unavailable and clears evidence on host switch", async t => {
  let push, panel, root;
  const runId = "e21c13fe-15d3-42c2-a447-aa32011176c1";
  const buttons = label => root.root.findAllByType("Pressable").find(p => p.props.accessibilityLabel === label);
  const text = () => root.root.findAllByType("Text").map(p => p.children.join("")).join(" ");
  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", SettingsInput: "SettingsInput", SettingsSelect: "SettingsSelect" },
    "@getpaseo/plugin/client": {
      useWorkspace: (id, select) => select({ projectId: "alpha", id, name: "Workspace" }),
      useSubscription: (contract, input, onEvent) => {
        push = run => onEvent(contract.event.parse({ tasks: [], runs: [run] }));
        return { status: "live" };
      },
      useRpc: contract => async () => contract.name === "mesh.delivery" ? workspaceScan() : contract.name === "mesh.knowledge" ? contract.output.parse({
        observedAt: Date.now(), from: 0, windowMs: 604800000, source: { head: "a".repeat(40), digest: "a".repeat(64) },
        metrics: [{ id: "cost", name: "Cost per accepted change", unit: "USD", value: null,
          numerator: null, denominator: 0, missing: 1, event: "closed", changeIds: [runId] }],
        lessons: [{ id: runId, status: "approved", claim: "Replace obsolete grant.", kind: "decision", version: 2,
          expiresAt: Date.now() + 10000, revisions: ["abc"], sources: [{ id: runId, digest: "a".repeat(64) }] }],
      }) : undefined,
    },
  });
  const skip = () => () => {};
  const cleanup = contribute({
    addWorkspacePanel: item => { panel = item.Component; return () => {}; },
    addComposerItem: skip, addSettingsScreen: skip, addScreen: skip, addSidebarHeaderItem: skip,
    addComposerPillItem: skip, onNotificationOpen: skip,
  });
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(async () => {
    await act(async () => root?.unmount());
    await cleanup();
    client.clear();
  });
  async function render(id) {
    const ui = h(query.QueryClientProvider, { client }, h(panel, {
      host: { id }, workspaceId: "w", layout: { compact: true }, theme: { colors: {} },
    }));
    await act(async () => { if (root) root.update(ui); else root = create(ui); });
    await openWorkspaceTasks(root);
  }
  await render("one");
  await act(async () => push({
    id: runId, revision: 1, title: "Change", owner: "lead", lead: "A", workspaceId: "w",
    completed: 0, total: 1, members: [{ id: "dev", role: "dev", peerId: "peer" }],
    tasks: [{ id: "task", title: "Task", memberId: "dev", state: "ready", projectId: "alpha", attempts: [], requires: [], waiting: [] }],
  }));
  await act(async () => buttons("Run tools").props.onPress());
  await act(async () => buttons("Knowledge and outcomes").props.onPress());
  await t.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.match(text(), /Replace obsolete grant/);
  });
  assert.match(text(), /Cost per accepted change · Unavailable/);
  await act(async () => buttons("Cost per accepted change").props.onPress());
  assert.match(text(), /Missing · 1/);
  const draft = () => root.root.findAllByType("SettingsInput").find(field => field.props.label.startsWith("Lesson without"));
  await act(async () => draft().props.onChangeText("a".repeat(481)));
  assert.match(text(), /480 characters/);
  await act(async () => draft().props.onChangeText(" " + "a".repeat(480)));
  assert.ok(buttons("Propose for 30 days"));
  await act(async () => buttons("Revoke").props.onPress());
  await t.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(draft().props.initialValue.trim().length, 480);
  });
  await render("two");
  assert.doesNotMatch(text(), /Replace obsolete grant/);
});
