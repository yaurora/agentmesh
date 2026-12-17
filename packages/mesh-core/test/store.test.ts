import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MeshTaskStore, type MeshTaskRecord } from "../src/index.js";

const now = new Date().toISOString();
const row: MeshTaskRecord = {
  meshTaskId: "task-1", direction: "inbound", protocol: "mcp", projectId: "project",
  callerPeerId: "alice", calleePeerId: "bob", calleeServiceName: "coding",
  localAgentId: "agent-1", localWorkspaceId: "workspace-1",
  state: "input_required", lastSeq: 1, createdAt: now, updatedAt: now,
  pendingPermission: { permissionId: "req-1", kind: "tool", toolName: "read", title: "Review" },
  git: { dirty: true, branch: "review/topic", headSha: "abcdef1234", diffStat: "1 file changed" },
};

const invalid = [
  { localAgentId: "--help" }, { remoteAgentId: 42 }, { callerAgentId: "" },
  { localWorkspaceId: {} }, { remoteWorkspaceId: null }, { callerServiceName: "../other" },
  { remoteTaskId: [] }, { lastSummary: false },
  { pendingPermission: { ...row.pendingPermission, kind: "unknown" } },
  { pendingPermission: { ...row.pendingPermission, permissionId: "" } },
  { pendingPermission: { ...row.pendingPermission, description: 1 } },
  { pendingPermission: null }, { state: "completed" },
  { git: [] }, { git: { headSha: "invalid" } }, { git: { dirty: "false" } },
  { git: { diffStat: {} } }, { git: { branch: 1 } },
].map(fields => ({ ...row, ...fields }));

test("a rejected write never replaces a valid record or publishes malformed task metadata", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await MeshTaskStore.open(dir);
  await store.put(row);
  const updates: MeshTaskRecord[] = [];
  store.subscribe(record => updates.push(record));
  for (const record of invalid) await assert.rejects(store.put(record as MeshTaskRecord), /Invalid mesh task record/);
  assert.deepEqual(updates, []);
  assert.deepEqual(store.list(), [row]);
  assert.deepEqual((await MeshTaskStore.open(dir)).list(), [row]);
});

test("startup drops the retired gateway flag from saved launch requests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launchRequest = { provider: "codex", model: "gpt-5" };
  await writeFile(join(dir, "tasks.json"), JSON.stringify([{ ...row, launchRequest: { ...launchRequest, gateway: false } }]));
  assert.deepEqual((await MeshTaskStore.open(dir)).list(), [{ ...row, launchRequest }]);
  const store = await MeshTaskStore.open(dir);
  await assert.rejects(store.put({ ...row, launchRequest: { ...launchRequest, gateway: true } } as MeshTaskRecord),
    /Invalid mesh task record/);
});

test("startup rejects corrupt identifiers, permission requests and Git snapshots on disk", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const record of invalid) {
    await writeFile(join(dir, "tasks.json"), JSON.stringify([record]));
    await assert.rejects(MeshTaskStore.open(dir), /Invalid mesh task store/);
  }
});
