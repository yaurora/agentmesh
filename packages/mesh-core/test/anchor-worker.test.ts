import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  AgentMeshClient, ClassAHandoff, type AnchorWorkerOptions, AnchorGitMirror, AnchorRpcClient, AnchorWorkerClient, assertClassAExecution,
  DeliveryAnchor, verifyAnchorReply, createPortableCheckpoint, restorePortableCheckpoint, verifyCheckpointReceipt,
  checkWriteScope, ClassBEffectGuard, computeClassBActionDigest, InstallationIdentity,
  MAX_ANCHOR_CHUNK_BYTES, MeshError, restoreMilestoneBundle, signAnchorEnvelope, startAnchorServer,
  type AnchorWorkerHost, type WorkerClientEvent,
} from "../src/index.js";

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
  "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args,
], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })).stdout.trim();

type LeaseTiming = { leaseTtlMs?: number; leaseGraceMs?: number };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "amw-"));
  const dataDir = join(root, "anchor");
  const operator = await InstallationIdentity.open(join(root, "op"));
  let clock = Date.now();
  const now = () => clock;
  t.mock.method(Date, "now", now);
  const anchor = await startAnchorServer({ dataDir, port: 0, anchorPeerId: "anchor",
    operators: new Map([["op", operator.publicKey]]), watchdogIntervalMs: 100 });
  const bearer = await readFile(join(dataDir, "bridge.token"), "utf8");
  const cleanup: (() => Promise<void>)[] = [];
  const workers: AnchorWorkerClient[] = [];
  let closed = false;
  async function dispose() {
    if (closed) return;
    closed = true;
    try {
      for (const worker of workers) await worker.stop();
    } finally {
      for (const close of cleanup) await close();
      await anchor.close();
      await rm(root, { recursive: true, force: true });
    }
  }
  t.after(dispose);

  async function connect(peer: string) {
    const dir = join(root, peer);
    const identity = await InstallationIdentity.open(dir);
    const socket = join(dir, "agentmesh.sock");
    const tokens = new Map<string, string>();
    const stats = { issued: 0, revoked: 0, bound: 0, offline: false, forbiddenAttemptId: "", calls: [] as string[] };
    const server = createServer(async (req, res) => {
      const send = (code: number, data: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.url === "/mesh/identity") return send(200, { peer_id: peer });
      if (req.url?.startsWith("/mesh/service/discover")) return send(200, []);
      if (req.url === "/oauth/token") {
        const form = new URLSearchParams(body);
        const tar = JSON.parse(form.get("options")!);
        if ("target_peer_id" in tar) { stats.bound++; return send(400, {}); }
        assert.equal(form.get("seal"), "true");
        assert.deepEqual(tar.rules[0].allowed_services, ["mcp://anchor"]);
        const token = randomBytes(24).toString("base64");
        tokens.set(token, tar.rules[0].operation.allowed_tools[0]);
        stats.issued++;
        return send(200, { token_type: "Bearer", issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit",
          access_token: token, expires_in: 300 });
      }
      if (req.url === "/oauth/revoke") {
        if (!tokens.delete(new URLSearchParams(body).get("token")!)) return send(400, {});
        stats.revoked++;
        return send(200, {});
      }
      if (req.url === "/mesh/anchor/mcp/anchor") {
        if (stats.offline) { req.socket.destroy(); return; }
        const tool = tokens.get(String(req.headers["x-mesh-authentication"]).slice(7));
        if (!tool) return send(401, {});
        const message = JSON.parse(body);
        if (message.method === "tools/call") {
          if (message.params.name !== tool) return send(403, {});
          stats.calls.push(tool);
          if (tool === "anchor_worker_heartbeat" && stats.forbiddenAttemptId &&
              message.params.arguments.payload.attempts.some((a: { attemptId: string }) => a.attemptId === stats.forbiddenAttemptId)) {
            return send(403, {});
          }
        }
        // Construct fresh headers. An inbound X-Peer-Id is never proof of the sender.
        const target = await fetch("http://127.0.0.1:" + anchor.address.port + "/mcp", {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + bearer, "x-peer-id": peer }, body,
        });
        res.writeHead(target.status, { "content-type": "application/json" }).end(await target.text());
        return;
      }
      return send(200, {});
    });
    server.listen(socket);
    await once(server, "listening");
    await chmod(socket, 0o600);
    const client = new AgentMeshClient({ dataDir: dir, transport: "unix" });
    cleanup.push(async () => {
      client.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      assert.equal(tokens.size, 0);
      assert.equal(stats.issued, stats.revoked);
    });
    await client.refresh();
    const options = { client, identity, anchorPeerId: "anchor", anchorPublicKey: anchor.publicKey, now };
    return { peer, stats, options, rpc: new AnchorRpcClient(options) };
  }
  const op = await connect("op");
  const a = await connect("a");
  const b = await connect("b");
  for (const { peer, options } of [a, b]) {
    await op.rpc.registerWorker({ peerId: peer, publicKey: options.identity.publicKey, manifest: {
      peerId: peer, os: "linux", arch: "arm64", providers: [], load: { active: 0, max: 2 }, updatedAt: now(),
    } });
  }
  const source = join(root, "source");
  await mkdir(source);
  await git(source, "init", "-b", "main");
  await writeFile(join(source, "package.json"), "{}");
  await git(source, "add", "package.json");
  await git(source, "commit", "-m", "base");
  const baseCommit = await git(source, "rev-parse", "HEAD");
  const repoId = "example.org/org/repo";
  async function plan(path = "src", effectClass: "A" | "B" = "A", timing: LeaseTiming = {}) {
    const goal = await op.rpc.submitGoal({ repoId, baseCommit, objective: "o".repeat(320) + "secret",
      acceptanceCriteria: ["green"], guardrails: { allowedEffectClasses: [effectClass], ...timing } });
    const taskId = randomUUID();
    await op.rpc.planTasks({ goalId: goal.goalId, tasks: [
      { taskId, effectClass, writeScope: [path], dependsOn: [], requirements: {} },
    ] });
    return { goalId: goal.goalId, taskId };
  }

  const pins = { expectedAnchorPeerId: "anchor", expectedAnchorPublicKey: anchor.publicKey };
  async function worker(node: typeof a, opts: { now?: () => number; maxTransferBytes?: number; maxConcurrentAttempts?: number; replication?: NonNullable<AnchorWorkerOptions["replication"]> } = {}) {
    // Each worker has a separate clone containing just the original base.
    const repo = join(root, node.peer + "-repo");
    await git(root, "clone", "--no-local", source, repo);
    const stopped: [string, string][] = [];
    const events: WorkerClientEvent[] = [];
    const resumed: string[] = [];
    const host: AnchorWorkerHost = {
      async prepareWorktree({ attemptId, resumeBundle }) {
        let headSha = baseCommit;
        if (resumeBundle) {
          headSha = await restoreMilestoneBundle(repo, resumeBundle.bytes, resumeBundle.baseCommit,
            resumeBundle.expectedHeadSha, resumeBundle.refName);
          resumed.push(resumeBundle.refName);
        }
        const cwd = join(root, attemptId);
        await git(repo, "worktree", "add", "--detach", cwd, headSha);
        return { cwd, workspaceId: attemptId, headSha };
      },
      async startAttempt({ attempt }) { return { agentId: attempt.attemptId }; },
      async stopAttempt(agentId, reason) { stopped.push([agentId, reason]); },
      onEvent(event) { events.push(event); },
    };
    const worker = new AnchorWorkerClient({ rpc: node.rpc, workerPeerId: node.peer, ...pins, host, now, ...opts });
    workers.push(worker);
    await worker.pollOnce();
    return { worker, host, stopped, events, resumed, repo, first: worker.activeAttempts()[0]! };
  }
  return { root, dataDir, anchor, dispose, op, a, b, now, plan, worker, pins, baseCommit, repoId, advance(ms: number) { clock += ms; } };
}

async function edit(cwd: string, name: string, content = name) {
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src", name), content);
}

