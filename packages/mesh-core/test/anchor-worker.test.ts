import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  AgentMeshClient, AnchorGitMirror, AnchorRpcClient, AnchorWorkerClient, assertClassAExecution,
  createPortableCheckpoint, restorePortableCheckpoint, verifyCheckpointReceipt,
  checkWriteScope, ClassBEffectGuard, computeClassBActionDigest, InstallationIdentity,
  MAX_ANCHOR_CHUNK_BYTES, MeshError, restoreMilestoneBundle, signAnchorEnvelope, startAnchorServer,
  type AnchorWorkerHost, type WorkerClientEvent,
} from "../src/index.js";

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
  "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args,
], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })).stdout.trim();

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
  async function plan(path = "src", effectClass: "A" | "B" = "A") {
    const goal = await op.rpc.submitGoal({ repoId, baseCommit, objective: "o".repeat(320) + "secret",
      acceptanceCriteria: ["green"], guardrails: { allowedEffectClasses: [effectClass] } });
    const taskId = randomUUID();
    await op.rpc.planTasks({ goalId: goal.goalId, tasks: [
      { taskId, effectClass, writeScope: [path], dependsOn: [], requirements: {} },
    ] });
    return { goalId: goal.goalId, taskId };
  }

  const pins = { expectedAnchorPeerId: "anchor", expectedAnchorPublicKey: anchor.publicKey };
  async function worker(node: typeof a, opts: { now?: () => number; maxTransferBytes?: number; maxConcurrentAttempts?: number } = {}) {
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
  return { root, dataDir, dispose, op, a, b, now, plan, worker, pins, baseCommit, repoId, advance(ms: number) { clock += ms; } };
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
