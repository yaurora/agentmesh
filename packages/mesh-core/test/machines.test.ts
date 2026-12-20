import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgentMeshClient, MeshMachines, MeshTaskStore, PeerLinks, startInspectionBridge, TaskCoordinator } from "../src/index.js";
import { startNode, MemoryHost } from "./seam.js";

async function legacyShare(a: Awaited<ReturnType<typeof meshPair>>["a"], projects: string[]) {
  const row = {
    local: a.local, peerId: a.remote, service: "paseo", localService: "paseo", phase: "accepted",
    requestId: crypto.randomUUID(), level: "unattended", name: a.remote, projects, history: [],
  };
  await writeFile(join(a.dir, "peer-links.json"), JSON.stringify([row]), { mode: 0o600 });
  return PeerLinks.open(a.client, "paseo", a.dir);
}

async function meshPair(t: TestContext) {
  const mk = async (local: string, remote: string) => {
    const node = await startNode(t, "tcp", local);
    node.catalog.mcp = [{ peer_id: remote, srv_name: "paseo" }];
    const dir = await mkdtemp(join(tmpdir(), `mesh-machines-${local}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const client = new AgentMeshClient({ dataDir: node.dataDir, transport: "tcp", port: (node.server.address() as any).port });
    client.start();
    t.after(() => client.stop());
    await t.waitFor(() => assert.equal(client.status().ready, true));
    const projects = ["alpha", "beta"];
    const machines = await MeshMachines.open(client, "paseo", dir, { getLocalProjects: () => projects });
    t.after(() => machines.stop());
    const host = new MemoryHost();
    const bridge = await startInspectionBridge({
      client, host, dataDir: dir, port: 0, allowedProjectIds: projects,
      machines, access: machines,
    });
    t.after(() => bridge.close());
    const tokenFile = await import("node:fs/promises").then(fs => fs.readFile(join(dir, "bridge.token"), "utf8"));
    return { dir, local, remote, node, client, machines, bridge, host, target: { port: bridge.address.port, token: tokenFile } };
  };
  const a = await mk("alpha", "beta");
  const b = await mk("beta", "alpha");
  a.node.targets.set("/mesh/beta/mcp/paseo", b.target);
  b.node.targets.set("/mesh/alpha/mcp/paseo", a.target);
  return { a, b };
}

test("introduction admits a machine but only receiver grants expose projects", async t => {
  const { a, b } = await meshPair(t);
  assert.equal(a.machines.admits("beta"), false);
  assert.deepEqual(a.machines.projectsFor("beta"), []);
  await assert.rejects(
    a.client.callMcp("beta", "paseo", "mesh_node_info", {}),
    (err: any) => err?.code === "FORBIDDEN" && err?.status === 403,
  );

  // Introduce both sides via app registry flow (peer challenge verified over mTLS)
  await a.machines.introduce({ local: "alpha", peerId: "beta", serverId: "srv-beta", name: "Beta", service: "paseo", method: "registry" });
  await b.machines.introduce({ local: "beta", peerId: "alpha", serverId: "srv-alpha", name: "Alpha", service: "paseo", method: "registry" });

  assert.equal(a.machines.admits("beta"), true);
  assert.deepEqual(a.machines.projectsFor("beta"), []);
  await a.machines.configure({ local: "alpha", peerId: "beta", projects: ["alpha"] });
  assert.deepEqual(a.machines.projectsFor("beta"), ["alpha"]);
  assert.equal(b.machines.admits("alpha"), true);
  const caps = await a.client.callMcp("beta", "paseo", "mesh_node_info", {}) as any;
  assert.equal(caps.runtime, "memory");
  const inspect = async () => await b.client.callMcp("alpha", "paseo", "mesh_node_info", {}) as any;
  assert.deepEqual((await inspect()).executionProjects, []);
  await a.machines.setProjectAccess("alpha", "alpha", [{ peerId: "beta", before: "read", after: "run" }]);
  assert.deepEqual((await inspect()).executionProjects, ["alpha"]);
});

test("notification fallback denies a peer that only claims a server ID until explicitly accepted locally", async t => {
  const { a, b } = await meshPair(t);
  const notifications: any[] = [];
  b.machines.onNotificationIntro(note => notifications.push(note));

  // Unsolicited accept-intro with a fabricated requestId must be rejected fail-closed!
  await assert.rejects(
    b.client.callMcp("alpha", "paseo", "mesh_machine_intro", {
      operation: "accept-intro", from: "beta", to: "alpha", service: "paseo", sourceService: "paseo",
      nonce: crypto.randomUUID(), requestId: crypto.randomUUID(),
    }),
    (err: any) => err?.code === "FORBIDDEN",
  );
  assert.equal(a.machines.admits("beta"), false);

  await a.machines.requestNotificationIntro({ local: "alpha", peerId: "beta", serverId: "srv-alpha", service: "paseo" });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].peerId, "alpha");
  // Claiming a serverId alone grants ZERO admission before local owner accepts
  assert.equal(b.machines.admits("alpha"), false);
  await assert.rejects(a.client.callMcp("beta", "paseo", "mesh_node_info", {}), (err: any) => err?.code === "FORBIDDEN");

  // Wrong requestId is rejected
  await assert.rejects(b.machines.acceptNotificationIntro({ local: "beta", peerId: "alpha", requestId: "00000000-0000-4000-8000-000000000000" }));

  // Owner opens the local notification and accepts on beta's own RPC
  await b.machines.acceptNotificationIntro({ local: "beta", peerId: "alpha", requestId: notifications[0].requestId });
  assert.equal(b.machines.admits("alpha"), true);
  assert.equal(a.machines.admits("beta"), true);
});

test("explicit removal revokes admission immediately, propagates to reachable hosts and persists tombstones", async t => {
  const { a, b } = await meshPair(t);
  await a.machines.introduce({ local: "alpha", peerId: "beta", serverId: "srv-beta", name: "Beta", service: "paseo", method: "registry" });
  await b.machines.introduce({ local: "beta", peerId: "alpha", serverId: "srv-alpha", name: "Alpha", service: "paseo", method: "registry" });
  assert.equal(a.machines.admits("beta"), true);
  assert.equal(b.machines.admits("alpha"), true);

  await a.machines.remove({ local: "alpha", peerId: "beta" });
  assert.equal(a.machines.admits("beta"), false);
  assert.equal(b.machines.admits("alpha"), false);
  assert.ok(a.machines.removed("alpha").some(r => r.peerId === "beta"));
  await assert.rejects(a.client.callMcp("beta", "paseo", "mesh_node_info", {}), (err: any) => err?.code === "FORBIDDEN");
});

test("removal survives stale notification acceptance, reload and registry reconnect", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  const { requestId } = await a.machines.requestNotificationIntro({ ...peer, serverId: "srv-alpha" });
  const tombstone = await a.machines.remove(peer);
  const message = { from: "beta", to: "alpha", service: "paseo", sourceService: "paseo", nonce: crypto.randomUUID(), requestId };
  const forbidden = { code: "FORBIDDEN", status: 403 };
  await assert.rejects(a.machines.receive("beta", { ...message, operation: "accept-intro" }), forbidden);
  await a.machines.stop();
  const restored = await MeshMachines.open(a.client, "paseo", a.dir);
  t.after(() => restored.stop());
  for (const operation of ["challenge", "notify-intro", "accept-intro"]) {
    await assert.rejects(restored.receive("beta", { ...message, operation }), forbidden);
  }
  await assert.rejects(restored.introduce(peer), forbidden);
  assert.equal(restored.admits("beta"), false);
  assert.deepEqual(restored.removed("alpha"), [tombstone]);
  await restored.clearRemoval("alpha", "beta");
  await restored.introduce(peer);
  assert.equal(restored.admits("beta"), true);
});

test("clearing removal cannot revive an accepted legacy link before fresh introduction", async t => {
  const { a } = await meshPair(t);
  await a.machines.stop();
  const legacyLinks = await legacyShare(a, ["legacy"]);
  t.after(() => legacyLinks.stop());
  const machines = await MeshMachines.open(a.client, "paseo", a.dir, { legacyLinks });
  assert.equal(machines.admits("beta"), true);
  const peer = { local: "alpha", peerId: "beta" };
  await machines.remove(peer);
  await machines.clearRemoval("alpha", "beta");
  assert.equal(machines.admits("beta"), false);
  assert.deepEqual(machines.projectsFor("beta"), []);
  await machines.stop();
  const reopened = await MeshMachines.open(a.client, "paseo", a.dir, { legacyLinks });
  t.after(() => reopened.stop());
  assert.equal(reopened.admits("beta"), false);
  assert.deepEqual(reopened.projectsFor("beta"), []);
  await reopened.introduce(peer);
  assert.equal(reopened.admits("beta"), true);
  assert.deepEqual(reopened.projectsFor("beta"), []);
  assert.deepEqual(legacyLinks.projectsFor("beta"), []);
});

test("oversized removal replies and persistence overflow cannot publish draft membership", async t => {
  const { a } = await meshPair(t);
  await a.machines.stop();
  const removed = Array.from({ length: 512 }, (_, i) => ({
    local: "alpha", peerId: "old" + i, removedAt: i, by: "alpha",
  }));
  await writeFile(join(a.dir, "mesh-machines.json"), JSON.stringify({ machines: [], removed }), { mode: 0o600 });
  const machines = await MeshMachines.open(a.client, "paseo", a.dir);
  t.after(() => machines.stop());
  let count: number;
  t.mock.method(a.client, "callMcp", async (_peer: string, _service: string, _name: string, args: { nonce: string }) => ({
    from: "beta", to: "alpha", ok: true, nonce: args.nonce, service: "paseo", sourceService: "paseo",
    removed: Array.from({ length: count }, () => ({ peerId: count === 513 ? "old1" : "new", by: "beta", removedAt: 1 })),
  }));
  for (count of [513, 1]) {
    await assert.rejects(machines.introduce({ local: "alpha", peerId: "beta" }));
    assert.equal(machines.admits("beta"), false);
    assert.equal(machines.removed("alpha").length, 512);
    assert.deepEqual(machines.list("alpha"), []);
  }
});

test("same-millisecond local removal supersedes a cleared tombstone and propagates its new time", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  const times: number[] = [];
  t.mock.method(Date, "now", () => 100);
  t.mock.method(a.client, "callMcp", async (_peer: string, _service: string, _name: string, args: { removedAt: number }) => {
    times.push(args.removedAt);
  });
  await a.machines.remove(peer);
  await a.machines.clearRemoval("alpha", "beta");
  const latest = await a.machines.remove(peer);
  assert.deepEqual(times, [100, 101]);
  assert.equal(latest.removedAt, 101);
  assert.deepEqual(a.machines.removed("alpha"), [latest]);
  assert.equal(a.machines.admits("beta"), false);
  await assert.rejects(a.machines.introduce(peer), { code: "FORBIDDEN" });
});

test("disconnection survives automatic introduction and scoped assignments cannot expand host access", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  await a.machines.introduce(peer);
  assert.equal(a.machines.blocksDispatch("unknown", "alpha"), true);
  assert.equal(a.machines.blocksDispatch("alpha", "alpha"), true);
  await assert.rejects(a.machines.configure({ ...peer, projects: ["unapproved"] }));
  await assert.rejects(a.machines.configure({ ...peer, skills: ["unavailable"] }));
  await a.machines.configure({ ...peer, projects: ["alpha"] });
  assert.deepEqual(a.machines.projectsFor("beta"), ["alpha"]);
  assert.equal(a.machines.blocksDispatch("beta", "alpha"), true);
  await a.machines.configure({ ...peer, executionProjects: ["alpha"] });
  assert.equal(a.machines.blocksDispatch("beta", "alpha"), false);
  assert.equal(a.machines.blocksDispatch("beta", "other"), true);
  await a.machines.configure({ ...peer, disconnected: true });
  assert.equal(a.machines.blocksDispatch("beta", "alpha"), true);
  await a.machines.introduce(peer);
  assert.equal(a.machines.list("alpha").length, 1);
  assert.equal(a.machines.admits("beta"), false);
  assert.deepEqual(a.machines.projectsFor("beta"), []);
  await a.machines.configure({ ...peer, disconnected: false });
  assert.deepEqual(a.machines.projectsFor("beta"), ["alpha"]);
  await a.machines.remove(peer);
  await assert.rejects(a.machines.configure({ ...peer, disconnected: false }));
  assert.equal(a.machines.admits("beta"), false);
});

test("introduction cannot widen a caller's legacy share to a different peer's project", async t => {
  const { a } = await meshPair(t);
  await a.machines.stop();
  const legacyLinks = await legacyShare(a, ["beta"]);
  t.after(() => legacyLinks.stop());
  const machines = await MeshMachines.open(a.client, "paseo", a.dir, {
    legacyLinks, getLocalProjects: () => ["alpha", ...legacyLinks.sharedProjects()],
  });
  t.after(() => machines.stop());
  const peer = { local: "alpha", peerId: "beta" };
  await machines.introduce(peer);
  assert.deepEqual(machines.projectsFor("beta"), ["beta"]);
  assert.deepEqual(legacyLinks.sharedProjects(), ["beta"]);
  await machines.configure({ ...peer, projects: [] });
  assert.deepEqual(machines.projectsFor("beta"), []);
  assert.deepEqual(legacyLinks.sharedProjects(), []);
  await assert.rejects(legacyLinks.allowsUnattended({ ...peer, service: "paseo" }, "beta"), { code: "FORBIDDEN" });
  await machines.remove(peer);
  await machines.clearRemoval("alpha", "beta");
  await machines.introduce(peer);
  assert.deepEqual(machines.projectsFor("beta"), []);
});

test("a conflicting installation cannot inherit a project's grant, and revocation works while the peer sleeps", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  await a.machines.introduce({ ...peer, serverId: "original" });
  await a.machines.configure({ ...peer, projects: ["alpha"] });
  await assert.rejects(a.machines.introduce({ ...peer, serverId: "different" }), { code: "FORBIDDEN" });
  a.node.catalog.mcp = [];
  await a.client.refresh();
  await a.machines.configure({ ...peer, projects: [] });
  await assert.rejects(a.machines.configure({ ...peer, projects: ["beta"] }), { code: "FORBIDDEN" });
  assert.deepEqual(a.machines.projectsFor("beta"), []);
});

test("a bridge bearer without an authenticated peer cannot read scoped projects", async t => {
  const { a } = await meshPair(t);
  const response = await fetch("http://127.0.0.1:" + a.target.port + "/mcp", {
    method: "POST", headers: { authorization: "Bearer " + a.target.token, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mesh_list_projects" } }),
  });
  assert.equal(response.status, 403);
});

test("inspection cannot return a project revoked during host lookup", async t => {
  const { a, b } = await meshPair(t);
  const peer = { local: "beta", peerId: "alpha" };
  await b.machines.introduce(peer);
  await b.machines.configure({ ...peer, projects: ["alpha"] });
  t.mock.method(b.host, "listProjects", async () => {
    await b.machines.configure({ ...peer, projects: [] });
    return [{ projectId: "alpha", name: "alpha" }];
  });
  await assert.rejects(a.client.callMcp("beta", "paseo", "mesh_list_projects", {}), { code: "FORBIDDEN" });
});

test("a revoked project invalidates recovery preflight while the receiver verifies the base", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  await a.machines.introduce(peer);
  await a.machines.configure({ ...peer, projects: ["alpha"], executionProjects: ["alpha"] });
  const tasks = new TaskCoordinator({
    client: a.client, host: a.host, store: await MeshTaskStore.open(a.dir), serviceName: "paseo",
    access: a.machines, allowedProjectIds: ["alpha"],
    recovery: [{ peerId: "beta", projectId: "alpha", repositoryId: "repo", mode: "portable" }],
  });
  t.after(() => tasks.stop());
  t.mock.method(a.host, "hasCommit", async () => {
    await a.machines.configure({ ...peer, projects: [] });
    return true;
  });
  await assert.rejects(tasks.receive("beta", "mesh_check_team", {
    meshTaskId: "preflight", assignment: { runId: crypto.randomUUID(), taskId: "task", revision: 1 },
    projectId: "alpha", repositoryId: "repo", base: "a".repeat(40), provider: "model", portable: true,
  }), { code: "FORBIDDEN" });
  assert.deepEqual(a.host.created, []);
  assert.deepEqual(a.host.spawns, []);
});

test("ambiguous legacy services cannot combine separate grants for one caller", async t => {
  const { a } = await meshPair(t);
  await a.machines.stop();
  const rows = ["alpha", "beta"].map(service => ({
    local: "alpha", peerId: "beta", service, localService: "paseo", phase: "accepted",
    requestId: crypto.randomUUID(), level: "unattended", name: "beta", projects: [service], history: [],
  }));
  await writeFile(join(a.dir, "peer-links.json"), JSON.stringify(rows), { mode: 0o600 });
  const links = await PeerLinks.open(a.client, "paseo", a.dir);
  t.after(() => links.stop());
  assert.deepEqual(links.projectsFor("beta"), []);
  assert.equal(links.admits("beta"), false);
  assert.deepEqual(links.sharedProjects(), []);
});

test("MS03-04: read access cannot start work, and restoring a share never restores its execution grant", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  await a.machines.introduce(peer);
  const config = { client: a.client, host: a.host, store: await MeshTaskStore.open(a.dir), serviceName: "paseo",
    access: a.machines, allowedProjectIds: ["alpha"] };
  const tasks = new TaskCoordinator(config);
  t.after(() => tasks.stop());
  const launch = (id: string) => tasks.receive("beta", "mesh_spawn_agent", {
    meshTaskId: id, projectId: "alpha", title: "Build", prompt: "Run", createWorktree: { action: "branch-off" },
  });
  await a.machines.configure({ ...peer, projects: ["alpha"] });
  assert.deepEqual(a.machines.projectsFor("beta"), ["alpha"]);
  await assert.rejects(launch("read"), { code: "FORBIDDEN" });
  assert.deepEqual(a.host.created, []);
  const permit = { ...peer, executionProjects: ["alpha"] };
  await a.machines.configure(permit);
  await launch("confirmed");
  await a.machines.configure({ ...peer, projects: [] });
  await a.machines.configure({ ...peer, projects: ["alpha"] });
  await assert.rejects(launch("revoked"), { code: "FORBIDDEN" });
  assert.equal(a.host.spawns.length, 1);
});

test("project access edits preserve other grants and refuse stale saves", async t => {
  const { a } = await meshPair(t);
  const peer = { local: "alpha", peerId: "beta" };
  await a.machines.introduce(peer);
  await a.machines.configure({ ...peer, projects: ["beta"], executionProjects: ["beta"] });
  const save = (before: "none" | "read" | "run", after: "none" | "read" | "run") =>
    a.machines.setProjectAccess("alpha", "alpha", [{ peerId: "beta", before, after }]);
  await save("none", "read");
  assert.ok(a.machines.blocksDispatch("beta", "alpha"));
  await save("read", "run");
  assert.ok(a.machines.canExecute("beta", "alpha"));
  await save("run", "none");
  await assert.rejects(save("read", "run"));
  assert.deepEqual(a.machines.projectsFor("beta"), ["beta"]);
  assert.ok(a.machines.canExecute("beta", "beta"));
});

test("new bindings grant no local execution and the receiver can veto a sender", async t => {
  const { a } = await meshPair(t);
  await a.machines.stop();
  const machines = await MeshMachines.open(a.client, "paseo", a.dir, { scopedProjects: ["alpha"], getLocalProjects: () => ["alpha"] });
  t.after(() => machines.stop());
  await machines.introduce({ local: "alpha", peerId: "beta" });
  assert.equal(machines.localAccess("alpha"), "none");
  await machines.setProjectAccess("alpha", "alpha", [{ peerId: "beta", before: "none", after: "run" }]);
  assert.equal(machines.canExecute("beta", "alpha"), false);
  assert.equal(machines.blocksDispatch("beta", "alpha"), false);
  await machines.setProjectAccess("alpha", "alpha", [{ peerId: "alpha", before: "none", after: "run" }]);
  assert.equal(machines.canExecute("beta", "alpha"), true);
  await machines.setProjectAccess("alpha", "alpha", [{ peerId: "alpha", before: "run", after: "read" }]);
  assert.equal(machines.canExecute("beta", "alpha"), false);
});

test("legacy pairing cannot grant access to a newly bound project", async t => {
  const { a } = await meshPair(t);
  await a.machines.stop();
  const legacyLinks = await legacyShare(a, ["legacy", "alpha"]);
  t.after(() => legacyLinks.stop());
  const machines = await MeshMachines.open(a.client, "paseo", a.dir, {
    legacyLinks, scopedProjects: ["alpha"], getLocalProjects: () => ["legacy", "alpha"],
  });
  t.after(() => machines.stop());
  assert.ok(machines.blocksDispatch("beta", "alpha"));
  assert.deepEqual(machines.projectsFor("beta"), ["legacy"]);
  await machines.setProjectAccess("alpha", "alpha", [{ peerId: "alpha", before: "none", after: "run" }]);
  assert.equal(machines.canExecute("beta", "alpha"), false);
  await machines.setProjectAccess("alpha", "alpha", [{ peerId: "beta", before: "none", after: "run" }]);
  assert.equal(machines.blocksDispatch("beta", "alpha"), false);
  assert.equal(machines.canExecute("beta", "alpha"), true);
  assert.equal(machines.canExecute("beta", "legacy"), true);
});
