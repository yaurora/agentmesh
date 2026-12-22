import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { hostWithHistory } from "./host.mjs";

const baseCommit = "a".repeat(40);
async function team(t) {
  const lead = await startNode(t, "tcp", "lead");
  lead.catalog.mcp = [];
  const settings = node => ({ nodeTransport: "tcp", nodePort: node.server.address().port,
    defaultProvider: "codex", defaultModel: "unit", allowedProjectIds: ["checkout"] });
  const created = [];
  for (const [id, os] of [["studio","darwin"], ["macbook","darwin"], ["linux","linux"]]) {
    const worker = await startNode(t, "tcp", id);
    const workspace = { id: "ws", name: "Branch", directory: "/tmp", projectId: "checkout",
      agents: { async create() { created.push(id); return { id: "agent-" + id }; } } };
    const provider = await hostWithHistory(t, worker.dataDir, {
      settings: settings(worker), connections: [{ local: id, peerId: "lead", projects: ["checkout"], phase: "accepted" }],
      async execCommand(command, args) {
        assert.equal(command, "git");
        if (args[0] === "rev-parse") return { stdout: baseCommit };
        assert.equal(args[0], "status");
        return { stdout: "# branch.oid " + baseCommit + "\n# branch.head main\n" };
      },
      paseo: {
        providers: { async listModes() { return { modes: [{ id: "auto-review" }] }; }, async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; } },
        config: { async get() { return { config: {} }; } },
        projects: { async list() { return { projects: [{ projectId: "checkout", projectRootPath: "/tmp", projectDisplayName: "Checkout" }] }; } },
        workspaces: { async create() { created.push("worktree-" + id); return workspace; }, ref: () => workspace,
          async list() { return { entries: [{ ...workspace, workspaceDirectory: "/tmp" }], pageInfo: { hasMore: false } }; } },
      },
    });
    await t.waitFor(async () => assert.ok((await provider.rpc("mesh.status")).ready));
    lead.catalog.mcp.push({ peer_id: id, srv_name: "paseo" });
    lead.faults.set("/mesh/peer/" + id + "/evidence", { status: 200, body: { peer_id: id, labels: { os } } });
    lead.targets.set("/mesh/" + id + "/mcp/paseo", { token: await readFile(provider.tokenFile, "utf8"), port: provider.bridgePort });
  }
  const server = await hostWithHistory(t, lead.dataDir, { settings: settings(lead),
    connections: ["studio", "macbook", "linux"].map(peerId => ({ local: "lead", peerId })), paseo: {
    agents: { ref: id => ({ refresh: async () => ({ agent: { id, workspaceId: "ws" } }) }) },
  } });
  await t.waitFor(async () => assert.ok((await server.rpc("mesh.status")).ready));
  const snapshots = [];
  t.after(await server.subscribe("mesh.events", current => snapshots.push(current)));
  const roles = [
    { id: "api", peerId: "studio" }, { id: "app", peerId: "macbook" }, { id: "qa", peerId: "linux" },
  ];
  const { id: runId } = await server.seedRun({
    title: "Existing review", schedule: { proposal: true, source: "Reviewed objective", digest: "a".repeat(64), maxParallel: 3,
      requirements: roles.map(r => ({ id: r.id, text: r.id, criteria: ["Tests pass"] })) },
    members: roles.map(r => ({ ...r, role: r.id, provider: "codex", service: "paseo" })),
    tasks: roles.map(r => ({ id: r.id, memberId: r.id, projectId: "checkout", baseCommit, title: r.id,
      requires: r.id === "qa" ? ["api", "app"] : [], writes: [r.id], criteria: ["Tests pass"] })),
  }, { id: "local-agent", workspaceId: "ws" });
  return { server, lead, created, runs: () => snapshots.at(-1).runs, runId, roles };
}

test("approval is operator-bound and a revoked role cannot stop independent work", async t => {
  const { server, lead, runs, created, runId, roles: [backend, client, qa] } = await team(t);
  const act = (action, revision, operator) => server.rpc("mesh.plan-action", { runId, revision, action }, operator);
  assert.equal((await act("approve", 1)).ok, true);
  assert.equal((await act("release", 1)).ok, false);
  assert.equal((await act("release", 2, {})).ok, false);
  assert.deepEqual(created, []);
  lead.faults.set("/mesh/" + backend.peerId + "/mcp/paseo", { status: 403 });
  const first = await act("release", 2);
  assert.equal(first.ok, false);
  assert.deepEqual(created, ["worktree-" + client.peerId, client.peerId]);
  await t.waitFor(() => assert.equal(runs()[0].tasks.find(task => task.id === client.id).state, "working"));
  assert.equal(runs()[0].tasks.find(task => task.id === backend.id).attempts.length, 0);
  assert.equal(runs()[0].tasks.find(task => task.id === qa.id).state, "blocked");
  assert.equal((await act("pause", 2)).ok, true);
  lead.faults.clear();
  assert.equal((await act("release", 3)).ok, false);
  assert.equal(created.length, 2);
});

test("a pre-dispatch departure moves only the reviewed role and rejects stale alternatives", async t => {
  const { server, lead, runs, created, runId, roles: [backend, client] } = await team(t);
  await server.rpc("mesh.plan-action", { runId, revision: 1, action: "approve" });
  await t.waitFor(() => assert.equal(runs()[0]?.approval, "approved"));
  const before = runs()[0];
  const request = { runId, revision: 2, taskId: backend.id };
  const inventory = lead.catalog.mcp;
  lead.catalog.mcp = [];
  const none = await server.rpc("mesh.replan", request);
  assert.match(none.reason, /No eligible/);
  assert.equal(none.alternative, undefined);
  lead.catalog.mcp = inventory.filter(p => p.peer_id !== backend.peerId && p.peer_id !== client.peerId);
  const review = await server.rpc("mesh.replan", request);
  assert.notEqual(review.alternative.peerId, backend.peerId);
  const confirm = () => server.rpc("mesh.replan", { ...request, approve: review.alternative });
  assert.deepEqual(created, []);
  lead.catalog.mcp = [];
  await assert.rejects(confirm());
  assert.deepEqual(created, []);
  lead.catalog.mcp = inventory.filter(p => p.peer_id === review.alternative.peerId);
  const results = await Promise.allSettled([confirm(), confirm()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const newHost = review.alternative.peerId;
  assert.deepEqual(created, ["worktree-" + newHost, newHost]);
  await t.waitFor(() => assert.equal(runs()[0].tasks[0].state, "working"));
  assert.deepEqual(runs()[0].members[1], before.members[1]);
  assert.equal(runs()[0].expiresAt, before.expiresAt);
  assert.equal(runs()[0].approval, "approved");
  assert.equal(runs()[0].tasks[0].attempts.length, 1);
  assert.equal(runs()[0].tasks[1].attempts.length, 0);
});