test("stock route issues and revokes once per call, pins replies, and restricts the compact operator projection", async t => {
  const f = await fixture(t);
  const { goalId } = await f.plan();
  const list = await f.op.rpc.listGoals({});
  assert.equal(list.goals[0]?.goalId, goalId);
  assert.equal(list.goals[0]?.objectivePreview.length, 240);
  assert.equal(list.goals[0]?.taskCounts.pending, 1);
  assert.doesNotMatch(JSON.stringify(list), /secret|acceptanceCriteria|guardrails/);
  await assert.rejects(f.a.rpc.listGoals(), { code: "FORBIDDEN", status: 403 });
  await assert.rejects(f.op.rpc.listGoals({ limit: 101 }), { code: "INVALID_RESPONSE", status: 400 });
  const wrong = new AnchorRpcClient({ ...f.op.options, anchorPublicKey: f.a.options.identity.publicKey });
  await assert.rejects(wrong.listGoals(), { code: "KEY_MISMATCH" });
  assert.throws(() => new AnchorRpcClient({ ...f.op.options, anchorPublicKey: "" }));
  assert.throws(() => new AnchorRpcClient({ ...f.op.options, credentialMode: "auto" as never }));
  const bound = new AnchorRpcClient({ ...f.op.options, credentialMode: "peer-bound-tar" });
  const prior = f.op.stats.issued;
  await assert.rejects(bound.listGoals(), { code: "INVALID_TOKEN" });
  assert.equal(f.op.stats.issued, prior);
  assert.equal(f.op.stats.bound, 1);
  const forged = signAnchorEnvelope(f.op.options.identity, { senderPeerId: "op", targetPeerId: "anchor",
    operation: "anchor_list_goals", payload: {}, now: f.now() });
  await assert.rejects(f.a.options.client.callMcp("anchor", "anchor", "anchor_list_goals", forged, undefined, "stock-v04"),
    { code: "FORBIDDEN" });
  assert.equal(f.op.stats.issued, f.op.stats.revoked);
  assert.ok(f.op.stats.issued > 0);
});

test("chunk helpers round trip multi-part bytes and reject size, chunk count, and corrupted responses", async t => {
  const f = await fixture(t);
  const { goalId } = await f.plan();
  const bytes = randomBytes(520_000);
  const { digest, totalChunks } = await f.op.rpc.uploadBlob({ goalId, bytes, chunkBytes: MAX_ANCHOR_CHUNK_BYTES });
  assert.equal(totalChunks, 2);
  assert.deepEqual(await f.op.rpc.downloadBlob({ digest, goalId }), bytes);
  await assert.rejects(f.op.rpc.uploadBlob({ goalId, bytes, chunkBytes: 1 }), MeshError);
  await assert.rejects(f.op.rpc.downloadBlob({ digest, maxBytes: bytes.length - 1 }), MeshError);
  await assert.rejects(f.op.rpc.downloadBlob({ digest, chunkBytes: MAX_ANCHOR_CHUNK_BYTES + 1 }), MeshError);
  t.mock.method(f.op.rpc, "getArtifactChunk", async () => ({
    digest, index: 0, totalChunks: 1, totalBytes: 3, dataBase64: "YWJj",
  }));
  await assert.rejects(f.op.rpc.downloadBlob({ digest }), { code: "INVALID_RESPONSE" });
});

test("T1 scope checks precede staging, T2 reports metadata, T3 skips dirty files, T4 flushes and stops", async t => {
  const f = await fixture(t);
  const task = await f.plan();
  const { worker, first, stopped } = await f.worker(f.a);
  const { agentId, cwd } = first;
  assert.equal(first.anchorHasBaseCommit, false);
  await worker.pushProgress(agentId, { checksSummary: "base only" });
  assert.equal(f.a.stats.calls.includes("anchor_push_milestone"), false);
  await writeFile(join(cwd, "outside"), "blocked");
  await assert.rejects(worker.onTurnSettled(agentId), { code: "FORBIDDEN" });
  assert.equal(await git(cwd, "rev-parse", "HEAD"), f.baseCommit);
  assert.equal(await git(cwd, "diff", "--cached", "--name-only"), "");
  await unlink(join(cwd, "outside"));
  await edit(cwd, "one");
  for (const target of [f.root, join(cwd, ".git"), "../package.json", ".."]) {
    await symlink(target, join(cwd, "src", "link"));
    await assert.rejects(worker.onTurnSettled(agentId), { code: "FORBIDDEN" });
    assert.equal(await git(cwd, "diff", "--cached", "--name-only"), "");
    await unlink(join(cwd, "src", "link"));
  }
  for (const name of ["ambiguous.", "ambiguous "]) {
    await edit(cwd, name);
    await assert.rejects(worker.onTurnSettled(agentId), { code: "FORBIDDEN" });
    assert.equal(await git(cwd, "diff", "--cached", "--name-only"), "");
    await unlink(join(cwd, "src", name));
  }
  assert.equal(await git(cwd, "rev-parse", "HEAD"), f.baseCommit);
  await Promise.all([worker.onTurnSettled(agentId), worker.onTurnSettled(agentId)]);
  const after = worker.activeAttempts()[0]!;
  assert.equal(after.anchorHasBaseCommit, true);
  assert.equal(after.attempt.milestoneSeq, 1);
  assert.equal(after.lastPushedHeadSha, await git(cwd, "rev-parse", "HEAD"));
  const uploads = () => f.a.stats.calls.filter(tool => tool === "anchor_put_artifact_chunk").length;
  const before = uploads();
  await worker.tickPeriodicMilestones();
  assert.equal(uploads(), before);
  await worker.pushProgress(agentId, { checksSummary: "verified" });
  assert.equal(worker.activeAttempts()[0]?.task.latestMilestone?.checksSummary, "verified");
  await edit(cwd, "two");
  await worker.tickPeriodicMilestones();
  assert.equal(await git(cwd, "rev-parse", "HEAD"), after.lastPushedHeadSha);
  assert.equal(worker.activeAttempts()[0]?.attempt.milestoneSeq, 2);
  await git(cwd, "add", "src/two");
  await git(cwd, "commit", "-m", "native commit");
  await worker.tickPeriodicMilestones();
  assert.equal(worker.activeAttempts()[0]?.attempt.milestoneSeq, 3);
  await edit(cwd, "three");
  await worker.pushProgress(agentId, { snapshotDirty: true, nextStep: "finish" });
  assert.equal(worker.activeAttempts()[0]?.attempt.milestoneSeq, 4);
  await edit(cwd, "four");
  await worker.shutdown();
  assert.deepEqual(stopped, [[agentId, "shutdown"]]);
  const state = await f.op.rpc.getGoalState({ goalId: task.goalId });
  assert.equal(state.tasks[0]?.latestMilestone?.seq, 5);
  assert.equal(state.tasks[0]?.latestMilestone?.headSha, await git(cwd, "rev-parse", "HEAD"));
  assert.equal(await git(cwd, "for-each-ref", "refs/agentmesh-tmp"), "");
});

test("write scope rejects out-of-scope commits and oversize bundles emit a distinct event without advancing progress", async t => {
  const f = await fixture(t);
  await f.plan();
  const { worker, first, events } = await f.worker(f.a, { maxTransferBytes: 64 });
  await edit(first.cwd, "big", randomBytes(1024).toString("hex"));
  await worker.onTurnSettled(first.agentId);
  assert.ok(events.some(e => e.type === "milestone_oversize"));
  assert.equal(worker.activeAttempts()[0]?.lastPushedHeadSha, f.baseCommit);
  assert.equal(f.a.stats.calls.includes("anchor_put_artifact_chunk"), false);
  await assert.rejects(checkWriteScope(first.cwd, f.baseCommit, ["docs"]), { code: "FORBIDDEN" });
  await assert.rejects(checkWriteScope(first.cwd, f.baseCommit, []), { code: "FORBIDDEN" });
  await assert.rejects(restoreMilestoneBundle(first.cwd, Buffer.from("bad"), f.baseCommit, f.baseCommit, "refs/heads/main"));
});

test("watchdog takeover restores only the last cumulative bundle and the zombie is stopped on epoch rejection", async t => {
  const f = await fixture(t);
  const { goalId, taskId } = await f.plan();
  // Suspend A's local clock along with its event loop while the Anchor and transport clock advance.
  const suspended = f.now();
  const a = await f.worker(f.a, { now: () => suspended });
  await edit(a.first.cwd, "one");
  await a.worker.onTurnSettled(a.first.agentId);
  await edit(a.first.cwd, "two");
  const second = await a.worker.onTurnSettled(a.first.agentId);
  assert.equal(second?.baseSha, f.baseCommit);
  assert.equal(second?.seq, 2);
  f.advance(135_001);
  await t.waitFor(async () => assert.equal((await f.op.rpc.listGoals()).recentFailovers[0]?.epoch, 1));
  const b = await f.worker(f.b);
  assert.equal(b.first.attempt.epoch, 2);
  assert.equal(b.first.anchorHasBaseCommit, true);
  assert.equal(b.first.lastPushedHeadSha, second?.headSha);
  assert.deepEqual(b.resumed, ["refs/agentmesh/resume/" + taskId + "/" + b.first.attempt.attemptId]);
  assert.equal(f.b.stats.calls.filter(s => s === "anchor_get_artifact_chunk").length, 1);
  assert.equal(await git(b.first.cwd, "rev-parse", "HEAD"), second?.headSha);
  assert.equal(await readFile(join(b.first.cwd, "src", "one"), "utf8"), "one");
  assert.equal(await readFile(join(b.first.cwd, "src", "two"), "utf8"), "two");
  await edit(b.first.cwd, "three");
  await b.worker.onTurnSettled(b.first.agentId);
  await b.worker.completeAttempt(b.first.agentId, { outcome: "completed", verified: true });
  const state = await f.op.rpc.getGoalState({ goalId });
  assert.equal(state.goal.status, "completed");
  assert.equal(state.tasks[0]?.acceptedHeadSha, await git(b.first.cwd, "rev-parse", "HEAD"));
  await a.worker.tickHeartbeat();
  assert.deepEqual(a.stopped, [[a.first.agentId, "epoch_fenced"]]);
  assert.equal(a.worker.activeAttempts().length, 0);
});

