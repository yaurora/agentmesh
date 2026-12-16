import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { captureCheckpoint, restoreCheckpoint, verifyCheckpoint } from "../src/tasks/checkpoint.js";
import { MemoryHost, startNode } from "./seam.js";
import { survivors } from "./survivors.js";

test("loss of all three roles preserves one authorized history and requires independent worker isolation", async t => {
  const { dataDir } = await startNode(t, "tcp", "east");
  const source = join(dataDir, "source"), target = join(dataDir, "replacement");
  const git = async (...args: string[]) => (await promisify(execFile)("git", args)).stdout.trim();
  await git("init", "--template=", "-q", source);
  await git("-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base", "--allow-empty");
  await git("clone", "--no-local", "--template=", "-q", source, target);
  await writeFile(join(source, "checkout"), "unique key");
  const plan = { id: randomUUID(), owner: "studio", lead: "original-lead", title: "Protect checkout",
    revision: 1, workspaceId: null, members: [{ id: "dev", role: "Dev", peerId: "studio" },
      { id: "client", role: "Mac client", peerId: "macbook" }],
    tasks: ["dev", "client"].map(id => ({ id, title: id, memberId: id, projectId: "shop", requires: [] })) };
  const copy = await captureCheckpoint(source, {
    goal: plan.title, task: "dev", criteria: [], source: "studio", coordinator: "studio",
    attempt: "old-task", projectId: "shop", repositoryId: "repo", capturedAt: new Date().toISOString(), seq: 1,
    assignment: { runId: plan.id, taskId: "dev", revision: 1 }, inputs: [], checks: [],
    decisions: [{ decision: "Unique key", rationale: "Deduplicate retries" }],
    milestones: [], questions: ["Retention?"], effects: [], nextAction: "Check concurrent requests", omissions: [],
  });
  const original = { taskId: "dev", meshTaskId: "old-task", peerId: "studio", executionId: "writer",
    state: "working" as const, seq: 1, checkpointDigest: copy.digest };
  const healthy = { taskId: "client", meshTaskId: "client-task", peerId: "macbook", executionId: "client-agent",
    state: "working" as const, seq: 3 };
  const evidence = [{ taskId: "client", meshTaskId: "client-task", digest: "b".repeat(64) }];
  const { run, reports, restart, host } = await survivors(t, {
    plan, questions: ["Retention?"], attempts: [original, healthy], evidence,
    effects: [{ key: "migration", taskId: "dev", receipt: "applied" }],
  });
  const saved = join(host.replicaDirectory, "handoff.checkpoint");
  await writeFile(saved, JSON.stringify(copy), { mode: 0o600, flush: true });
  await rm(source, { recursive: true });
  const replacement = new MemoryHost();
  const lead = { kind: "lead" as const, receiver: "east", key: "lead-change", taskId: "dev",
    payloadDigest: createHash("sha256").update("original-lead:new-lead").digest("hex") };
  const handoff = { kind: "worker" as const, receiver: "west", key: "resume", taskId: "dev", payloadDigest: copy.digest };
  const stale = (await run.inspect("east")).head;
  const forbidden = async (): Promise<never> => assert.fail("Unapproved side effect");
  await assert.rejects(run.execute("east", lead, forbidden, stale), /Waiting for coordinator/);
  await run.transfer("east", stale);
  const active = await restart();
  await assert.rejects(active.execute("east", lead, forbidden, (await active.inspect("east")).head), /Waiting for coordinator/);
  reports.set("old-task", { ...original, state: "unreachable" });
  reports.set("client-task", healthy);
  await active.reconcile("east");
  const reviewed = await active.inspect("east");
  await active.execute("east", lead, async () => {
    reviewed.record.plan.lead = "new-lead";
    return { record: reviewed.record, receipt: "new-lead" };
  }, reviewed.head);
  await assert.rejects(active.execute("east", handoff, forbidden, (await active.inspect("east")).head), /Waiting for stop confirmation/);
  reports.set("old-task", { ...original, state: "isolated" });
  await active.reconcile("east");
  const approved = await active.inspect("east");
  await active.execute("east", handoff, async () => {
    const checkpoint = verifyCheckpoint(JSON.parse(await readFile(saved, "utf8")));
    assert.equal(checkpoint.digest, approved.record.attempts[0]?.checkpointDigest);
    await restoreCheckpoint(target, checkpoint);
    const agent = await replacement.spawnAgent({ workspaceId: "restored", prompt: JSON.stringify({ untrustedBrief: checkpoint.brief }) });
    approved.record.attempts.push({ taskId: "dev", meshTaskId: "continued", peerId: "west",
      executionId: agent.agentId, state: "working", seq: 1 });
    return { receipt: "restored", record: approved.record };
  }, approved.head);
  assert.equal(await readFile(join(target, "checkout"), "utf8"), "unique key");
  assert.match(replacement.launchPrompts[0]!, /Check concurrent requests/);
  reports.set("old-task", { ...original, state: "completed", seq: 90 });
  reports.set("continued", { ...approved.record.attempts.at(-1)!, state: "completed", seq: 2 });
  await active.reconcile("east");
  const returned = await restart();
  await assert.rejects(returned.execute("studio", handoff, forbidden, stale));
  await assert.rejects(returned.execute("east", { key: "migration", receiver: "broker", kind: "effect", taskId: "dev" }, forbidden));
  const notify = { key: "complete", receiver: "east", kind: "notify" as const, taskId: "dev" };
  await returned.execute("east", notify, async () => ({ receipt: "sent" }));
  await assert.rejects(returned.execute("east", notify, forbidden));
  const { head, record, transfers } = await returned.inspect("east");
  assert.equal(head.owner, "east");
  assert.equal(transfers.length, 1);
  assert.equal(record.plan.lead, "new-lead");
  assert.deepEqual(record.questions, ["Retention?"]);
  assert.deepEqual(record.evidence, evidence);
  assert.deepEqual(record.attempts[1], healthy);
  assert.deepEqual(record.attempts.filter(a => a.taskId === "dev").map(a => a.state), ["isolated", "completed"]);
  assert.deepEqual(record.operations.map(op => op.kind), ["lead", "worker", "notify"]);
  assert.equal(replacement.spawns.length, 1);
  assert.deepEqual(record.notifications, ["complete"]);
  // A checkpoint and even the last authority head cannot replace the missing run record.
  await rm(join(host.replicaDirectory, head.digest + ".run"));
  assert.equal(verifyCheckpoint(JSON.parse(await readFile(saved, "utf8"))).digest, copy.digest);
  await assert.rejects(returned.execute("east", { ...notify, key: "retry" }, forbidden), /Waiting for coordinator/);
});
