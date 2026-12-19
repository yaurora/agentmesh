import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { artifactDigest, checkBuild, serverEntry } from "../../scripts/paseo-build.mjs";

test("standalone release packs all runtime entries without a workspace or lifecycle scripts", t => {
  const cwd = mkdtempSync(join(tmpdir(), "mesh-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const build = JSON.parse(execFileSync(process.execPath, [resolve("scripts/package-paseo.mjs"), cwd]));
  const read = file => readFileSync(join(cwd, file), "utf8");
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "@agentmesh/paseo");
  assert.equal(build.version, pkg.version);
  assert.equal(read("README.md"), read("OVERVIEW.md"));
  assert.match(build.revision, /^[a-f0-9]{40}(-dirty)?$/);
  assert.equal(read("index.server.ts"), serverEntry(build));
  const installed = mkdtempSync(join(tmpdir(), "mesh-installed-"));
  t.after(() => rmSync(installed, { recursive: true, force: true }));
  cpSync(cwd, installed, { recursive: true });
  const message = "agentmesh-build " + JSON.stringify(build);
  assert.equal(checkBuild(cwd, installed, message).status, "match");
  assert.equal(checkBuild(cwd, installed, undefined).status, "unknown");
  assert.equal(checkBuild(cwd, installed, "agentmesh-build {}").status, "unknown");
  rmSync(join(installed, "client", "mesh-screen.tsx"));
  assert.equal(checkBuild(cwd, installed, message).status, "mismatch");
  const stale = { ...build, sha256: artifactDigest(installed, "index.server.ts") };
  writeFileSync(join(installed, "index.server.ts"), serverEntry(stale));
  assert.equal(checkBuild(cwd, installed, "agentmesh-build " + JSON.stringify(stale)).status, "mismatch");
  cpSync(cwd, installed, { recursive: true });
  assert.equal(checkBuild(cwd, installed, "agentmesh-build " + JSON.stringify(stale)).status, "mismatch");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.scripts, undefined);
  // A user-level allowlist exported by npm test is invalid as a nested install flag.
  const env = { ...process.env };
  delete env.npm_config_allow_scripts;
  const npm = args => execFileSync(process.execPath, [process.env.npm_execpath, ...args, "--ignore-scripts"], {
    cwd, env, encoding: "utf8",
  });
  npm(["ci", "--omit=dev", "--no-audit"]);
  const [{ files }] = JSON.parse(npm(["pack", "--dry-run", "--json"]));
  const manifest = JSON.parse(read("paseo-plugin.json"));
  for (const path of ["index.server.ts", "index.client.tsx", "paseo-plugin.json", "OVERVIEW.md",
    "server/agentmesh.js", "client/mesh-screen.tsx", "shared/discovery.ts", "npm-shrinkwrap.json",
    ...manifest.media]) {
    assert.ok(files.some(file => file.path === path), path);
  }
  assert.doesNotMatch(read("OVERVIEW.md"), /paseo plugin add|npm i|—|!\[/i);
  assert.doesNotMatch(read("server/agentmesh.js"), /from ["']@agentmesh\/core/);
});

test("a Git install verifies the checkout payload independently of local Git metadata", t => {
  const root = mkdtempSync(join(tmpdir(), "mesh-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = join(root, "package");
  const checkout = join(root, "checkout");
  mkdirSync(candidate);
  writeFileSync(join(candidate, "index.client.tsx"), "original");
  const build = { version: "1.0.0", revision: "a".repeat(40), sha256: artifactDigest(candidate) };
  writeFileSync(join(candidate, "index.server.ts"), serverEntry(build));
  const message = "agentmesh-build " + JSON.stringify(build);
  cpSync(candidate, checkout, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  assert.equal(checkBuild(candidate, checkout, message).status, "match");
  writeFileSync(join(checkout, "index.client.tsx"), "different");
  assert.equal(checkBuild(candidate, checkout, message).status, "mismatch");
});

import { serverHost } from "./host.mjs";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";

test("the delivery preview requires an authorized current run and never derives acceptance from a team plan", async t => {
  const node = await startNode(t, "tcp", "owner");
  const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["app"] };
  const host = await serverHost(t, node.dataDir, { settings });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  const { tools } = await host.open();
  const result = await host.execute(tools.find(tool => tool.name === "mesh_plan_run"), {
    title: "Sign in", members: [{ id: "api", role: "Developer", peerId: "worker" }],
    tasks: [{ id: "add", title: "Implement", memberId: "api", projectId: "app" }],
  });
  assert.equal(result.isError, false, result.text);
  const { id: runId, revision } = result.structuredContent;
  const request = { runId, revision };
  const before = node.requests.length;
  assert.deepEqual(await host.rpc("mesh.release-preview", request), { status: "unverified", drafts: [] });
  assert.equal(node.requests.length, before);
  await assert.rejects(host.rpc("mesh.release-preview", { runId, revision: revision + 1 }));
  await assert.rejects(host.rpc("mesh.release-preview", { ...request, action: "publish" }));
  await host.update({ ...settings, allowedProjectIds: [] });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  await assert.rejects(host.rpc("mesh.release-preview", request));
});

test("wide and compact delivery views show revision evidence and never offer a publication action", async t => {
  const { entry } = await import("./host.mjs");
  const { act, createElement: h } = await import("react");
  const { create } = await import("react-test-renderer");
  const query = await import("@tanstack/react-query");
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  query.notifyManager.setScheduler(queueMicrotask);
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const run = { id: "e9512b0a-bbdd-47e8-b4f8-82135f1477c1", revision: 1, owner: "peer", lead: "lead",
    title: "Release", total: 1, completed: 1, workspaceId: "ws", members: [], tasks: [] };
  const props = { host: { id: "host" }, workspaceId: "ws", theme: { colors: { foreground: "#111",
    foregroundMuted: "#333", accent: "#00a", statusWarning: "#770", surface2: "#eee" } } };
  let send, panel, view;
  const contribute = entry("index.client.tsx", {
    "@tanstack/react-query": query,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView" },
    "@getpaseo/plugin/client": {
      useWorkspace: (_, select) => select({ id: "ws" }),
      useSubscription: (_, __, dispatch) => { send = dispatch; return { status: "live" }; },
      useRpc: contract => async input => {
        assert.equal(contract.name, "mesh.release-preview");
        assert.deepEqual(input, { runId: run.id, revision: run.revision });
        const base = "a".repeat(40), head = "b".repeat(40);
        return contract.output.parse({ status: "verified", drafts: [{ title: "Integrate", branch: "mesh/feature",
          candidateDigest: "c".repeat(64), projectId: "repo", body: "Verified login on mobile", base, head, ready: true }] });
      },
    },
  });
  const empty = () => () => {};
  const cleanup = contribute({ addScreen: empty, addSidebarHeaderItem: empty, addComposerPillItem: empty,
    addComposerItem: empty, addWorkspacePanel(item) { panel = item.Component; return empty(); },
    onNotificationOpen: empty, addSettingsScreen: empty });
  t.after(async () => { await act(async () => view?.unmount()); client.clear(); cleanup(); });
  for (const compact of [true, false]) {
    await act(async () => { view = create(h(query.QueryClientProvider, { client },
      h(panel, { ...props, layout: { compact } }))); });
    await act(async () => send({ tasks: [], runs: [run] }));
    const buttons = () => view.root.findAllByType("Pressable");
    await act(async () => buttons().find(n => n.props.accessibilityLabel === "Run tools").props.onPress());
    await act(async () => buttons().find(n => n.props.accessibilityLabel === "Delivery").props.onPress());
    const text = () => view.root.findAllByType("Text").map(n => n.children.join("")).join(" ");
    await t.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
      assert.match(text(), /Verified login on mobile/);
    });
    assert.match(text(), /broker/i);
    assert.ok(!buttons().some(n => /publish|deploy|merge/i.test(n.props.accessibilityLabel)));
    await act(async () => send({ tasks: [], runs: [] }));
    assert.doesNotMatch(text(), /Verified login/);
    await act(async () => view.unmount());
  }
});

import { MeshTaskStore } from "../../packages/mesh-core/dist/src/index.js";

test("the Paseo inspector follows lost and reconciled push receipts without issuing a second write", async t => {
  const node = await startNode(t, "tcp", "lead");
  const home = mkdtempSync(join(tmpdir(), "mesh-effects-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "plugins", "agentmesh");
  const base = "a".repeat(40), head = "b".repeat(40), candidateDigest = "c".repeat(64);
  let writes = 0;
  const broker = {
    async releasePlan(operatorId, runId) {
      assert.equal(operatorId, "owner");
      return { runId, candidateDigest, expiresAt: expires, policyRevision: 1,
        actions: [{ id: "push", kind: "push", projectId: "shop", base, head, target: "main", after: [],
          peerId: "broker", service: "forge.local", method: "POST", path: "/refs" }] };
    },
    verifiedGate(runId) { return { runId, candidateDigest, ready: true, revision: 1, stage: "integration",
      repositories: [{ projectId: "shop", base, head }], orderedTaskIds: ["fix"],
      criteria: [{ id: "retry", status: "passed", cells: [{ id: "unit", status: "passed" }] }] }; },
    async preflight() { return { allowed: true, protected: true, enforcesRevision: true, base, head }; },
    async execute() { writes++; throw new Error("Lost receipt"); },
    async lookup(operationId) { return { operationId, id: "confirmed", status: "accepted" }; },
  };
  const expires = Date.now() + 60_000;
  const store = await MeshTaskStore.open(dir, broker);
  const run = await store.runs.create("lead", "agent", null, { title: "Checkout",
    members: [{ id: "dev", role: "Dev", peerId: "studio" }],
    tasks: [{ id: "fix", title: "Fix", memberId: "dev", projectId: "shop", criteria: ["Prevent duplicates"], requires: [] }] });
  const { digest, intent } = await store.releases.preview("owner", run.id, "push");
  await store.releases.approve("owner", run.id, "push", digest);
  async function inspect() {
    const server = await serverHost(t, node.dataDir, { home, settings: {
      nodeTransport: "tcp", nodePort: node.server.address().port, allowedProjectIds: ["shop"],
    } });
    await t.waitFor(async () => assert.equal((await server.rpc("mesh.status")).ready, true));
    let current;
    const stop = await server.subscribe("mesh.events", snapshot => { current = snapshot.runs[0]?.tasks[0]; });
    await t.waitFor(() => assert.ok(current));
    const report = await server.rpc("mesh.run-result", { runId: run.id, revision: run.revision });
    await stop();
    await server.dispose();
    return { current, report };
  }
  const before = await inspect();
  assert.equal(before.current.pendingEffect.operationId, intent.operationId);
  assert.equal(before.report.owner, "owner");
  assert.equal(before.report.verified, false);
  assert.match(before.report.next, /Reconcile/);
  const resumed = await MeshTaskStore.open(dir, broker);
  await resumed.releases.reconcile("owner", run.id, "push");
  const after = await inspect();
  assert.equal(after.current.pendingEffect, undefined);
  assert.doesNotMatch(after.report.next, /Reconcile/);
  assert.equal(after.report.verified, false);
  assert.equal(writes, 1);
});