test("a local close flushes progress and leaves the goal active for automatic takeover", async t => {
  const f = await fixture(t);
  const { goalId, taskId } = await f.plan();
  const a = await f.worker(f.a);
  const { agentId, attempt, cwd } = a.first;
  await edit(cwd, "one");
  await a.worker.abandonAttempt(agentId, "closed");
  await a.worker.abandonAttempt(agentId, "failed");
  const heartbeat = t.mock.method(f.a.rpc, "workerHeartbeat");
  await a.worker.tickHeartbeat();
  assert.deepEqual(a.worker.activeAttempts(), []);
  assert.deepEqual(a.stopped, []);
  assert.equal(a.events.filter(e => e.type === "canceled" && e.agentId === agentId &&
    e.attemptId === attempt.attemptId && e.taskId === taskId).length, 1);
  assert.ok(!f.a.stats.calls.includes("anchor_complete_attempt"));
  assert.deepEqual(heartbeat.mock.calls.map(call => call.arguments[0]), [{ attempts: [] }]);
  const state = await f.op.rpc.getGoalState({ goalId });
  assert.equal(state.goal.status, "active");
  assert.equal(state.tasks[0]?.latestMilestone?.seq, 1);
  f.advance(135_001);
  await t.waitFor(async () => assert.equal((await f.op.rpc.listGoals()).recentFailovers[0]?.epoch, 1));
  const b = await f.worker(f.b);
  assert.equal(b.first.attempt.epoch, 2);
  assert.equal(await readFile(join(b.first.cwd, "src", "one"), "utf8"), "one");
  await edit(b.first.cwd, "two");
  await b.worker.onTurnSettled(b.first.agentId);
  await b.worker.completeAttempt(b.first.agentId, { outcome: "completed", verified: true });
  assert.equal((await f.op.rpc.getGoalState({ goalId })).goal.status, "completed");
});

test("abandonment stops renewal even when the final snapshot is unsafe or explicitly disabled", async t => {
  const f = await fixture(t);
  await f.plan();
  await f.plan("docs");
  const a = await f.worker(f.a);
  const second = a.worker.activeAttempts()[1]!;
  await writeFile(join(a.first.cwd, "outside"), "blocked");
  await a.worker.abandonAttempt(a.first.agentId, "failed");
  assert.ok(a.events.some(e => e.type === "error" && e.code === "FORBIDDEN"));
  await mkdir(join(second.cwd, "docs"));
  await writeFile(join(second.cwd, "docs", "note"), "uncommitted");
  await a.worker.abandonAttempt(second.agentId, "canceled", { flushMilestone: false });
  assert.equal(await git(second.cwd, "rev-parse", "HEAD"), f.baseCommit);
  assert.deepEqual(a.worker.activeAttempts(), []);
  assert.ok(!f.a.stats.calls.includes("anchor_complete_attempt"));
});

test("shutdown waits for an in-flight host launch to stop", async t => {
  const f = await fixture(t);
  const a = await f.worker(f.a);
  await f.plan();
  let started!: () => void;
  let resume!: () => void;
  const starting = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  t.mock.method(a.host, "startAttempt", async () => {
    started();
    await gate;
    return { agentId: "late" };
  });
  const poll = a.worker.pollOnce();
  await starting;
  let closed = false;
  const close = a.worker.shutdown().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  resume();
  assert.equal(closed, false);
  await close;
  assert.deepEqual(a.stopped, [["late", "shutdown"]]);
  await poll;
});

for (const status of [403, 409]) test("batch heartbeat isolates a canceled attempt on " + status + " and renews its sibling", async t => {
  const f = await fixture(t);
  const first = await f.plan("src");
  const second = await f.plan("docs");
  const a = await f.worker(f.a);
  assert.equal(a.worker.activeAttempts().length, 2);
  await f.op.rpc.cancelGoal({ goalId: first.goalId });
  // The Anchor normally fences with 409. A transport policy denial can arrive first.
  if (status === 403) f.a.stats.forbiddenAttemptId = a.first.attempt.attemptId;
  f.advance(10_000);
  await a.worker.tickHeartbeat();
  assert.deepEqual(a.stopped, [[a.first.agentId, status === 403 ? "canceled" : "epoch_fenced"]]);
  const [live] = a.worker.activeAttempts();
  assert.equal(live?.goal.goalId, second.goalId);
  assert.equal(live?.leaseExpiresAt, f.now() + 120_000);
  assert.equal(f.a.stats.calls.filter(s => s === "anchor_worker_heartbeat").length, 3);
});

test("unreachable Anchor prevents renewal and the worker self-stops at lease expiry", async t => {
  const f = await fixture(t);
  await f.plan();
  const a = await f.worker(f.a);
  f.a.stats.offline = true;
  await assert.rejects(a.worker.tickHeartbeat(), { code: "UNREACHABLE" });
  assert.equal(a.worker.activeAttempts().length, 1);
  f.advance(120_000);
  await a.worker.tickHeartbeat();
  assert.deepEqual(a.stopped, [[a.first.agentId, "lease_expired_offline"]]);
  assert.ok(a.events.some(e => e.type === "lease_expired_offline"));
  assert.deepEqual(a.worker.activeAttempts(), []);
});

test("Class A enforces pinned lease, worktree containment, Git isolation, egress and write credential policy", async t => {
  const f = await fixture(t);
  await f.plan();
  const { first } = await f.worker(f.a);
  const input = { ...f.pins, expectedWorkerPeerId: "a", cwd: first.cwd, worktreeRoot: f.root, now: f.now(),
    leaseToken: first.leaseToken, gitAllowProtocol: "", egressMode: "none" as const };
  assert.deepEqual(assertClassAExecution(input), first.leaseToken);
  assert.equal(assertClassAExecution({ ...input, egressMode: "read-only" }).effectClass, "A");
  for (const change of [{ gitAllowProtocol: "https" }, { writeCredentialsPresent: true }, { cwd: tmpdir() },
    { worktreeRoot: first.cwd }, { egressMode: "read-write" as const }, { expectedWorkerPeerId: "b" }]) {
    assert.throws(() => assertClassAExecution({ ...input, ...change }), { code: "FORBIDDEN" });
  }
  await f.plan("deploy", "B");
  const claim = await f.b.rpc.claimWork();
  assert.ok(claim.task);
  assert.throws(() => assertClassAExecution({ ...input, expectedWorkerPeerId: "b", leaseToken: claim.leaseToken }), { code: "FORBIDDEN" });
});

test("Class B blocks unavailable, unapproved, mismatched, and fenced operations and persists ambiguous execution", async t => {
  const f = await fixture(t);
  const { goalId } = await f.plan("deploy", "B");
  const claim = await f.a.rpc.claimWork();
  assert.ok(claim.task);
  const { leaseToken } = claim;
  const action = { kind: "publish", target: "staging", approvedHeadSha: f.baseCommit, params: { name: "private-canary", version: 1 } };
  const actionDigest = computeClassBActionDigest(action);
  assert.equal(computeClassBActionDigest({ ...action, target: " staging " }), actionDigest);
  assert.equal(computeClassBActionDigest({ ...action, params: { version: 1, name: "private-canary" } }), actionDigest);
  const options = { ...f.pins, rpc: f.a.rpc, dataDir: join(f.root, "effects"), workerPeerId: "a", now: f.now };
  let guard = await ClassBEffectGuard.open(options);
  let executions = 0;
  const executeAction = async () => ++executions;
  const input = { leaseToken, action, executeAction };
  f.a.stats.offline = true;
  await assert.rejects(guard.execute(input), { code: "UNREACHABLE" });
  f.a.stats.offline = false;
  await assert.rejects(guard.execute(input), { code: "FORBIDDEN" });
  const { openEscalations } = await f.op.rpc.listGoals();
  await f.op.rpc.resolveEscalation({ escalationId: openEscalations[0]!.escalationId,
    resolution: { decision: "approve", approvedHeadSha: f.baseCommit, actionDigest } });
  for (const changed of [{ ...action, target: "production" }, { ...action, approvedHeadSha: "f".repeat(40) }]) {
    await assert.rejects(guard.execute({ ...input, action: changed }), { code: "FORBIDDEN" });
  }
  assert.equal(executions, 0);
  assert.ok(guard.listIntents().every(i => i.status === "aborted"));
  await assert.rejects(guard.execute({ ...input, executeAction: async context => {
    assert.deepEqual(context, { actionDigest, epoch: 1 });
    executions++;
    throw new Error("timeout after send");
  } }), /timeout after send/);
  await guard.stop();
  const path = join(options.dataDir, "anchor-class-b-intents.json");
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(path, "utf8"), /private-canary|signature|staging/);
  guard = await ClassBEffectGuard.open(options);
  const pending = guard.listIntents().at(-1)!;
  assert.equal(pending.status, "pending_reconciliation");
  await assert.rejects(guard.execute(input), { code: "CONFLICT", status: 409 });
  assert.equal(executions, 1);
  await guard.markReconciled(pending.intentId, "aborted");
  assert.equal(await guard.execute(input), 2);
  assert.equal(guard.listIntents().at(-1)?.status, "completed");
  await assert.rejects(guard.execute(input), { code: "CONFLICT", status: 409 });
  await f.op.rpc.cancelGoal({ goalId });
  await assert.rejects(guard.execute({ ...input, action: { ...action, target: "other" } }), { code: "EPOCH_FENCED" });
  assert.equal(executions, 2);
  await guard.stop();
});

