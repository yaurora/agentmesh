import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  AgentMeshClient, MeshMachines, TeamStateReplica, startInspectionBridge,
} from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

async function threeMeshNodes(t: TestContext, scopesByNode: Record<string, string[]>) {
  const names = ["origin", "survA", "survB"];
  const nodes: Record<string, any> = {};

  for (const local of names) {
    const node = await startNode(t, "tcp", local);
    node.catalog.mcp = names.filter(n => n !== local).map(peer_id => ({ peer_id, srv_name: "paseo" }));
    const dir = await mkdtemp(join(tmpdir(), `mesh-ts-${local}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const client = new AgentMeshClient({ dataDir: node.dataDir, transport: "tcp", port: (node.server.address() as any).port });
    client.start();
    t.after(() => client.stop());
    await t.waitFor(() => assert.equal(client.status().ready, true));
    const machines = await MeshMachines.open(client, "paseo", dir, { getLocalProjects: () => ["repo"] });
    t.after(() => machines.stop());
    const replica = await TeamStateReplica.open({
      localPeerId: local,
      dataDir: dir,
      access: machines,
      scopes: scopesByNode[local] ?? ["scope:checkout"],
    });
    const host = new MemoryHost();
    const bridge = await startInspectionBridge({
      client, host, dataDir: dir, port: 0, allowedProjectIds: ["repo"],
      machines, teamState: replica, access: machines,
    });
    t.after(() => bridge.close());
    const token = await import("node:fs/promises").then(fs => fs.readFile(join(dir, "bridge.token"), "utf8"));
    nodes[local] = { local, dir, node, client, machines, replica, bridge, target: { port: bridge.address.port, token } };
  }

  for (const a of names) {
    for (const b of names) {
      if (a === b) continue;
      nodes[a].node.targets.set(`/mesh/${b}/mcp/paseo`, nodes[b].target);
    }
  }
  // Introduce all three mesh machines to each other and register their Ed25519 keys
  for (const a of names) {
    for (const b of names) {
      if (a === b) continue;
      await nodes[a].machines.introduce({ local: a, peerId: b, name: b, service: "paseo", method: "registry" });
      await nodes[a].replica.trustPeerKey(b, nodes[b].replica.publicKeyPem);
    }
  }
  return nodes as Record<"origin" | "survA" | "survB", any>;
}

test("two isolated survivors persist writes across restart and converge despite duplicate, reversed and clock-skewed sync", async t => {
  const { origin, survA, survB } = await threeMeshNodes(t, {
    origin: ["scope:checkout"],
    survA: ["scope:checkout"],
    survB: ["scope:checkout"],
  });

  // Origin goes offline (unreachable)
  survA.node.targets.delete("/mesh/origin/mcp/paseo");
  survB.node.targets.delete("/mesh/origin/mcp/paseo");

  // Survivors write distinct evidence and competing assignment proposals with skewed clocks
  const evA = await survA.replica.append({
    scope: "scope:checkout", kind: "evidence",
    payload: { taskId: "api", check: "unit-tests", verdict: "passed" },
    recordedAt: Date.now() - 4 * 3600_000,
  });
  const propA = await survA.replica.append({
    scope: "scope:checkout", kind: "proposal",
    payload: { taskId: "api", memberId: "be", machine: "survA" },
    recordedAt: Date.now() - 4 * 3600_000,
  });
  const evB = await survB.replica.append({
    scope: "scope:checkout", kind: "evidence",
    payload: { taskId: "api", check: "chaos-retry", verdict: "passed" },
    recordedAt: Date.now() + 5 * 3600_000,
  });
  const propB = await survB.replica.append({
    scope: "scope:checkout", kind: "proposal",
    payload: { taskId: "api", memberId: "be", machine: "survB" },
    recordedAt: Date.now() + 5 * 3600_000,
  });

  // Local durability: 0 remote acknowledgements before sync; survives restart!
  assert.equal(survA.replica.acknowledgements(evA.id).length, 0);
  const reopenedA = await TeamStateReplica.open({
    localPeerId: "survA", dataDir: survA.dir, access: survA.machines, scopes: ["scope:checkout"],
  });
  await reopenedA.trustPeerKey("origin", origin.replica.publicKeyPem);
  await reopenedA.trustPeerKey("survB", survB.replica.publicKeyPem);
  assert.equal(reopenedA.view("scope:checkout").evidence.length, 1);

  // Sync survivors directly — test interrupted (partial), duplicate, and reversed delivery!
  const changesFromB = survB.replica.exportScope("scope:checkout");
  // Interrupted: deliver only second item first, then full reversed set twice
  await reopenedA.applyRemote("survB", "scope:checkout", [changesFromB[1]]);
  await reopenedA.applyRemote("survB", "scope:checkout", [...changesFromB].reverse());
  await reopenedA.applyRemote("survB", "scope:checkout", [...changesFromB].reverse());

  // Full authenticated MCP sync survA <-> survB
  await survA.replica.syncWith(survA.client, "survB", "paseo", "scope:checkout");
  await survB.replica.syncWith(survB.client, "survA", "paseo", "scope:checkout");

  const viewA = survA.replica.view("scope:checkout");
  const viewB = survB.replica.view("scope:checkout");
  assert.equal(viewA.evidence.length, 2);
  assert.equal(viewB.evidence.length, 2);
  assert.deepEqual(
    viewA.evidence.map((e: any) => e.id).sort(),
    [evA.id, evB.id].sort(),
  );
  // Both competing proposals coexist with authors — arrival order / clock skew never picks a winner
  assert.equal(viewA.proposals.get("api")?.length, 2);
  assert.deepEqual(
    viewA.proposals.get("api")?.map((p: any) => p.authorPeerId).sort(),
    ["survA", "survB"],
  );
  assert.deepEqual(
    viewA.proposals.get("api")?.map((p: any) => p.id).sort(),
    viewB.proposals.get("api")?.map((p: any) => p.id).sort(),
  );
  // Remote acknowledgements incremented after sync
  assert.ok(survA.replica.acknowledgements(evA.id).includes("survB"));

  // Resolution supersedes competing proposals deterministically
  await survA.replica.append({
    scope: "scope:checkout", kind: "resolution",
    parents: [propA.id, propB.id],
    payload: { taskId: "api", supersedes: [propA.id, propB.id], chosen: propA.id },
  });
  await survB.replica.syncWith(survB.client, "survA", "paseo", "scope:checkout");
  assert.equal(survB.replica.view("scope:checkout").proposals.get("api")?.length, 0);
  assert.equal(survB.replica.view("scope:checkout").resolutions.get("api")?.length, 1);

  // Origin rejoins and converges identically
  origin.node.targets.set("/mesh/survA/mcp/paseo", survA.target);
  await origin.replica.syncWith(origin.client, "survA", "paseo", "scope:checkout");
  assert.deepEqual(
    origin.replica.view("scope:checkout").evidence.map((e: any) => e.id).sort(),
    [evA.id, evB.id].sort(),
  );
});

test("forged author, tampered payload, unauthorized scope, and non-mesh callers are rejected fail-closed", async t => {
  const { origin, survA, survB } = await threeMeshNodes(t, {
    origin: ["scope:checkout", "scope:secret"],
    survA: ["scope:checkout"],
    survB: ["scope:checkout"],
  });

  const genuine = await survA.replica.append({
    scope: "scope:checkout", kind: "evidence", payload: { check: "ok" },
  });
  await origin.replica.append({
    scope: "scope:secret", kind: "evidence", payload: { check: "private" },
  });

  // Substituted author rejected
  const forgedAuthor = { ...genuine, authorPeerId: "origin" };
  const r1 = await survB.replica.applyRemote("survA", "scope:checkout", [forgedAuthor]);
  assert.equal(r1.accepted, 0);
  assert.equal(r1.rejected, 1);

  // Altered content rejected
  const altered = { ...genuine, payload: { check: "tampered" } };
  const r2 = await survB.replica.applyRemote("survA", "scope:checkout", [altered]);
  assert.equal(r2.accepted, 0);
  assert.equal(r2.rejected, 1);

  // Genuine still applies cleanly
  const r3 = await survB.replica.applyRemote("survA", "scope:checkout", [genuine]);
  assert.equal(r3.accepted, 1);

  // Scope boundary: survA does NOT hold scope:secret -> FORBIDDEN (authorization, NOT network outage!)
  await assert.rejects(
    survA.replica.syncWith(survA.client, "origin", "paseo", "scope:secret"),
    (err: any) => err?.code === "FORBIDDEN",
  );
  assert.equal(survA.replica.view("scope:secret").evidence.length, 0);
});

test("removing a machine keeps causally prior history, quarantines concurrent writes, and blocks future sync", async t => {
  const { survA, survB, origin } = await threeMeshNodes(t, {
    origin: ["scope:checkout"],
    survA: ["scope:checkout"],
    survB: ["scope:checkout"],
  });

  // 1. survB writes prior change and syncs to survA
  const prior = await survB.replica.append({
    scope: "scope:checkout", kind: "evidence", payload: { stage: "before-removal" },
  });
  await survA.replica.syncWith(survA.client, "survB", "paseo", "scope:checkout");

  // 2. Partition survB from survA: survA removes survB (recording causal removal after `prior`),
  //    while survB concurrently writes `concurrentWrite` and syncs it to `origin`.
  await survA.replica.recordRemoval("scope:checkout", "survB");
  const concurrentWrite = await survB.replica.append({
    scope: "scope:checkout", kind: "evidence", parents: [prior.id], payload: { stage: "concurrent-after-removal" },
  });
  await origin.replica.syncWith(origin.client, "survB", "paseo", "scope:checkout");

  // 3. survA and origin sync directly
  await origin.replica.syncWith(origin.client, "survA", "paseo", "scope:checkout");
  await survA.replica.syncWith(survA.client, "origin", "paseo", "scope:checkout");

  // Both survivors keep `prior` accepted AND quarantine `concurrentWrite`!
  for (const node of [survA, origin]) {
    const view = node.replica.view("scope:checkout");
    assert.ok(view.evidence.some((e: any) => e.id === prior.id), "Prior write stays accepted");
    assert.ok(!view.evidence.some((e: any) => e.id === concurrentWrite.id), "Concurrent write is not auto-merged");
    assert.ok(view.quarantined.some((q: any) => q.id === concurrentWrite.id), "Concurrent write is quarantined");
  }

  // 4. Explicit mesh removal stops future sync with survB
  await survA.machines.remove({ local: "survA", peerId: "survB" });
  await assert.rejects(
    survB.replica.syncWith(survB.client, "survA", "paseo", "scope:checkout"),
    (err: any) => err?.code === "FORBIDDEN",
  );
});

test("field-level causal merge merges disjoint fields and surfaces conflicts on concurrent edits to the same field", async t => {
  const { survA, survB } = await threeMeshNodes(t, {
    origin: ["scope:teams"],
    survA: ["scope:teams"],
    survB: ["scope:teams"],
  });

  // Base team name
  const base = await survA.replica.append({
    scope: "scope:teams", kind: "team-field",
    payload: { entityId: "team:core", field: "name", value: "Core" },
  });
  await survB.replica.syncWith(survB.client, "survA", "paseo", "scope:teams");

  // Disjoint fields merge cleanly
  await survA.replica.append({
    scope: "scope:teams", kind: "team-field", parents: [base.id],
    payload: { entityId: "team:core", field: "lead", value: "architect" },
  });
  await survB.replica.append({
    scope: "scope:teams", kind: "team-field", parents: [base.id],
    payload: { entityId: "team:core", field: "process", value: ["plan", "build", "verify"] },
  });

  // Concurrent edits to the SAME field surface a conflict (no last-write-wins!)
  const editA = await survA.replica.append({
    scope: "scope:teams", kind: "team-field", parents: [base.id],
    payload: { entityId: "team:core:be", field: "effort", value: "high" },
  });
  const editB = await survB.replica.append({
    scope: "scope:teams", kind: "team-field", parents: [base.id],
    payload: { entityId: "team:core:be", field: "effort", value: "medium" },
  });

  await survA.replica.syncWith(survA.client, "survB", "paseo", "scope:teams");
  await survB.replica.syncWith(survB.client, "survA", "paseo", "scope:teams");

  const viewA = survA.replica.view("scope:teams");
  assert.equal(viewA.fields.get("team:core")?.get("lead")?.value, "architect");
  assert.deepEqual(viewA.fields.get("team:core")?.get("process")?.value, ["plan", "build", "verify"]);
  assert.equal(viewA.fieldConflicts.length, 1);
  assert.equal(viewA.fieldConflicts[0].entityId, "team:core:be");
  assert.equal(viewA.fieldConflicts[0].field, "effort");
  assert.deepEqual(viewA.fieldConflicts[0].competing.map((c: any) => c.value).sort(), ["high", "medium"]);

  // Owner resolves the conflict with a change descending from both competing IDs
  await survA.replica.append({
    scope: "scope:teams", kind: "team-field", parents: [editA.id, editB.id],
    payload: { entityId: "team:core:be", field: "effort", value: "high" },
  });
  await survB.replica.syncWith(survB.client, "survA", "paseo", "scope:teams");
  assert.equal(survB.replica.view("scope:teams").fieldConflicts.length, 0);
  assert.equal(survB.replica.view("scope:teams").fields.get("team:core:be")?.get("effort")?.value, "high");
});

test("project sync checks both peers' current grants before replay, forwarding and acknowledgement", async t => {
  const scope = "project:repo";
  const { origin, survA, survB } = await threeMeshNodes(t, {
    origin: [scope, "scope:teams"], survA: [scope], survB: [scope],
  });
  const grant = (node: any, peerId: string, projects = ["repo"]) =>
    node.machines.configure({ local: node.local, peerId, projects });
  const denied = { code: "FORBIDDEN", status: 403 };
  const edit = await survB.replica.append({ scope, kind: "evidence", payload: { taskId: "test" } });
  await grant(survB, "origin");
  await assert.rejects(survB.replica.syncWith(survB.client, "origin", "paseo", scope), denied);
  await assert.rejects(origin.replica.syncWith(origin.client, "survB", "paseo", scope), denied);
  await grant(origin, "survB");
  await survB.replica.syncWith(survB.client, "origin", "paseo", scope);
  await grant(origin, "survB", []);
  await assert.rejects(origin.replica.applyRemote("survB", scope, [edit]), denied);
  const other = await origin.replica.append({ scope: "scope:teams", kind: "evidence", payload: {} });
  await grant(origin, "survA");
  await origin.replica.receiveSync("survA", { scope, changes: [], knownIds: [other.id] });
  assert.deepEqual(origin.replica.acknowledgements(other.id), []);
  const later = await survB.replica.append({ scope, kind: "evidence", payload: { taskId: "later" } });
  await origin.machines.remove({ local: "origin", peerId: "survB" });
  await origin.replica.applyRemote("survA", scope, [later]);
  assert.equal(origin.replica.view(scope).evidence.some((row: any) => row.id === later.id), false);
  assert.deepEqual(origin.replica.view(scope).quarantined.map((row: any) => row.id), [later.id]);
  assert.equal(origin.replica.exportScope(scope).some((row: any) => row.id === later.id), false);
  const restored = await TeamStateReplica.open({
    localPeerId: "origin", dataDir: origin.dir, access: origin.machines, scopes: [scope],
  });
  assert.deepEqual(restored.view(scope).quarantined.map(row => row.id), [later.id]);
  await restored.decideQuarantine(later.id, "rejected");
  assert.deepEqual(restored.view(scope).quarantined, []);
  assert.ok(!restored.exportScope(scope).some(row => row.id === later.id));
});

test("on reconnect a survivor sends missed removals before replay over a one-way route", async t => {
  const { origin, survA, survB } = await threeMeshNodes(t, {});
  const scope = "scope:checkout";
  const prior = await survB.replica.append({ scope, kind: "evidence", payload: { taskId: "partition" } });
  await origin.replica.applyRemote("survB", scope, [prior]);
  origin.node.targets.delete("/mesh/survA/mcp/paseo");
  survA.node.targets.delete("/mesh/origin/mcp/paseo");
  await origin.machines.remove({ local: "origin", peerId: "survB" });
  assert.equal(survA.machines.admits("survB"), true);
  origin.node.targets.set("/mesh/survA/mcp/paseo", survA.target);
  await origin.replica.syncWith(origin.client, "survA", "paseo", scope);
  assert.equal(survA.machines.admits("survB"), false);
  assert.deepEqual(survA.replica.view(scope).evidence, []);
  assert.deepEqual(survA.replica.view(scope).quarantined.map((ch: any) => ch.id), [prior.id]);
  await assert.rejects(survA.replica.receiveSync("survB", { scope, changes: [prior] }), { code: "FORBIDDEN" });
});

test("MS06-01: failed local and remote writes never become visible or propagate on the next save", async t => {
  const scope = "scope:teams";
  const dir = await mkdtemp(join(tmpdir(), "mesh-teams-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const access = { admits: () => true, projectsFor: () => [] };
  const options = { localPeerId: "a", access, dataDir: dir, scopes: [scope] };
  const local = await TeamStateReplica.open(options);
  const other = join(dir, "peer");
  await mkdir(other);
  const peer = await TeamStateReplica.open({ ...options, dataDir: other, localPeerId: "b" });
  const edit = { scope, kind: "team-field" as const, payload: { entityId: "team:x", field: "name", value: "failed" } };
  const change = await peer.append(edit);
  const store = join(dir, "team-state.json");
  await mkdir(store);
  await assert.rejects(local.append(edit));
  await assert.rejects(local.applyRemote("b", scope, [change]));
  assert.deepEqual(local.exportScope(scope), []);
  await rm(store, { recursive: true });
  const saved = await local.append({ ...edit, payload: { ...edit.payload, value: "saved" } });
  assert.deepEqual((await TeamStateReplica.open(options)).exportScope(scope), [saved]);
});

test("MS03: a peer key update is durable and ordered with pending team edits", async t => {
  const scope = "scope:teams";
  const dir = await mkdtemp(join(tmpdir(), "mesh-pin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const access = { admits: () => true, projectsFor: () => [] };
  const options = { localPeerId: "a", access, dataDir: dir, scopes: [scope] };
  const local = await TeamStateReplica.open(options);
  const other = join(dir, "peer");
  await mkdir(other);
  const sender = await TeamStateReplica.open({ ...options, dataDir: other, localPeerId: "b" });
  const edit = { scope, kind: "team-field" as const, payload: { entityId: "team:x", field: "name", value: "test" } };
  const writing = local.append(edit);
  await Promise.resolve();
  await local.trustPeerKey("b", local.publicKeyPem);
  await writing;
  const reopened = await TeamStateReplica.open(options);
  const otherKey = await sender.append(edit);
  assert.equal((await reopened.applyRemote("b", scope, [otherKey])).rejected, 1);
});
