import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgentMeshClient, MeshMachines, PeerLinks, startInspectionBridge } from "../src/index.js";
import { startNode, MemoryHost } from "./seam.js";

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
    return { dir, local, remote, node, client, machines, bridge, target: { port: bridge.address.port, token: tokenFile } };
  };
  const a = await mk("alpha", "beta");
  const b = await mk("beta", "alpha");
  a.node.targets.set("/mesh/beta/mcp/paseo", b.target);
  b.node.targets.set("/mesh/alpha/mcp/paseo", a.target);
  return { a, b };
}

test("unintroduced peers are denied at the bridge, then admitted across all local projects once introduced", async t => {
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
  assert.deepEqual(a.machines.projectsFor("beta"), ["alpha", "beta"]);
  assert.equal(b.machines.admits("alpha"), true);
  const caps = await a.client.callMcp("beta", "paseo", "mesh_node_info", {}) as any;
  assert.equal(caps.runtime, "memory");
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
  const legacyLinks = await PeerLinks.open(a.client, "paseo", a.dir);
  t.after(() => legacyLinks.stop());
  t.mock.method(legacyLinks, "admits", () => true);
  t.mock.method(legacyLinks, "projectsFor", () => ["legacy"]);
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