test("mirror reads never create a repository and reject invalid lookup keys", async t => {
  const f = await fixture(t);
  const mirror = await AnchorGitMirror.open(f.dataDir);
  assert.equal(await mirror.hasCommit(f.repoId, f.baseCommit), false);
  await assert.rejects(mirror.hasCommit("../unsafe", f.baseCommit));
  await assert.rejects(mirror.hasCommit(f.repoId, "--help"));
});

test("MS08-07: restore epoch two offline after losing both workers and the entire Anchor mirror", async t => {
  const f = await fixture(t);
  const survivor = await mkdtemp(join(tmpdir(), "survivor-"));
  t.after(() => rm(survivor, { recursive: true, force: true }));
  const receiver = await InstallationIdentity.open(survivor);
  const { goalId, taskId } = await f.plan();
  const a = await f.worker(f.a);
  await edit(a.first.cwd, "one", "epoch one");
  const one = (await a.worker.onTurnSettled(a.first.agentId))!;
  const notes = { taskSummary: "Implement feature", decisions: [], checks: [], nextStep: "Review changes", artifacts: [] };
  const first = await createPortableCheckpoint({ ...notes, worker: a.worker.activeAttempts()[0]!,
    identity: f.a.options.identity, domain: "host-a", parent: null });
  await a.worker.abandonAttempt(a.first.agentId);
  f.advance(135_001);
  await t.waitFor(async () => assert.equal((await f.op.rpc.listGoals()).recentFailovers[0]?.epoch, 1));
  const b = await f.worker(f.b);
  assert.equal(b.first.anchorHasBaseCommit, true);
  await edit(b.first.cwd, "two", "epoch two");
  const two = (await b.worker.onTurnSettled(b.first.agentId))!;
  assert.equal(two.epoch, 2);
  const parent = { epoch: one.epoch, seq: one.seq, attemptId: one.attemptId, headSha: one.headSha, revision: first.revision };
  const copy = await createPortableCheckpoint({ ...notes, worker: b.worker.activeAttempts()[0]!,
    identity: f.b.options.identity, domain: "host-b", parent });
  const expected = { goalId, taskId, epoch: 2, seq: 1, parent, attemptId: b.first.attempt.attemptId,
    repoId: f.repoId, baseCommit: f.baseCommit, headSha: two.headSha, revision: copy.revision, writeScope: ["src"],
    producer: { peerId: f.b.peer, domain: "host-b", publicKey: f.b.options.identity.publicKey },
    receiver: { peerId: "survivor", domain: "host-c", publicKey: receiver.publicKey }, anchorDomain: "host-a" };
  const file = join(survivor, "copy.json");
  await writeFile(file, JSON.stringify(copy), { mode: 0o600 });
  await f.dispose();
  await assert.rejects(stat(f.root), { code: "ENOENT" });
  const restored = await restorePortableCheckpoint({ checkpoint: JSON.parse(await readFile(file, "utf8")),
    identity: receiver, dataDir: survivor, expected });
  assert.equal(verifyCheckpointReceipt(restored.receipt, expected).epoch, 2);
  assert.equal(await git(restored.cwd, "rev-parse", "HEAD"), two.headSha);
  assert.equal(await git(restored.cwd, "show", f.baseCommit + ":package.json"), "{}");
  assert.equal(await git(restored.cwd, "show", one.headSha + ":src/one"), "epoch one");
  assert.equal(await readFile(join(restored.cwd, "src/two"), "utf8"), "epoch two");
});

test("MS07-02: a worker must reject a secret before uploading the first milestone chunk", async t => {
  const f = await fixture(t);
  await f.plan();
  const { worker, first } = await f.worker(f.a);
  await edit(first.cwd, "leak", "api_key=do-not-send");
  await assert.rejects(worker.onTurnSettled(first.agentId), { code: "FORBIDDEN" });
  assert.equal(f.a.stats.calls.includes("anchor_put_artifact_chunk"), false);
  await worker.abandonAttempt(first.agentId, "closed", { flushMilestone: false });
});

test("a first milestone exceeding the expanded-content cap reports milestone_oversize before upload", async t => {
  const f = await fixture(t);
  await f.plan();
  const { first, worker, events } = await f.worker(f.a);
  await edit(first.cwd, "large.txt", "a".repeat(8 * 1024 * 1024 + 1));
  await worker.onTurnSettled(first.agentId);
  assert.ok(events.some(event => event.type === "milestone_oversize"));
  assert.equal(f.a.stats.calls.includes("anchor_put_artifact_chunk"), false);
  await worker.abandonAttempt(first.agentId, "closed", { flushMilestone: false });
});

export async function handoffFixture(t: TestContext, timing: LeaseTiming = {}) {
  const f = await fixture(t);
  const ids = await f.plan("src", "A", timing);
  const offline = new Set<string>();
  let failure: "expiry" | "quorum" | undefined;
  let receiverClockOffset = 0;
  const failTransfer = (kind: typeof failure) => { failure = kind; };
  const participant = (node: typeof f.a) => ({
    peerId: node.peer, publicKey: node.options.identity.publicKey, domain: "host-" + node.peer,
  });
  const config = {
    ...ids, dataDir: join(f.root, "replica"),
    anchor: { peerId: "anchor", publicKey: f.anchor.publicKey, domain: "host-anchor" },
    receiver: participant(f.op), producer: participant(f.a), successor: participant(f.b),
    repoId: f.repoId, baseCommit: f.baseCommit, writeScope: ["src"], now: () => f.now() + receiverClockOffset,
    voters: ["one", "two", "three"].map(domain => ({ domain, dir: join(f.root, domain) })),
    available: (domain: string) => !offline.has(domain) &&
      !(failure === "quorum" && readdirSync(join(f.root, "replica")).length > 1),
  };
  return { f, config, offline, failTransfer, beforeCapture() {
    if (failure === "expiry") receiverClockOffset = 120_000;
  } };
}

async function managed(t: TestContext, selfReceive = false) {
  const { f, config, offline, failTransfer, beforeCapture } = await handoffFixture(t);
  const handoff = await ClassAHandoff.provision(config);
  await handoff.manage(f.anchor);
  const replication = handoff.replication({ identity: f.a.options.identity, receiverIdentity: f.op.options.identity,
    operator: selfReceive ? f.a.rpc : f.op.rpc,
    context: async ({ task }) => {
      beforeCapture();
      return { taskSummary: "Run " + task.latestMilestone!.seq, decisions: [], checks: [],
        nextStep: "Implement next change", artifacts: [] };
    },
  });
  const { worker, first, events } = await f.worker(f.a, { replication, maxConcurrentAttempts: 1 });
  async function push(name: string) {
    await edit(first.cwd, name);
    return (await worker.onTurnSettled(first.agentId))!;
  }
  return { ...f, config, offline, handoff, worker, first, push, events, failTransfer };
}

test("managed Class A replicates each milestone via signed blobs and keeps confirmed lineage on reopen", async t => {
  const f = await managed(t);
  assert.equal(await f.handoff.latest(), null);
  assert.equal((await f.op.rpc.getGoalState({ goalId: f.config.goalId })).recovery, undefined);
  const one = await f.push("one");
  const receipt = (await f.handoff.latest())!;
  assert.equal(receipt.headSha, one.headSha);
  assert.equal(receipt.parent, null);
  const two = await f.push("two");
  const latest = (await (await ClassAHandoff.open(f.config)).latest())!;
  assert.equal(latest.headSha, two.headSha);
  assert.equal(latest.parent?.revision, receipt.revision);
  assert.equal(latest.seq, 2);
  assert.equal(latest.stage, "recoverable");
  assert.equal(f.op.stats.calls.filter(op => op === "anchor_get_artifact_chunk").length, 2);
  assert.equal(f.a.stats.calls.filter(op => op === "anchor_put_artifact_chunk").length, 4);
  f.op.stats.offline = true;
  await assert.rejects(f.push("three"));
  assert.equal(await f.handoff.latest(), null);
});

