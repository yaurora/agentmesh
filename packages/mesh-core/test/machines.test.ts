import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgentMeshClient, MeshMachines, startInspectionBridge } from "../src/index.js";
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
    return { local, remote, node, client, machines, bridge, target: { port: bridge.address.port, token: tokenFile } };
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
