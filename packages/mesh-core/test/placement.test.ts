import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { recommendWorkers, type PlacementFacts } from "../src/delivery/placement.js";
import { startInspectionBridge } from "../src/mcp/bridge.js";
import { MemoryHost, startNode } from "./seam.js";

async function candidates(t: TestContext) {
  const lead = await startNode(t, "tcp", "lead");
  lead.catalog.mcp = [];
  async function worker(peerId: string, allowedProjectIds: string[], providers: string[]) {
    const host = new class extends MemoryHost {
      placement?: PlacementFacts;
      override async getNodeCapabilities() {
        return { ...await super.getNodeCapabilities(), ...(this.placement && { placement: this.placement }) };
      }
    }();
    host.providers = providers;
    const node = await startNode(t, "tcp", peerId);
    await node.client.refresh();
    const bridge = await startInspectionBridge({ host, client: node.client, dataDir: node.dataDir, port: 0, allowedProjectIds });
    t.after(() => bridge.close());
    lead.catalog.mcp.push({ peer_id: peerId, srv_name: "paseo" });
    lead.targets.set("/mesh/" + peerId + "/mcp/paseo", {
      token: await readFile(join(node.dataDir, "bridge.token"), "utf8"), port: bridge.address.port,
    });
    return host;
  }
  const ops = await worker("ops", ["alpha", "beta"], ["pi", "codex"]);
  const builder = await worker("builder", ["alpha"], ["codex"]);
  return { lead, ops, builder };
}

test("placement matches current attested labels and inspected projects and providers without launching workers", async t => {
  const { lead, ops, builder } = await candidates(t);
  const result = await recommendWorkers(lead.client, { projectId: "alpha", labels: { team: "dev" }, provider: "codex" });
  assert.deepEqual(result.workers.map(w => w.peerId), ["builder"]);
  assert.equal(result.workers[0]?.freeSlots, null);
  assert.ok(!lead.requests.includes("/mesh/ops/mcp/paseo"));
  const next = await recommendWorkers(lead.client, { projectId: "beta", provider: "pi" });
  assert.deepEqual(next.workers.map(w => w.peerId), ["ops"]);
  assert.doesNotMatch(JSON.stringify(next), /private|secret|rootPath|alpha/);
  assert.deepEqual([...ops.spawns, ...builder.spawns, ...builder.created, ...ops.created], []);
  const hard = await recommendWorkers(lead.client, { projectId: "alpha", minFreeSlots: 1 });
  assert.equal(hard.workers.length, 0);
  lead.faults.set("/readyz", { status: 503 });
  await assert.rejects(recommendWorkers(lead.client, { projectId: "alpha" }));
});

test("placement ranks confirmed providers after enforcing hard constraints and excludes invalid inspection results", async t => {
  const { lead, ops, builder } = await candidates(t);
  const base = "a".repeat(40);
  const common = { bases: { alpha: base }, tools: ["node"], isolation: true };
  ops.placement = { ...common, providers: [{ id: "codex", freeSlots: 4, suitability: 0.6, costMicrosUSD: 200 }] };
  builder.placement = { ...common, providers: [{ id: "codex", freeSlots: 1, suitability: 0.9, costMicrosUSD: 100 }] };
  const request = { projectId: "alpha", baseCommit: base, minFreeSlots: 1, tools: ["node"], isolation: true };
  const byCost = await recommendWorkers(lead.client, { ...request, preferences: ["cost"] });
  assert.deepEqual(byCost.workers.map(w => [w.peerId, w.costMicrosUSD]), [["builder", 100], ["ops", 200]]);
  const byCapacity = await recommendWorkers(lead.client, { ...request, preferences: ["availability"] });
  assert.deepEqual(byCapacity.workers.map(w => w.peerId), ["ops", "builder"]);
  assert.equal((await recommendWorkers(lead.client, { ...request, requiresSpendLimit: true })).workers.length, 0);
  builder.placement.providers[0]!.freeSlots = 0;
  assert.deepEqual((await recommendWorkers(lead.client, request)).workers.map(w => w.peerId), ["ops"]);
  lead.targets.set("/mesh/ops/mcp/paseo", lead.targets.get("/mesh/builder/mcp/paseo")!);
  const mismatch = await recommendWorkers(lead.client, request);
  assert.equal(mismatch.workers.length, 0);
  assert.match(mismatch.excluded.find(row => row.peerId === "ops")!.reason, /identity/);
  lead.faults.set("/mesh/ops/mcp/paseo", { status: 403 });
  const denied = await recommendWorkers(lead.client, request);
  assert.equal(denied.workers.length, 0);
  assert.equal(denied.excluded.find(row => row.peerId === "ops")!.reason, "FORBIDDEN");
});

test("matching labels require fresh capacity and tools and never suggest the calling machine", async t => {
  const { lead, ops, builder } = await candidates(t);
  lead.catalog.mcp.push({ peer_id: "lead", srv_name: "paseo" });
  const request = { projectId: "alpha", provider: "codex", labels: { os: "linux" }, minFreeSlots: 1, tools: ["swift"] };
  ops.placement = { providers: [{ id: "codex", freeSlots: 1 }], tools: ["node"] };
  builder.placement = { providers: [{ id: "codex", freeSlots: 1 }], tools: ["swift"] };
  const first = await recommendWorkers(lead.client, request);
  assert.deepEqual(first.workers.map(w => w.peerId), ["builder"]);
  assert.deepEqual(first.excluded, [{ peerId: "ops", reason: "Required tool unavailable" }]);
  assert.ok(!lead.requests.includes("/mesh/lead/mcp/paseo"));
  builder.placement.providers[0] = { id: "codex" };
  const revoked = await recommendWorkers(lead.client, request);
  assert.deepEqual(revoked.workers, []);
  assert.match(revoked.excluded[0]!.reason, /unknown capacity/);
  assert.deepEqual([...ops.spawns, ...builder.spawns, ...builder.created, ...ops.created], []);
});

test("placement rechecks receiver eligibility after asynchronous inspection", async t => {
  const { lead, builder } = await candidates(t);
  let authorized = true;
  const inspect = builder.getNodeCapabilities.bind(builder);
  t.mock.method(builder, "getNodeCapabilities", async () => {
    authorized = false;
    return inspect();
  });
  await assert.rejects(recommendWorkers(lead.client, { projectId: "alpha" },
    (_, peer) => peer === "builder" && authorized), { code: "UNREADY" });
  assert.deepEqual(builder.created, []);
  assert.deepEqual(builder.spawns, []);
});