test("managed Class A loses both original disks mid-run and dispatches one eligible successor on a majority", async t => {
  const f = await managed(t);
  const first = await f.push("one");
  const old = (await f.handoff.latest())!;
  const m = await f.push("two");
  const originalDeadline = await f.handoff.deadline();
  f.advance(12_000);
  await f.worker.tickHeartbeat();
  await f.anchor.close();
  await Promise.all([f.dataDir, f.first.cwd, f.root + "/source", f.root + "/a-repo"].map(dir => rm(dir, { recursive: true })));
  f.offline.add("one");
  const survivor = await ClassAHandoff.open(f.config);
  const receipt = (await survivor.latest())!;
  const { graceUntil, leaseExpiresAt } = await survivor.deadline();
  assert.equal(leaseExpiresAt, originalDeadline.leaseExpiresAt + 12_000);
  assert.notEqual(first.headSha, m.headSha);
  let calls = 0;
  const ready = { network: true, eligible: true, pendingEffects: false };
  const input: Parameters<typeof survivor.continueOnce>[0] = {
    workDir: join(f.root, "private"), identity: f.b.options.identity, epoch: 1, revision: receipt.revision, ready: async () => ready,
    async run({ cwd, manifest, epoch }) {
      calls++;
      assert.equal(epoch, 2);
      assert.equal(await git(cwd, "rev-parse", "HEAD"), m.headSha);
      assert.equal(manifest.taskSummary, "Run 2");
      assert.equal(await readFile(join(cwd, "src/one"), "utf8"), "one");
      await edit(cwd, "three");
      await git(cwd, "add", "src/three");
      await git(cwd, "commit", "-m", "continue");
    },
  };
  f.advance(graceUntil - f.now() - 1);
  await assert.rejects(survivor.continueOnce(input));
  f.advance(1);
  await assert.rejects(survivor.continueOnce({ ...input, epoch: 0 }), { code: "EPOCH_FENCED", status: 409 });
  await assert.rejects(survivor.continueOnce({ ...input, revision: old.revision }));
  await assert.rejects(survivor.continueOnce({ ...input, identity: f.a.options.identity }));
  f.offline.add("two");
  await assert.rejects(survivor.continueOnce(input), { code: "UNREADY" });
  f.offline.clear();
  for (const missing of [{ network: false }, { eligible: false }, { pendingEffects: true }]) {
    await assert.rejects(survivor.continueOnce({ ...input, ready: async () => ({ ...ready, ...missing }) }));
  }
  assert.equal(calls, 0);
  f.offline.add("one");
  const rival = await ClassAHandoff.open(f.config);
  const outcomes = await Promise.allSettled([survivor.continueOnce(input), rival.continueOnce(input)]);
  const winners = outcomes.filter(r => r.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.equal(calls, 1);
  const result = winners[0]!.value;
  assert.equal(result.epoch, 2);
  assert.ok(result.cwd.startsWith(join(input.workDir, ".continuation-")));
  assert.equal(await git(result.cwd, "rev-parse", "HEAD^"), m.headSha);
  assert.equal(result.headSha, await git(result.cwd, "rev-parse", "HEAD"));
  assert.equal(result.revision, receipt.revision);
  assert.equal("leaseToken" in result, false);
  await assert.rejects((await ClassAHandoff.open(f.config)).continueOnce(input), { code: "EPOCH_FENCED", status: 409 });
});

test("managed Class A checks quorum before cached lease replies, cancellation and publication", async t => {
  const f = await managed(t);
  const m = await f.push("one");
  const { attemptId, leaseId, epoch } = f.first.attempt;
  const attempts = [{ attemptId, leaseId, epoch }];
  const request = randomUUID();
  await f.a.rpc.workerHeartbeat({ attempts }, request);
  f.offline.add("one");
  f.offline.add("two");
  await assert.rejects(f.a.rpc.workerHeartbeat({ attempts }, request), { code: "UNREADY" });
  await assert.rejects(f.op.rpc.cancelGoal({ goalId: f.config.goalId }), { code: "UNREADY" });
  await assert.rejects(f.a.rpc.pushMilestone({ ...attempts[0]!, baseSha: m.baseSha,
    headSha: m.headSha, bundleDigest: m.bundleDigest }), { code: "UNREADY" });
  f.offline.clear();
  assert.equal((await f.handoff.latest())?.seq, 1);
  await assert.rejects(f.worker.completeAttempt(f.first.agentId, { outcome: "completed", verified: true }),
    { code: "FORBIDDEN" });
  await f.op.rpc.cancelGoal({ goalId: f.config.goalId });
  assert.equal(await f.handoff.latest(), null);
  await assert.rejects(f.a.rpc.workerHeartbeat({ attempts }, request), { code: "EPOCH_FENCED", status: 409 });
});

test("managed Class A restarts fenced, including the old watchdog and a replayed signed heartbeat", async t => {
  const f = await managed(t);
  const m = await f.push("one");
  const { attemptId, leaseId, epoch } = f.first.attempt;
  const attempts = [{ attemptId, leaseId, epoch }];
  const requestId = randomUUID();
  await f.a.rpc.workerHeartbeat({ attempts }, requestId);
  const receipt = (await f.handoff.latest())!;
  const { graceUntil } = await f.handoff.deadline();
  await f.anchor.close();
  const config = { anchorPeerId: "anchor", dataDir: f.dataDir, operators: new Map([["op", f.config.receiver.publicKey]]) };
  await assert.rejects(DeliveryAnchor.open(config), { code: "FORBIDDEN" });
  const handoff = await ClassAHandoff.open(f.config);
  f.advance(graceUntil - f.now());
  const run = async ({ cwd }: { cwd: string }) => {
    await edit(cwd, "two");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-m", "resume");
  };
  const grant = { workDir: join(f.root, "private"), identity: f.b.options.identity, revision: receipt.revision, epoch, run,
    ready: async () => ({ network: true, pendingEffects: false, eligible: true }) };
  const wire = join(f.config.dataDir, receipt.revision, "portable.json");
  const saved = await readFile(wire);
  const stale = JSON.parse(saved.toString("utf8"));
  stale.manifest.nextStep = "not authorized";
  await writeFile(wire, JSON.stringify(stale));
  await assert.rejects(handoff.continueOnce(grant));
  await writeFile(wire, saved);
  await handoff.continueOnce(grant);
  const old = await DeliveryAnchor.open({ ...config, handoff: await ClassAHandoff.open(f.config) });
  try {
    await assert.rejects(old.tickWatchdog(), { code: "EPOCH_FENCED", status: 409 });
    for (const [operation, payload] of [
      ["anchor_worker_heartbeat", { attempts }], ["anchor_claim_work", {}],
      ["anchor_push_milestone", { ...attempts[0], headSha: m.headSha, baseSha: m.baseSha, bundleDigest: m.bundleDigest }],
    ] as const) {
      const request = signAnchorEnvelope(f.a.options.identity, { senderPeerId: "a", targetPeerId: "anchor",
        anchorPeerId: "anchor", operation, requestId, payload, now: f.now() });
      const reply = verifyAnchorReply(await old.handleRequest("a", request), { expectedRequestId: requestId,
        expectedSenderPublicKey: f.anchor.publicKey, expectedSenderPeerId: "anchor", expectedTargetPeerId: "a", now: f.now() });
      assert.equal(reply.ok, false);
      assert.deepEqual(reply.payload, { code: "EPOCH_FENCED", status: 409 });
    }
  } finally { await old.stop(); }
});

test("managed Class A cannot acknowledge its own transfer using a worker RPC in the operator slot", async t => {
  const f = await managed(t, true);
  await assert.rejects(f.push("one"), { code: "FORBIDDEN" });
  assert.equal(await f.handoff.latest(), null);
  assert.equal(f.events.some(event => event.type === "milestone"), false);
  assert.equal(f.worker.activeAttempts().length, 0);
});

test("managed Class A refuses an unguarded restart with a missing or pre-management ledger", async t => {
  const f = await managed(t);
  await f.anchor.close();
  const path = join(f.dataDir, "ledger.json");
  const config = { anchorPeerId: "anchor", dataDir: f.dataDir, operators: new Map([["op", f.config.receiver.publicKey]]) };
  const ledger = JSON.parse(await readFile(path, "utf8"));
  delete ledger.handoffId;
  await writeFile(path, JSON.stringify(ledger));
  await assert.rejects(DeliveryAnchor.open(config));
  await unlink(path);
  await assert.rejects(DeliveryAnchor.open(config));
});

test("managed Class A keeps failed or published continuation output out of private storage and forbids replay", async t => {
  const f = await managed(t);
  await f.push("one");
  const receipt = (await f.handoff.latest())!;
  await f.anchor.close();
  f.advance((await f.handoff.deadline()).graceUntil - f.now());
  const workDir = join(f.root, "private");
  let calls = 0;
  const input = {
    workDir, identity: f.b.options.identity, epoch: 1, revision: receipt.revision,
    ready: async () => ({ network: true, eligible: true, pendingEffects: false }),
    async run({ cwd }: { cwd: string }) {
      calls++;
      await edit(cwd, "two");
      await git(cwd, "add", ".");
      await git(cwd, "commit", "-m", "private candidate");
      await git(cwd, "update-ref", "refs/agentmesh/accepted/claim", "HEAD");
    },
  };
  const link = join(f.root, "alias");
  await symlink(f.config.dataDir, link, "dir");
  for (const dir of [f.config.dataDir, join(link, "child"), f.root, f.config.voters[0]!.dir]) {
    await assert.rejects(f.handoff.continueOnce({ ...input, workDir: dir }));
  }
  assert.equal(calls, 0);
  await assert.rejects(f.handoff.continueOnce(input), { code: "FORBIDDEN" });
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(workDir), []);
  await assert.rejects(f.handoff.continueOnce(input), { code: "EPOCH_FENCED", status: 409 });
});

