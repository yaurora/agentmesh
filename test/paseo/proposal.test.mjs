import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

const baseCommit = "a".repeat(40);
const goal = { title: "Prevent duplicate charges on retry. Prove the fix on Linux and check the Mac client.",
  projectId: "checkout", lead: "local-agent", baseCommit };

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
    const provider = await serverHost(t, worker.dataDir, {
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
  const server = await serverHost(t, lead.dataDir, { settings: settings(lead),
    connections: ["studio", "macbook", "linux"].map(peerId => ({ local: "lead", peerId })), paseo: {
    agents: { ref: id => ({ refresh: async () => ({ agent: { id, workspaceId: "ws" } }) }) },
  } });
  await t.waitFor(async () => assert.ok((await server.rpc("mesh.status")).ready));
  const snapshots = [];
  t.after(await server.subscribe("mesh.events", current => snapshots.push(current)));
  return { server, lead, created, runs: () => snapshots.at(-1).runs, propose: input => server.rpc("mesh.propose-run", input) };
}

test("one goal gives a stable editable proposal with verified hosts and no dispatch", async t => {
  const { propose, runs, created } = await team(t);
  const draft = await propose(goal);
  assert.deepEqual(draft.blockers, []);
  const [backend, client, qa] = draft.roles;
  assert.notEqual(backend.peerId, client.peerId);
  assert.equal(client.os, "darwin");
  assert.equal(qa.peerId, "linux");
  assert.deepEqual(qa.requires, [backend.id, client.id]);
  assert.deepEqual(backend.requires, []);
  assert.deepEqual(client.requires, []);
  assert.match(qa.reason, /linux.*codex/);
  assert.match(qa.reason, /No verified checkpoint/);
  assert.equal(runs().length, 0);
  const { runId } = draft;
  const roles = draft.roles.map(({ reason, ...input }) => input);
  roles[0].role = "API";
  const edit = await propose({ ...goal, runId, roles });
  assert.equal(edit.runId, runId);
  assert.equal(edit.roles[0].role, "API");
  const save = () => propose({ ...goal, runId, roles, save: true });
  roles[0].requires.push(qa.id);
  await assert.rejects(save());
  roles[0].requires = [];
  roles[1].writes = backend.writes;
  await assert.rejects(save());
  roles[1].writes = client.writes;
  roles[1].check = "";
  await assert.rejects(save());
  roles[1].check = client.check;
  assert.equal(runs().length, 0);
  assert.equal((await save()).runId, runId);
  await t.waitFor(() => assert.equal(runs()[0]?.id, runId));
  assert.equal(runs()[0].approval, "pending");
  assert.deepEqual(created, []);
});

test("approval is operator-bound and a revoked role cannot stop independent work", async t => {
  const { server, lead, propose, runs, created } = await team(t);
  const { runId, roles: [backend, client, qa] } = await propose({ ...goal, save: true });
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
  const { server, lead, propose, runs, created } = await team(t);
  const { runId, roles: [backend, client] } = await propose({ ...goal, save: true });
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

test("a pending conversation proposal is editable on its original revision without starting work", async t => {
  const { server, propose, runs, created } = await team(t);
  const tool = (await server.open()).tools.find(t => t.name === "mesh_propose_run");
  const { lead, ...objective } = goal;
  const result = await server.execute(tool, objective);
  assert.equal(result.isError, false, result.text);
  const { runId, roles } = result.structuredContent;
  const edits = roles.map(({ reason, ...role }) => role);
  edits[0].role = "Backend";
  edits[1].requires = [edits[0].id];
  const input = { ...goal, runId, roles: edits, revision: 1 };
  assert.equal((await propose(input)).runId, runId);
  const results = await Promise.allSettled([propose({ ...input, save: true }), propose({ ...input, save: true })]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  await t.waitFor(() => assert.equal(runs()[0]?.revision, 2));
  assert.equal(runs().length, 1);
  assert.equal(runs()[0].id, runId);
  assert.equal(runs()[0].members[0].role, "Backend");
  assert.deepEqual(runs()[0].tasks[1].requires, [edits[0].id]);
  assert.equal(runs()[0].approval, "pending");
  await assert.rejects(propose({ ...input, save: true }));
  assert.equal((await server.rpc("mesh.plan-action", { runId, revision: 1, action: "approve" })).ok, false);
  assert.equal((await server.rpc("mesh.plan-action", { runId, revision: 2, action: "approve" })).ok, true);
  await assert.rejects(propose({ ...input, revision: 3, save: true }));
  assert.deepEqual(created, []);
});
