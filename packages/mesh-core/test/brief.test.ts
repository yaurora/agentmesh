import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { MeshTaskStore, startInspectionBridge, TaskCoordinator } from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

async function assignment(t: TestContext, exportMode: "local" | "portable" = "portable") {
  async function peer(id: string, other: string, mode: "local" | "portable") {
    const node = await startNode(t, "tcp", id);
    const { dataDir, client } = node;
    await client.refresh();
    const host = new MemoryHost();
    const config = { host, client, store: await MeshTaskStore.open(dataDir),
      allowedProjectIds: ["alpha"], serviceName: "paseo",
      recovery: [{ peerId: other, projectId: "alpha", repositoryId: "checkout", mode }] };
    const tasks = new TaskCoordinator(config);
    const bridge = await startInspectionBridge({ ...config, tasks, dataDir, port: 0 });
    t.after(async () => { tasks.stop(); await bridge.close(); });
    return { node, host, tasks, config,
      target: { port: bridge.address.port, token: await readFile(join(dataDir, "bridge.token"), "utf8") } };
  }
  const lead = await peer("lead", "worker", "portable");
  const worker = await peer("worker", "lead", exportMode);
  lead.node.targets.set("/mesh/worker/mcp/paseo", worker.target);
  worker.node.targets.set("/mesh/lead/mcp/paseo", lead.target);
  const cwd = join(worker.node.dataDir, "repo");
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["-C", cwd, ...args])).stdout.trim();
  await promisify(execFile)("git", ["init", "-q", "--template=", cwd]);
  await git("-c","user.name=Test","-c","user.email=test@example.org","commit","--allow-empty","-qm","base");
  worker.host.worktreePaths.push(cwd);
  const run = await lead.tasks.plan("lead-agent", { title: "Prevent duplicate charges",
    members: [{ id: "dev", role: "Engineer", peerId: "worker" }],
    tasks: [{ id: "fix", memberId: "dev", title: "Add idempotency", criteria: ["No duplicate"], projectId: "alpha", requires: [] }] }, null);
  const { meshTaskId: id } = await lead.tasks.spawn("lead-agent", { peerId: "worker", projectId: "alpha",
    title: "Task", prompt: "private chat", createWorktree: { action: "branch-off" },
    assignment: { runId: run.id, taskId: "fix", revision: run.revision } });
  await writeFile(join(cwd, "payments"), "deduplicated\n");
  await git("add", "payments");
  return { lead, worker, id, run, cwd, expectedTree: await git("write-tree") };
}

test("the assigning host verifies a task-bound brief and Git tree after losing the worker", async t => {
  const { lead, worker, id, run, expectedTree } = await assignment(t);
  const notes = { decisions: [{ decision: "Use unique key", rationale: "Reject duplicate requests" }],
    inputs: ["request-id"], checks: [{ input: "unit", result: "passed" }], questions: ["Retention period?"],
    effects: ["migration-42"], nextAction: "Run concurrent tests", omissions: ["Local fixture"] };
  await worker.tasks.progress("agent-1", { phase: "Testing", milestones: [{ id: "implemented", done: true }], brief: notes });
  worker.host.dead = true;
  const info = await lead.tasks.checkpoint(id);
  assert.ok(info.acknowledgedAt);
  lead.node.targets.clear();
  const reopened = new TaskCoordinator({ ...lead.config, store: await MeshTaskStore.open(lead.node.dataDir) });
  const { brief, tree } = await reopened.inspectCheckpoint(id);
  assert.equal(tree, expectedTree);
  assert.equal(brief.goal, run.title);
  assert.equal(brief.task, "Add idempotency");
  assert.equal(brief.attempt, id);
  assert.deepEqual(brief.criteria, ["No duplicate"]);
  assert.deepEqual(brief.milestones, ["implemented"]);
  assert.deepEqual(brief.decisions, notes.decisions);
  assert.deepEqual(brief.effects, notes.effects);
  assert.equal(brief.nextAction, notes.nextAction);
  assert.doesNotMatch(JSON.stringify(brief), /private chat/);
  assert.doesNotMatch(JSON.stringify(lead.tasks.teams()), /Reject duplicate requests/);
});

test("a local-only milestone retains private notes through repeated status polls", async t => {
  const { lead, worker, id } = await assignment(t, "local");
  await worker.tasks.progress("agent-1", { phase: "Testing", milestones: [{ id: "impl", done: true }],
    brief: { decisions: [], inputs: [], checks: [], questions: [], effects: [],
      nextAction: "Worker-only next step", omissions: ["Worker-only fixture"] } });
  await t.waitFor(() => assert.ok(lead.tasks.teams()[0]?.tasks[0]?.workAtRisk));
  await lead.tasks.reconcile();
  assert.equal(lead.tasks.teams()[0]?.tasks[0]?.checkpoint, undefined);
  worker.host.dead = true;
  await lead.tasks.reconcile();
  const task = lead.tasks.teams()[0]!.tasks[0]!;
  assert.equal(task.checkpoint?.availability, "local");
  assert.equal(task.checkpoint?.acknowledgedAt, undefined);
  assert.equal(task.workAtRisk, false);
  await assert.rejects(lead.tasks.inspectCheckpoint(id));
  for (let poll = 0; poll < 2; poll++) {
    const status = await lead.node.client.callMcp("worker", "paseo", "mesh_get_task_status", { meshTaskId: id });
    assert.doesNotMatch(JSON.stringify(status), /Worker-only/);
  }
  assert.doesNotMatch(JSON.stringify(task), /Worker-only/);
});