test("managed Class A cleans only the new replica on expiry or receipt quorum failure", async t => {
  for (const failure of ["expiry", "quorum"] as const) {
    const f = await managed(t);
    await f.push("one");
    const prior = (await f.handoff.latest())!;
    const file = join(f.config.dataDir, prior.revision, "portable.json");
    const saved = await readFile(file);
    f.failTransfer(failure);
    await assert.rejects(f.push("two"));
    assert.deepEqual(await readdir(f.config.dataDir), [prior.revision]);
    assert.deepEqual(await readFile(file), saved);
    assert.equal(f.events.filter(e => e.type === "milestone").length, 1);
  }
});

test("managed Class A rejects cached grants at request expiry and keeps clean conflicts out of pending", async t => {
  const f = await managed(t);
  await f.anchor.close();
  const old = await DeliveryAnchor.open({ dataDir: f.dataDir, anchorPeerId: "anchor", handoff: f.handoff,
    operators: new Map([["op", f.config.receiver.publicKey]]) });
  try {
    const { attemptId, epoch, leaseId } = f.first.attempt;
    const requestId = randomUUID();
    const issuedAt = f.now();
    const heartbeat = async (at: number, attempts = [{ attemptId, epoch, leaseId }]) => {
      const envelope = signAnchorEnvelope(f.a.options.identity, { senderPeerId: "a", targetPeerId: "anchor",
        operation: "anchor_worker_heartbeat", payload: { attempts }, requestId, now: issuedAt, ttlMs: 300_000 });
      return old.handleRequest("a", envelope, undefined, at);
    };
    assert.equal((await heartbeat(f.now())).ok, true);
    const { leaseExpiresAt } = await f.handoff.deadline();
    assert.deepEqual((await heartbeat(leaseExpiresAt)).payload, { code: "EPOCH_FENCED", status: 409 });
    assert.deepEqual((await heartbeat(f.now(), [])).payload, { code: "CONFLICT", status: 409 });
    assert.equal((await f.handoff.deadline()).leaseExpiresAt, leaseExpiresAt);
    const prior = f.now();
    f.advance(120_000);
    assert.deepEqual((await heartbeat(prior)).payload, { code: "EPOCH_FENCED", status: 409 });
  } finally { await old.stop(); }
});

test("managed Class A binds locally before voter writes and blocks issuance after failed publication", async t => {
  const { f, config } = await handoffFixture(t);
  await f.anchor.close();
  const settings = { dataDir: f.dataDir, anchorPeerId: "anchor", operators: new Map([["op", config.receiver.publicKey]]) };
  const anchor = await DeliveryAnchor.open(settings);
  let inject = true;
  const handoff = await ClassAHandoff.provision({ ...config, available: domain => {
    // Drop two writes only once the durable local binding is visible.
    if (!inject || domain === "one") return true;
    return !JSON.parse(readFileSync(join(f.dataDir, "ledger.json"), "utf8")).handoffId;
  } });
  const claim = () => anchor.handleRequest("a", signAnchorEnvelope(f.a.options.identity, {
    senderPeerId: "a", targetPeerId: "anchor", operation: "anchor_claim_work", payload: {}, now: f.now(),
  }));
  try {
    const wrong = await ClassAHandoff.provision({ ...config, taskId: randomUUID(),
      voters: config.voters.map(v => ({ ...v, dir: v.dir + "-wrong" })) });
    await assert.rejects(wrong.manage(anchor), { code: "FORBIDDEN" });
    assert.equal(await anchor.tickWatchdog(), 0);
    await assert.rejects(handoff.manage(anchor), { code: "UNREADY" });
    inject = false;
    assert.deepEqual((await claim()).payload, { code: "UNREADY", status: 503 });
    await assert.rejects(anchor.tickWatchdog(), { code: "UNREADY" });
  } finally { await anchor.stop(); }
  await assert.rejects(DeliveryAnchor.open(settings), { code: "FORBIDDEN" });
  await assert.rejects(DeliveryAnchor.open({ ...settings, handoff: await ClassAHandoff.open(config) }), { code: "UNREADY" });
});

test("MS08-02: elapsed lease expiration fences a worker despite wall clock rollback", async t => {
  const f = await fixture(t);
  await f.plan();
  let elapsed = 0;
  const options = { maxConcurrentAttempts: 1, monotonicNow: () => elapsed };
  const { worker, stopped, first } = await f.worker(f.a, options);
  f.advance(-4000);
  elapsed += first.leaseToken.expiresAt - first.leaseToken.issuedAt + 1;
  await worker.tickHeartbeat();
  assert.deepEqual(stopped, [[first.agentId, "lease_expired_offline"]]);
  assert.equal(worker.activeAttempts().length, 0);
});

test("MS08-02: a failed stop keeps a fenced slot and retries only the stop", async t => {
  const f = await fixture(t);
  await f.plan();
  const { worker, host, first } = await f.worker(f.a, { maxConcurrentAttempts: 1 });
  let attempts = 0;
  host.stopAttempt = async agentId => {
    assert.equal(agentId, first.agentId);
    if (++attempts === 1) throw new Error("Stop not acknowledged");
  };
  f.advance(135_000);
  await assert.rejects(worker.tickHeartbeat(), /Stop not acknowledged/);
  assert.equal(worker.activeAttempts()[0]?.fenced, true);
  await worker.tickHeartbeat();
  assert.equal(attempts, 2);
  assert.deepEqual(worker.activeAttempts(), []);
});

test("MS07/MS09: an oversize final milestone cannot complete a previous revision", async t => {
  const f = await fixture(t);
  await f.plan();
  const { worker, first, events } = await f.worker(f.a, { maxTransferBytes: 4096 });
  await edit(first.cwd, "ok");
  const saved = await worker.onTurnSettled(first.agentId);
  assert.ok(saved?.headSha);
  await edit(first.cwd, "large", randomBytes(10000).toString("hex"));
  await worker.onTurnSettled(first.agentId);
  assert.ok(events.some(e => e.type === "milestone_oversize"));
  await assert.rejects(worker.completeAttempt(first.agentId, { outcome: "completed", verified: true }), { code: "CONFLICT" });
  assert.ok(!f.a.stats.calls.includes("anchor_complete_attempt"));
});

test("MS08-02: pending stop does not suppress a healthy sibling heartbeat", async t => {
  const f = await fixture(t);
  await f.plan();
  const { worker, host, first } = await f.worker(f.a);
  f.advance(10_000);
  await f.plan("docs");
  await worker.pollOnce();
  const second = worker.activeAttempts()[1]!;
  assert.ok(second.leaseExpiresAt > first.leaseExpiresAt);
  host.stopAttempt = async agent => { if (agent === first.agentId) throw new Error("Stop not acknowledged"); };
  f.advance(first.leaseExpiresAt - f.now());
  try {
    await assert.rejects(worker.tickHeartbeat(), /Stop not acknowledged/);
    const live = worker.activeAttempts().find(s => s.agentId === second.agentId);
    assert.ok(live && !live.fenced && live.leaseExpiresAt > second.leaseExpiresAt);
  } finally { host.stopAttempt = async () => {}; }
});

test("MS04-02: route loss inside the lease renews the original worker without redispatch", async t => {
  const f = await fixture(t);
  await f.plan();
  const { worker, stopped, first } = await f.worker(f.a);
  f.a.stats.offline = true;
  await assert.rejects(worker.tickHeartbeat(), { code: "UNREACHABLE" });
  f.advance(10_000);
  f.a.stats.offline = false;
  await worker.tickHeartbeat();
  const active = worker.activeAttempts();
  assert.equal(active.length, 1);
  assert.equal(active[0]?.attempt.attemptId, first.attempt.attemptId);
  assert.equal(active[0]?.attempt.epoch, first.attempt.epoch);
  assert.equal(active[0]?.agentId, first.agentId);
  assert.ok(active[0]!.leaseExpiresAt > first.leaseExpiresAt);
  assert.deepEqual(stopped, []);
});

