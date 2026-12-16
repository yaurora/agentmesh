import assert from "node:assert/strict";
import { test } from "node:test";
import { MeshTaskStore, TaskCoordinator, type MeshTaskRecord } from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

test("a changed output reopens only its own check and dependent checks across restart", async t => {
  const { client, dataDir } = await startNode(t, "tcp", "lead");
  await client.refresh();
  const open = async () => new TaskCoordinator({ client, store: await MeshTaskStore.open(dataDir),
    host: new MemoryHost(), allowedProjectIds: ["app"], serviceName: "paseo" });
  const tasks = await open();
  const run = await tasks.plan("owner", { title: "Ship", members: [{ id: "dev", role: "Dev", peerId: "remote" }],
    tasks: ["api", "test", "client"].map(id => ({ id, title: id, memberId: "dev", projectId: "app",
      criteria: ["Review " + id], requires: id === "test" ? ["api"] : [] })) }, null);
  const now = new Date().toISOString();
  const head = "b".repeat(40);
  function output(taskId: string): MeshTaskRecord {
    return { assignment: { runId: run.id, taskId, revision: 1 }, meshTaskId: "attempt-" + taskId,
      direction: "outbound", protocol: "mcp", projectId: "app", callerPeerId: "lead", callerAgentId: "owner",
      calleePeerId: "remote", calleeServiceName: "paseo", remoteAgentId: "worker-" + taskId, lastSeq: 2,
      createdAt: now, updatedAt: now, state: "completed", git: { headSha: head, dirty: false } };
  }
  for (const task of run.tasks) await tasks.store.put(output(task.id));
  await assert.rejects(tasks.acceptOutput(run.id, "test", "attempt-test", head));
  for (const task of run.tasks) await tasks.acceptOutput(run.id, task.id, "attempt-" + task.id, head);
  assert.equal(tasks.acceptedOutput(run.id, "test"), head);
  const changed = "c".repeat(40);
  await tasks.store.put({ ...tasks.store.get("attempt-api")!, git: { headSha: changed, dirty: false } });
  const next = await open();
  assert.equal(next.acceptedOutput(run.id, "api"), undefined);
  assert.equal(next.acceptedOutput(run.id, "test"), undefined);
  assert.equal(next.acceptedOutput(run.id, "client"), head);
  await assert.rejects(next.acceptOutput(run.id, "api", "attempt-api", head));
  await next.acceptOutput(run.id, "api", "attempt-api", changed);
  assert.equal(next.acceptedOutput(run.id, "test"), undefined);
  assert.equal(next.acceptedOutput(run.id, "client"), head);
});