test("a manual checkpoint denial is visible before polling and clears when the worker is busy", async t => {
  const { lead, worker, id } = await assignment(t);
  worker.host.dead = true;
  const first = await lead.tasks.checkpoint(id);
  lead.node.faults.set("/mesh/worker/mcp/paseo", { status: 401 });
  await assert.rejects(lead.tasks.checkpoint(id), { code: "UNAUTHORIZED" });
  assert.equal(lead.tasks.teams()[0]?.tasks[0]?.checkpointIssue, "denied");
  assert.equal((await lead.tasks.inspectCheckpoint(id)).digest, first.digest);
  lead.node.faults.clear();
  worker.host.dead = false;
  await lead.tasks.reconcile();
  assert.equal(lead.tasks.teams()[0]?.tasks[0]?.checkpointIssue, undefined);
  assert.equal(lead.tasks.teams()[0]?.tasks[0]?.workAtRisk, true);
});

test("a handoff waits for safe capture and preserves the last acknowledged tree across interruption", async t => {
  const { lead, worker, id, cwd, expectedTree } = await assignment(t);
  worker.host.dead = true;
  const first = await lead.tasks.checkpoint(id);
  worker.host.dead = false;
  await writeFile(join(cwd, "payments"), "unpublished\n");
  await worker.tasks.progress("agent-1", { phase: "Handoff", milestones: [], handoff: true });
  await t.waitFor(() => assert.ok(lead.tasks.teams()[0]?.tasks[0]?.workAtRisk));
  await lead.tasks.reconcile();
  assert.equal((await lead.tasks.inspectCheckpoint(id)).digest, first.digest);
  worker.host.dead = true;
  lead.node.faults.set("/mesh/worker/mcp/paseo", { status: 503 });
  await lead.tasks.reconcile();
  assert.equal((await lead.tasks.inspectCheckpoint(id)).tree, expectedTree);
  assert.ok(lead.tasks.teams()[0]?.tasks[0]?.workAtRisk);
  for (const status of [401, 403]) {
    lead.node.faults.set("/mesh/worker/mcp/paseo", { status });
    await lead.tasks.reconcile();
    assert.match(JSON.stringify(lead.tasks.teams()), /"checkpointIssue":"denied"/);
    assert.equal((await lead.tasks.inspectCheckpoint(id)).digest, first.digest);
  }
  lead.node.faults.clear();
  await lead.tasks.reconcile();
  assert.doesNotMatch(JSON.stringify(lead.tasks.teams()), /checkpointIssue/);
  const next = await lead.tasks.inspectCheckpoint(id);
  assert.notEqual(next.tree, expectedTree);
  assert.ok(next.acknowledgedAt);
  assert.equal(lead.tasks.teams()[0]?.tasks[0]?.workAtRisk, false);
});

test("a revoked grant or damaged saved handoff removes portable coverage", async t => {
  const { lead, worker, id } = await assignment(t);
  worker.host.dead = true;
  const info = await lead.tasks.checkpoint(id);
  const revoked = new TaskCoordinator({ ...lead.config, recovery: [] });
  assert.equal(revoked.teams()[0]?.tasks[0]?.checkpoint, undefined);
  await assert.rejects(revoked.inspectCheckpoint(id));
  const saved = join(lead.node.dataDir, info.digest + ".checkpoint");
  const bytes = await readFile(saved, "utf8");
  await writeFile(saved, bytes.replace("Prevent duplicate charges", "Change approved goal"));
  const reopened = new TaskCoordinator({ ...lead.config, store: await MeshTaskStore.open(lead.node.dataDir) });
  assert.equal(reopened.teams()[0]?.tasks[0]?.checkpoint, undefined);
  await assert.rejects(lead.tasks.inspectCheckpoint(id));
  assert.equal(lead.tasks.teams()[0]?.tasks[0]?.checkpoint, undefined);
});

test("worker summaries reject credential-like material and private session fields before export", async t => {
  const { lead, worker, id } = await assignment(t);
  const notes = { decisions: [], inputs: [], checks: [], questions: [], effects: [], nextAction: "Test", omissions: [] };
  for (const brief of [{ ...notes, permissions: ["allow"] }, { ...notes, transcript: "private chat" },
    { ...notes, inputs: ["Bearer token-1234"] }, { ...notes, nextAction: "x".repeat(321) }]) {
    await assert.rejects(worker.tasks.progress("agent-1", { phase: "Review", milestones: [], brief }));
  }
  worker.host.dead = true;
  await lead.tasks.checkpoint(id);
  assert.doesNotMatch(JSON.stringify(await lead.tasks.inspectCheckpoint(id)), /private chat|allow|token-1234/);
});