function raftFixture() {
  const voters = ["one", "two", "three"].map((domain, i) => ({ domain, memberId: String(i + 1) }));
  const rows = new Map<string, { value: string; revision: string }>();
  let generation = 0;
  const register = {
    onPending: undefined as (() => Promise<void>) | undefined,
    onReceipt: undefined as (() => Promise<void>) | undefined,
    clusterId: "test-cluster", voters, available: true, loseReply: false, rejectGrant: false, protected: false, guards: [] as unknown[],
    async read(key: string) {
      if (!this.available) throw new MeshError("UNREADY", "No quorum", 503);
      return rows.get(key) ?? null;
    },
    async compareAndSet(key: string, revision: string | null, value: string, guard?: { protectMs: number } | { requireExpired: true }) {
      this.guards.push(guard);
      if (this.onPending && JSON.parse(value).vote.pending) await this.onPending();
      const existing = rows.get(key);
      if (this.onReceipt && existing && JSON.parse(value).vote.receipt?.revision !== JSON.parse(existing.value).vote.receipt?.revision)
        await this.onReceipt();
      if (this.rejectGrant && guard && "protectMs" in guard) throw new MeshError("UNREADY", "Grant unavailable", 503);
      if (this.protected && guard && "requireExpired" in guard) {
        this.protected = false;
        throw new MeshError("UNREADY", "Lease still live", 425);
      }
      if (!this.available) throw new MeshError("UNREADY", "No quorum", 503);
      if ((rows.get(key)?.revision ?? null) !== revision) throw new MeshError("EPOCH_FENCED", "Stale", 409);
      const next = "opaque-" + ++generation;
      rows.set(key, { value, revision: next });
      if (this.loseReply) throw new MeshError("UNREADY", "Reply lost", 503);
      return next;
    },
  };
  return register;
}

async function raftSetup(t: TestContext, timing: LeaseTiming = {}) {
  const { f, config: { voters, available, ...config } } = await handoffFixture(t, timing);
  config.anchor.domain = config.producer.domain = "one";
  config.successor.domain = config.receiver.domain = "two";
  return { f, config, register: raftFixture() };
}

test("Raft binds one task to a fixed three-domain membership without local fallback", async t => {
  const { f, config, register } = await raftSetup(t);
  const { voters } = register;
  for (const bad of [voters.slice(1), [...voters, voters[0]!], [voters[0]!, voters[0]!, voters[2]!],
    [voters[0]!, { ...voters[1]!, memberId: voters[0]!.memberId }, voters[2]!]]) {
    await assert.rejects(ClassAHandoff.provisionRaft(config, { ...register, voters: bad }));
  }
  await assert.rejects(ClassAHandoff.provisionRaft({ ...config, receiver: { ...config.receiver, domain: "one" } }, register));
  await assert.rejects(ClassAHandoff.provisionRaft({ ...config, receiver: { ...config.receiver, domain: "other" } }, register));
  const h = await ClassAHandoff.provisionRaft(config, register);
  await h.manage(f.anchor);
  await assert.rejects(ClassAHandoff.provisionRaft(config, register), { code: "EPOCH_FENCED" });
  await ClassAHandoff.openRaft({ ...config, dataDir: join(f.root, "independent") }, { ...register, voters: [...voters].reverse() });
  await assert.rejects(ClassAHandoff.openRaft(config, { ...register, clusterId: "other" }));
  await assert.rejects(ClassAHandoff.openRaft(config, { ...register, voters: voters.map(v => ({ ...v, memberId: v.memberId + "0" })) }));
  register.available = false;
  await assert.rejects(f.a.rpc.claimWork(), { code: "UNREADY" });
  await assert.rejects(ClassAHandoff.openRaft(config, register), { code: "UNREADY" });
});


async function raftManaged(t: TestContext) {
  const { f, config, register } = await raftSetup(t);
  const handoff = await ClassAHandoff.provisionRaft(config, register);
  await handoff.manage(f.anchor);
  const remote = { ...config, dataDir: join(f.root, "remote") };
  const survivor = await ClassAHandoff.openRaft(remote, register);
  const status = async () => (await f.op.rpc.getGoalState({ goalId: config.goalId })).recovery;
  const replication = handoff.replication({
    identity: f.a.options.identity,
    context: async () => ({ taskSummary: "Isolated change", decisions: [], checks: [], nextStep: "Continue", artifacts: [] }),
    async deliver(offer) {
      assert.deepEqual(await status(), { taskId: config.taskId, authority: "raft-2-of-3", checkpoint: "unconfirmed" });
      const { attemptId, leaseId, epoch } = first.attempt;
      await assert.rejects(f.a.rpc.completeAttempt({ attemptId, leaseId, epoch, outcome: "completed", verified: true }),
        { code: "CONFLICT" });
      await survivor.receiveCheckpoint(offer, { receiverIdentity: f.op.options.identity, operator: f.op.rpc });
    },
  });
  const { worker, first } = await f.worker(f.a, { replication, maxConcurrentAttempts: 1 });
  await edit(first.cwd, "one");
  const m = (await worker.onTurnSettled(first.agentId))!;
  assert.deepEqual(await status(), { taskId: config.taskId, authority: "raft-2-of-3", checkpoint: "recoverable" });
  const { graceUntil } = await survivor.deadline();
  const runs: number[] = [];
  const poll = {
    workDir: join(f.root, "private"), identity: f.b.options.identity,
    signal: new AbortController().signal, maxAttempts: 3, intervalMs: 1,
    ready: async () => ({ network: true, eligible: true, pendingEffects: false }),
    async run({ cwd, epoch }: { cwd: string; epoch: number }) {
      runs.push(epoch);
      assert.equal(await git(cwd, "rev-parse", "HEAD"), m.headSha);
      await edit(cwd, "two");
      await git(cwd, "add", ".");
      await git(cwd, "commit", "-m", "continued");
    },
  };
  return { f, remote, register, survivor, poll, graceUntil, runs, status, worker, first, m };
}

test("Raft polling restores separate receiver bytes once after grace, fences the original and survives reopen", async t => {
  const { f, remote, register, survivor, poll, graceUntil, runs, status } = await raftManaged(t);
  f.advance(graceUntil - f.now() - 1);
  await assert.rejects(survivor.pollSuccessor(poll), { code: "UNREADY" });
  assert.deepEqual(runs, []);
  assert.deepEqual(register.guards.filter(Boolean), [{ protectMs: 135_000 }]);
  const other = await ClassAHandoff.openRaft(remote, register);
  f.advance(1);
  await assert.rejects(f.a.rpc.claimWork(), { code: "EPOCH_FENCED" });
  const results = await Promise.allSettled([survivor.pollSuccessor(poll), other.pollSuccessor(poll)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(runs, [2]);
  await assert.rejects(status(), { code: "EPOCH_FENCED" });
  await assert.rejects((await ClassAHandoff.openRaft(remote, register)).pollSuccessor(poll), { code: "EPOCH_FENCED" });
});

test("Raft polling bounds unavailable reads, honors cancellation and never retries an uncertain decision", async t => {
  const { f, register, survivor, remote, poll, graceUntil, runs } = await raftManaged(t);
  await f.anchor.close();
  f.advance(graceUntil - f.now());
  register.available = false;
  await assert.rejects(survivor.pollSuccessor(poll), { code: "UNREADY" });
  register.available = true;
  await assert.rejects(survivor.pollSuccessor({ ...poll, signal: AbortSignal.abort() }));
  const stopping = new AbortController();
  await assert.rejects(survivor.pollSuccessor({ ...poll, signal: stopping.signal, timeoutMs: 5_000,
    ready: () => {
      stopping.abort();
      return new Promise(() => {});
    },
  }), { name: "AbortError" });
  await assert.rejects(survivor.pollSuccessor({ ...poll, timeoutMs: 5 }), { code: "UNREADY" });
  register.protected = true;
  register.loseReply = true;
  await assert.rejects(survivor.pollSuccessor(poll), { code: "UNREADY" });
  assert.deepEqual(register.guards.slice(-2), [{ requireExpired: true }, { requireExpired: true }]);
  register.loseReply = false;
  await assert.rejects((await ClassAHandoff.openRaft(remote, register)).pollSuccessor(poll), { code: "EPOCH_FENCED" });
  assert.deepEqual(runs, []);
  assert.deepEqual(await readdir(poll.workDir), []);
});

test("Raft renewals refresh the server clock only on an actual lease extension", async t => {
  const { f, register, config } = await raftSetup(t, { leaseTtlMs: 30_000, leaseGraceMs: 1_000 });
  const h = await ClassAHandoff.provisionRaft(config, register);
  await h.manage(f.anchor);
  const { worker } = await f.worker(f.a, { maxConcurrentAttempts: 1 });
  const before = await h.deadline();
  assert.equal(before.graceUntil, f.now() + 31_000);
  f.advance(5_000);
  await worker.tickHeartbeat();
  assert.equal((await h.deadline()).graceUntil, before.graceUntil + 5_000);
  assert.deepEqual(register.guards.filter(Boolean), [{ protectMs: 31_000 }, { protectMs: 31_000 }]);
});


test("Raft producer completion needs a confirmed receipt, queues verification and disables takeover", async t => {
  const { f, remote, register, survivor, poll, graceUntil, runs, worker, first, m, status } = await raftManaged(t);
  const revision = (await survivor.latest())!.revision;
  const result = await worker.completeAttempt(first.agentId, { outcome: "completed", verified: true, checksPassed: true });
  assert.equal(result.task.state, "verifying");
  assert.equal(result.task.candidateHeadSha, m.headSha);
  assert.equal(result.task.acceptedRef, undefined);
  assert.equal(result.task.acceptedHeadSha, undefined);
  assert.equal(result.goalStatus, "active");
  assert.equal(await survivor.previousReceiptRevision(), revision);
  assert.equal(await survivor.latest(), null);
  assert.equal((await status())?.checkpoint, "recoverable");
  f.advance(graceUntil - f.now());
  await assert.rejects(survivor.deadline(), { code: "UNREADY" });
  await assert.rejects((await ClassAHandoff.openRaft(remote, register)).pollSuccessor(poll), { code: "EPOCH_FENCED" });
  assert.deepEqual(runs, []);
});


test("Raft pending reservation lost before mutation can only be cleared by the bound issuer", async t => {
  const { f, config, register } = await raftSetup(t);
  const issuer = await ClassAHandoff.provisionRaft(config, register);
  await issuer.manage(f.anchor);
  register.loseReply = true;
  await assert.rejects(f.a.rpc.claimWork(), { code: "UNREADY" });
  register.loseReply = false;
  const count = register.guards.length;
  const survivor = await ClassAHandoff.openRaft({ ...config, dataDir: join(f.root, "remote") }, register);
  await assert.rejects(survivor.latest(), { code: "UNREADY", status: 425, message: "Raft mutation in progress." });
  await assert.rejects(survivor.previousReceiptRevision(), { code: "UNREADY", status: 425 });
  assert.equal(register.guards.length, count);
  const state = await f.op.rpc.getGoalState({ goalId: config.goalId });
  assert.equal(state.attempts.length, 0);
  assert.equal(register.guards.length, count + 1);
  register.loseReply = true;
  await assert.rejects(f.a.rpc.claimWork(), { code: "UNREADY" });
  register.loseReply = false;
  await f.anchor.close();
  const reopened = await DeliveryAnchor.open({ anchorPeerId: "anchor", dataDir: f.dataDir,
    operators: new Map([["op", config.receiver.publicKey]]), handoff: await ClassAHandoff.openRaft(config, register) });
  try { assert.equal(await survivor.latest(), null); }
  finally { await reopened.stop(); }
});

test("Raft pending stays blocked if the grant changed the protected ledger before CAS failed", async t => {
  const { f, config, register } = await raftSetup(t);
  await (await ClassAHandoff.provisionRaft(config, register)).manage(f.anchor);
  register.rejectGrant = true;
  await assert.rejects(f.a.rpc.claimWork(), { code: "UNREADY" });
  register.rejectGrant = false;
  const count = register.guards.length;
  await assert.rejects(f.a.rpc.claimWork(), { code: "UNREADY" });
  await f.anchor.close();
  const handoff = await ClassAHandoff.openRaft(config, register);
  await assert.rejects(DeliveryAnchor.open({ anchorPeerId: "anchor", dataDir: f.dataDir,
    operators: new Map([["op", config.receiver.publicKey]]), handoff }), { code: "UNREADY" });
  assert.equal(register.guards.length, count);
});


test("Raft receiver retries a stale receipt CAS after a concurrent heartbeat extends the same lease", async t => {
  const { f, register, worker, first, survivor, graceUntil } = await raftManaged(t);
  const parent = await survivor.previousReceiptRevision();
  let writes = 0;
  register.onReceipt = async () => {
    if (++writes !== 1) return;
    f.advance(5_000);
    const { attemptId, leaseId, epoch } = first.attempt;
    await f.a.rpc.workerHeartbeat({ attempts: [{ attemptId, leaseId, epoch }] });
  };
  await edit(first.cwd, "renewed");
  const m = (await worker.onTurnSettled(first.agentId))!;
  assert.equal(writes, 2);
  assert.equal((await survivor.deadline()).graceUntil, graceUntil + 5_000);
  const current = await survivor.latest();
  assert.equal(current?.headSha, m.headSha);
  assert.equal(current?.parent?.revision, parent);
});

test("Raft receiver keeps verified bytes and never retries a lost receipt reply", async t => {
  const { register, worker, first, survivor, remote } = await raftManaged(t);
  let writes = 0;
  register.onReceipt = async () => { writes++; register.loseReply = true; };
  await edit(first.cwd, "lost");
  await assert.rejects(worker.onTurnSettled(first.agentId), { code: "UNREADY" });
  assert.equal(writes, 1);
  const receipt = (await survivor.latest())!;
  assert.equal(receipt.seq, 2);
  assert.ok((await stat(join(remote.dataDir, receipt.revision, "portable.json"))).size > 0);
});

test("Raft receiver refuses a newer revision without a lease extension", async t => {
  const { f, register, worker, first, survivor } = await raftManaged(t);
  let writes = 0;
  register.onReceipt = async () => {
    if (++writes === 1) await f.a.rpc.workerHeartbeat({ attempts: [] });
  };
  await edit(first.cwd, "unrelated");
  await assert.rejects(worker.onTurnSettled(first.agentId), { code: "EPOCH_FENCED" });
  assert.equal(writes, 1);
  assert.equal(await survivor.latest(), null);
});


test("Raft receipt winning the heartbeat reservation leaves the worker live for the next renewal", async t => {
  const { f, register, worker, first, survivor, graceUntil } = await raftManaged(t);
  let notify!: () => void;
  let resume!: () => void;
  const reserving = new Promise<void>(resolve => { notify = resolve; });
  const committed = new Promise<void>(resolve => { resume = resolve; });
  let heartbeat!: Promise<void>;
  register.onReceipt = async () => {
    register.onReceipt = undefined;
    register.onPending = async () => { notify(); await committed; };
    f.advance(5_000);
    heartbeat = worker.tickHeartbeat();
    await reserving;
  };
  await edit(first.cwd, "receipt-first");
  const m = (await worker.onTurnSettled(first.agentId).finally(resume))!;
  await assert.rejects(heartbeat, { code: "UNREADY", status: 503 });
  assert.equal(worker.activeAttempts().length, 1);
  assert.equal((await survivor.deadline()).graceUntil, graceUntil);
  await worker.tickHeartbeat();
  assert.equal((await survivor.deadline()).graceUntil, graceUntil + 5_000);
  assert.equal((await survivor.latest())?.headSha, m.headSha);
  await f.op.rpc.cancelGoal({ goalId: first.task.goalId });
  await worker.tickHeartbeat();
  assert.equal(worker.activeAttempts().length, 0);
});

test("Raft binding validates operator and task before creating a register entry", async t => {
  const { f, config, register } = await raftSetup(t);
  await assert.rejects(ClassAHandoff.bindRaft({ ...config, receiver: { ...config.receiver, peerId: "other" } },
    register, f.anchor), { code: "FORBIDDEN" });
  await assert.rejects(ClassAHandoff.bindRaft({ ...config, baseCommit: "a".repeat(40) },
    register, f.anchor), { code: "FORBIDDEN" });
  assert.equal(register.guards.length, 0);
  const handoff = await ClassAHandoff.bindRaft(config, register, f.anchor);
  assert.equal(await handoff.latest(), null);
  await assert.rejects(ClassAHandoff.bindRaft(config, register, f.anchor), { code: "CONFLICT" });
  assert.equal(register.guards.length, 2);
});

test("Raft binding can resume a matching empty provision after a lost reply", async t => {
  const { f, config, register } = await raftSetup(t);
  register.loseReply = true;
  await assert.rejects(ClassAHandoff.bindRaft(config, register, f.anchor), { code: "UNREADY" });
  register.loseReply = false;
  const handoff = await ClassAHandoff.bindRaft(config, register, f.anchor);
  const grant = await f.a.rpc.claimWork();
  assert.ok(grant.task);
  assert.equal((await handoff.deadline()).leaseExpiresAt, grant.attempt.leaseExpiresAt);
});
