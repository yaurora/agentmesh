import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  AnchorGitMirror, DeliveryAnchor, FileAnchorStorage, InstallationIdentity, MAX_ANCHOR_CHUNK_BYTES,
  MAX_ANCHOR_ENVELOPE_BYTES, signAnchorEnvelope, startAnchorServer, verifyAnchorReply, type AnchorEnvelope,
  type AttemptRecord, type GoalRecord, type LeaseToken, type TaskRecord, type EscalationRecord, type LedgerState,
} from "../src/index.js";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git",
  ["-c", "user.name=Seam", "-c", "user.email=seam@example.invalid", "-c", "commit.gpgSign=false", ...args],
  { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })).stdout.trim();
const base = "a".repeat(40);
const repoId = "example.org/org/repo";
const lease = (a: AttemptRecord) => ({ attemptId: a.attemptId, epoch: a.epoch, leaseId: a.leaseId });
const plan = (effectClass: "A" | "B", dependsOn: string[] = [], scope = "src") => ({
  taskId: randomUUID(), effectClass, dependsOn, writeScope: [scope], requirements: {},
});
type Assignment = { attempt: AttemptRecord; task: TaskRecord; leaseToken: LeaseToken; latestMilestone: TaskRecord["latestMilestone"] };
type Snapshot = { goal: GoalRecord; tasks: TaskRecord[]; attempts: AttemptRecord[]; escalations: EscalationRecord[] };

async function directory(t: TestContext, close?: () => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "delivery-"));
  t.after(async () => {
    try { await close?.(); } finally { await rm(dir, { force: true, recursive: true }); }
  });
  return dir;
}

async function fixture(t: TestContext) {
  let anchor: DeliveryAnchor;
  const dir = await directory(t, async () => anchor?.stop());
  const identities = {
    op: await InstallationIdentity.open(join(dir, "op")),
    a: await InstallationIdentity.open(join(dir, "a")),
    b: await InstallationIdentity.open(join(dir, "b")),
  };
  type Peer = keyof typeof identities;
  const config = { dataDir: join(dir, "anchor"), anchorPeerId: "anchor", operators: new Map([["op", identities.op.publicKey]]) };
  anchor = await DeliveryAnchor.open(config);
  let now = 1_000_000;
  const input = (peer: Peer, operation: string, payload: unknown) => ({
    senderPeerId: peer, targetPeerId: "anchor", operation: "anchor_" + operation, payload, now,
  });
  const envelope = (peer: Peer, operation: string, payload: unknown) => signAnchorEnvelope(identities[peer], input(peer, operation, payload));
  async function send<T>(request: AnchorEnvelope): Promise<T> {
    const raw = await anchor.handleRequest(request.senderPeerId, request, request.operation, now);
    const reply = verifyAnchorReply(raw, { expectedSenderPeerId: "anchor", expectedSenderPublicKey: anchor.publicKey,
      expectedTargetPeerId: request.senderPeerId, expectedRequestId: request.requestId, now });
    if (!reply.ok) throw Object.assign(new Error("signed rejection"), reply.payload);
    return reply.payload as T;
  }
  const call = <T = unknown>(peer: Peer, operation: string, payload: unknown) => send<T>(envelope(peer, operation, payload));
  const registration = (peerId: "a" | "b") => ({
    peerId, publicKey: identities[peerId].publicKey,
    manifest: { peerId, os: "linux", arch: "arm64", tools: ["git"], labels: ["gpu"], providers: [],
      load: { active: 0, max: 4 }, updatedAt: now },
  });
  for (const peerId of ["a", "b"] as const) await call("op", "register_worker", registration(peerId));
  const submit = (baseCommit = base, maxAttempts = 3) => call<GoalRecord>("op", "submit_goal", {
    repoId, baseCommit, objective: "private prompt CANARY " + dir, acceptanceCriteria: ["green"],
    guardrails: { allowedEffectClasses: ["A", "B"], maxAttempts },
  });
  const setup = async (tasks: ReturnType<typeof plan>[], baseCommit = base, maxAttempts = 3) => {
    const { goalId } = await submit(baseCommit, maxAttempts);
    await call("op", "plan_tasks", { goalId, tasks });
    return goalId;
  };
  return { config, dir, send, call, input, envelope, submit, setup, registration, get anchor() { return anchor; },
    advance(ms: number) { now += ms; }, tick: () => anchor.tickWatchdog(now),
    restart: async (seed?: (state: LedgerState) => void) => {
      await anchor.stop();
      if (seed) {
        const storage = await FileAnchorStorage.open(config.dataDir);
        try { await storage.mutate(seed); } finally { await storage.stop(); }
      }
      anchor = await DeliveryAnchor.open(config);
    },
    claim: (peer: Peer) => call<Assignment>(peer, "claim_work", {}),
    state: (goalId: string) => call<Snapshot>("op", "get_goal_state", { goalId }),
  };
}

function chunks(goalId: string, taskId: string, bytes: Buffer) {
  const size = 32_768;
  const totalChunks = Math.ceil(bytes.length / size);
  return Array.from({ length: totalChunks }, (_, index) => ({
    goalId, taskId, digest: hash(bytes), totalBytes: bytes.length, totalChunks, index,
    dataBase64: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
  }));
}

test("non-stop failover restores Git after SIGKILL, fences zombie writes, promotes epoch 2 and unlocks B", async t => {
  const f = await fixture(t);
  const source = join(f.dir, "source");
  await mkdir(source);
  await git(source, "init", "-b", "main");
  await git(source, "commit", "--allow-empty", "-m", "base");
  const baseCommit = await git(source, "rev-parse", "HEAD");
  const first = plan("A");
  const second = plan("B", [first.taskId]);
  const goalId = await f.setup([first, second], baseCommit);

  // Worker A signs live requests in a separate process. Only its durable identity survives SIGKILL.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    import { InstallationIdentity, signAnchorEnvelope } from "${new URL("../src/index.js", import.meta.url).href}";
    const identity = await InstallationIdentity.open(process.argv[1]);
    for await (const line of createInterface({ input: process.stdin })) {
      console.log(JSON.stringify(signAnchorEnvelope(identity, JSON.parse(line))));
    }
  `, join(f.dir, "a")], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit"); }
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function workerA<T>(op: string, data: unknown) {
    child.stdin.write(JSON.stringify(f.input("a", op, data)) + "\n");
    return f.send<T>(JSON.parse((await lines.next()).value!));
  }
  const a = await workerA<Assignment>("claim_work", {});
  assert.equal(a.attempt.epoch, 1);
  assert.equal((await f.claim("b")).task, null);
  await writeFile(join(source, "first"), randomBytes(100_000));
  await git(source, "add", "first");
  await git(source, "commit", "-m", "one");
  const headSha = await git(source, "rev-parse", "HEAD");
  const file = join(f.dir, "one.bundle");
  await git(source, "bundle", "create", file, "main");
  const bytes = await readFile(file);
  const parts = chunks(goalId, first.taskId, bytes);
  assert.ok(parts.length > 1);
  for (const part of parts.reverse()) await workerA("put_artifact_chunk", part);
  const milestone = { ...lease(a.attempt), bundleDigest: hash(bytes), headSha, baseSha: baseCommit };
  await workerA("push_milestone", milestone);
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  assert.equal((await exit)[1], "SIGKILL");
  f.advance(134_999);
  assert.equal(await f.tick(), 0);
  f.advance(1);
  assert.equal(await f.tick(), 1);
  const state = await f.state(goalId);
  assert.equal(state.attempts[0]?.status, "lease_expired");
  assert.equal(state.tasks[0]?.state, "pending");
  assert.equal(state.escalations.length, 0);
  const claim = f.envelope("b", "claim_work", {});
  const b = await f.send<Assignment>(claim);
  assert.equal(b.attempt.epoch, 2);
  assert.equal(b.latestMilestone?.headSha, headSha);
  await f.restart();
  assert.deepEqual(await f.send(claim), b);
  assert.equal((await f.state(goalId)).attempts.length, 2);
  const pieces: Buffer[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = await f.call<{ dataBase64: string }>("b", "get_artifact_chunk",
      { digest: hash(bytes), index, chunkBytes: 32_768 });
    pieces.push(Buffer.from(part.dataBase64, "base64"));
  }
  const restored = join(f.dir, "restored.bundle");
  await writeFile(restored, Buffer.concat(pieces));
  const work = join(f.dir, "work");
  await git(f.dir, "clone", "-b", "main", restored, work);
  assert.equal(await git(work, "rev-parse", "HEAD"), headSha);
  await writeFile(join(work, "second"), "second");
  await git(work, "add", "second");
  await git(work, "commit", "-m", "two");
  const head2 = await git(work, "rev-parse", "HEAD");
  const file2 = join(f.dir, "two.bundle");
  await git(work, "bundle", "create", file2, headSha + "..main");
  const bytes2 = await readFile(file2);
  for (const part of chunks(goalId, first.taskId, bytes2)) await f.call("b", "put_artifact_chunk", part);
  await f.call("b", "push_milestone", { ...lease(b.attempt), headSha: head2, baseSha: headSha, bundleDigest: hash(bytes2) });
  const stale = { status: 409, code: "EPOCH_FENCED" };
  await assert.rejects(f.call("a", "worker_heartbeat", { attempts: [lease(a.attempt)] }), stale);
  await assert.rejects(f.call("a", "push_milestone", milestone), stale);
  await assert.rejects(f.call("a", "complete_attempt", { ...lease(a.attempt), outcome: "completed", verified: true }), stale);
  await f.call("b", "complete_attempt", { ...lease(b.attempt), outcome: "completed", checksPassed: true });
  const accepted = (await f.state(goalId)).tasks[0]!;
  assert.equal(accepted.acceptedRef, "refs/agentmesh/accepted/" + goalId + "/" + first.taskId);
  const bare = join(f.config.dataDir, "git", hash(Buffer.from(repoId)) + ".git");
  assert.equal(await git(bare, "rev-parse", accepted.acceptedRef!), head2);
  assert.equal(await git(bare, "for-each-ref", "refs/heads"), "");
  const next = await f.claim("b");
  assert.equal(next.task.taskId, second.taskId);
  assert.equal(next.task.acceptedHeadSha, head2);
});

test("Class B expiry escalates and never requeues", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("B")]);
  await f.claim("a");
  f.advance(135_001);
  await f.tick();
  const state = await f.state(goalId);
  assert.equal(state.tasks[0]?.state, "escalated");
  assert.ok(state.escalations.some(e => e.kind === "policy_conflict"));
  assert.equal((await f.claim("b")).task, null);
});

test("epoch verification binds approval, head, action, caller, time and lease", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("B")]);
  const a = await f.claim("a");
  const approval = { approvedHeadSha: base, actionDigest: "e".repeat(64) };
  const verify = { leaseToken: a.leaseToken, ...approval };
  const complete = { ...lease(a.attempt), outcome: "completed", ...approval };
  await assert.rejects(f.call("a", "verify_epoch", verify), { status: 403 });
  await assert.rejects(f.call("a", "complete_attempt", complete), { status: 403 });
  const escalationId = (await f.state(goalId)).escalations[0]!.escalationId;
  await f.call("op", "resolve_escalation", { escalationId, resolution: { decision: "approve", ...approval } });
  await assert.rejects(f.call("b", "verify_epoch", verify), { status: 403 });
  await assert.rejects(f.call("a", "verify_epoch", { ...verify, approvedHeadSha: "b".repeat(40) }), { status: 403 });
  await assert.rejects(f.call("a", "verify_epoch", { ...verify, actionDigest: "f".repeat(64) }), { status: 403 });
  assert.deepEqual(await f.call("a", "verify_epoch", verify), { valid: true, epoch: 1 });
  f.advance(60_000);
  const renewal = await f.call<{ leaseTokens: LeaseToken[] }>("a", "worker_heartbeat", { attempts: [lease(a.attempt)] });
  f.advance(60_000);
  await assert.rejects(f.call("a", "verify_epoch", verify), { status: 401 });
  const renewed = { ...verify, leaseToken: renewal.leaseTokens[0] };
  await f.call("a", "verify_epoch", renewed);
  await f.call("a", "complete_attempt", complete);
  await assert.rejects(f.call("a", "verify_epoch", renewed), { code: "EPOCH_FENCED" });
  assert.equal((await f.state(goalId)).goal.status, "completed");
});

test("restart retains exclusive ownership, partial chunks, worker pins, ledger and deduplication", async t => {
  const f = await fixture(t);
  await assert.rejects(DeliveryAnchor.open(f.config), { code: "CONFLICT" });
  const task = plan("A");
  const goalId = await f.setup([task]);
  const request = f.envelope("a", "claim_work", {});
  const assignment = await f.send(request);
  const parts = chunks(goalId, task.taskId, randomBytes(40_000));
  await f.call("a", "put_artifact_chunk", parts[0]);
  await f.anchor.stop();
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DeliveryAnchor } from "${new URL("../src/index.js", import.meta.url).href}";
    const anchor = await DeliveryAnchor.open({ dataDir: process.argv[1], anchorPeerId: "anchor",
      operators: new Map([["op", process.argv[2]]]) });
    const state = await anchor.handleRequest("a", JSON.parse(process.argv[3]), "anchor_claim_work", 1000000);
    console.log(state.payload.attempt.attemptId);
    setInterval(() => {}, 1000);
  `, f.config.dataDir, f.config.operators.get("op")!, JSON.stringify(request)], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  try {
    const line = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
    assert.equal(line.value, (assignment as Assignment).attempt.attemptId);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  await assert.rejects(DeliveryAnchor.open(f.config), { code: "CONFLICT" });
  // Explicit operator recovery after proving the previous writer is dead. Production never breaks locks.
  await rmdir(join(f.config.dataDir, "anchor.lock"));
  await f.restart();
  assert.deepEqual(await f.send(request), assignment);
  await f.call("a", "put_artifact_chunk", parts[1]);
  assert.equal((await f.state(goalId)).attempts.length, 1);
});

test("scope conflicts apply across goals, disjoint paths and manifest requirements allow parallel work", async t => {
  const f = await fixture(t);
  await f.setup([plan("A")]);
  await f.claim("a");
  const docs = { ...plan("A", [], "docs"), requirements: { pinnedPeerId: "b", os: "linux", arch: "arm64",
    providers: [], labels: ["gpu"], tools: ["git"] } };
  await f.setup([plan("A", [], "src/nested"), docs]);
  assert.equal((await f.claim("a")).task, null);
  assert.equal((await f.claim("b")).task.taskId, docs.taskId);
  assert.equal((await f.claim("b")).task, null);
});

test("operator and worker roles are distinct and artifacts are isolated by goal", async t => {
  const f = await fixture(t);
  const task = plan("A");
  const goalId = await f.setup([task]);
  await f.claim("a");
  const part = chunks(goalId, task.taskId, Buffer.from("private"))[0]!;
  await f.call("a", "put_artifact_chunk", part);
  for (const op of ["register_worker", "remove_worker", "submit_goal", "plan_tasks", "resolve_escalation", "cancel_goal"]) {
    await assert.rejects(f.call("a", op, {}), { status: 403 });
  }
  await assert.rejects(f.claim("op"), { status: 403 });
  await assert.rejects(f.call("b", "get_goal_state", { goalId }), { status: 403 });
  await assert.rejects(f.call("b", "get_artifact_chunk", { digest: part.digest, index: 0 }), { status: 403 });
  await assert.rejects(f.call("b", "put_artifact_chunk", part), { status: 403 });
  for (const peerId of ["op", "anchor"]) {
    await assert.rejects(f.call("op", "remove_worker", { peerId }), { status: 403 });
  }
});

test("worker removal dominates registration, fences immediately and cancellation invalidates active epochs", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("A")]);
  const a = await f.claim("a");
  await f.call("op", "remove_worker", { peerId: "a" });
  await assert.rejects(f.claim("a"), { status: 403 });
  await assert.rejects(f.call("op", "register_worker", f.registration("a")), { status: 403 });
  assert.equal((await f.state(goalId)).attempts[0]?.status, "fenced");
  const b = await f.claim("b");
  assert.equal(b.attempt.epoch, 2);
  await f.call("op", "cancel_goal", { goalId });
  await assert.rejects(f.call("b", "verify_epoch", { leaseToken: b.leaseToken }), { code: "EPOCH_FENCED" });
  assert.equal((await f.state(goalId)).tasks[0]?.currentEpoch, 3);
});

test("only an operator can readmit a removed worker after removal, without reviving its fenced lease", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("A")]);
  const { attempt } = await f.claim("a");
  assert.equal(attempt.epoch, 1);
  const input = f.registration("a");
  const forbidden = { code: "FORBIDDEN", status: 403 };
  for (const peerId of ["a", "op", "anchor"]) {
    await assert.rejects(f.call("op", "readmit_worker", {
      ...input, peerId, manifest: { ...input.manifest, peerId },
    }), forbidden);
  }
  const { removedAt } = await f.call<{ removedAt: number }>("op", "remove_worker", { peerId: "a" });
  const removed = await f.state(goalId);
  assert.equal(removed.tasks[0]?.currentEpoch, 2);
  assert.equal(removed.attempts[0]?.status, "fenced");
  await assert.rejects(f.call("op", "readmit_worker", input), forbidden);
  f.advance(-1);
  await assert.rejects(f.call("op", "readmit_worker", input), forbidden);
  f.advance(2);
  await assert.rejects(f.call("b", "readmit_worker", input), forbidden);
  await assert.rejects(f.call("op", "register_worker", input), forbidden);
  assert.deepEqual(await f.call("op", "readmit_worker", input), { peerId: "a", readmittedAt: removedAt + 1 });
  await assert.rejects(f.call("a", "worker_heartbeat", { attempts: [lease(attempt)] }),
    { message: "signed rejection", code: "EPOCH_FENCED", status: 409 });
  const restored = await f.state(goalId);
  assert.equal(restored.attempts[0]?.status, "fenced");
  assert.equal(restored.tasks[0]?.currentEpoch, 2);
});

test("exhausted Class A budget requires an explicit increase", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("A")], base, 1);
  await f.claim("a");
  f.advance(135_000);
  await f.tick();
  const record = (await f.state(goalId)).escalations[0]!;
  assert.equal(record.kind, "budget_exhausted");
  assert.equal((await f.claim("b")).task, null);
  await f.call("op", "resolve_escalation", { escalationId: record.escalationId, maxAttempts: 2, resolution: { decision: "retry" } });
  assert.equal((await f.claim("b")).attempt.epoch, 2);
});

test("plan validation rejects cycles, unknown dependencies, duplicate IDs and empty Class A scope atomically", async t => {
  const f = await fixture(t);
  const { goalId } = await f.submit();
  const a = plan("A");
  const b = plan("B", [a.taskId]);
  for (const tasks of [[{ ...a, dependsOn: [b.taskId] }, b], [b], [a, a], [{ ...a, writeScope: [] }]]) {
    await assert.rejects(f.call("op", "plan_tasks", { goalId, tasks }), { status: 409 });
  }
  assert.deepEqual((await f.state(goalId)).tasks, []);
});

test("artifact checks reject excessive size, digest corruption, malformed base64 and ref traversal", async t => {
  const mirror = await AnchorGitMirror.open(await directory(t));
  const part = chunks(randomUUID(), randomUUID(), Buffer.from("abc"))[0]!;
  const big = Buffer.alloc(MAX_ANCHOR_CHUNK_BYTES + 1);
  for (const change of [{ dataBase64: big.toString("base64"), totalBytes: big.length }, { digest: "0".repeat(64) },
    { dataBase64: "bad=" }, { totalBytes: 9 * 1024 * 1024 }, { index: 1 }]) {
    await assert.rejects(mirror.putChunk({ ...part, ...change }));
  }
  await mirror.putChunk(part);
  await assert.rejects(mirror.getChunk({ digest: part.digest, index: 0, chunkBytes: MAX_ANCHOR_CHUNK_BYTES + 1 }));
  const input = { repoId, goalId: part.goalId, taskId: part.taskId, attemptId: randomUUID(), expectedHeadSha: base };
  await assert.rejects(mirror.promoteAcceptedRef({ ...input, attemptId: "../../heads/main" }));
  await assert.rejects(mirror.ingestMilestoneBundle({ ...input, bundleDigest: part.digest, baseCommit: base, namespace: "attempts" }));
});

test("loopback MCP authenticates bearer, caller and signed tool binding before dispatch", async t => {
  let server: Awaited<ReturnType<typeof startAnchorServer>>;
  const dir = await directory(t, async () => server?.close());
  const op = await InstallationIdentity.open(join(dir, "op"));
  server = await startAnchorServer({ dataDir: dir, port: 0, anchorPeerId: "anchor", operators: new Map([["op", op.publicKey]]) });
  const token = await readFile(join(dir, "bridge.token"), "utf8");
  const envelope = signAnchorEnvelope(op, { senderPeerId: "op", targetPeerId: "anchor", operation: "anchor_submit_goal",
    payload: { repoId, baseCommit: base, objective: "test", acceptanceCriteria: [], guardrails: { allowedEffectClasses: ["A"] } } });
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: envelope.operation, arguments: envelope } };
  const auth = { authorization: "Bearer " + token };
  const valid = { ...auth, "x-peer-id": "op" };
  const post = (headers: Record<string, string>, data: unknown = rpc) => fetch("http://127.0.0.1:" + server.address.port + "/mcp",
    { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(data) });
  const duplicate = (header: string, value: string, data: unknown = rpc) => new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: server.address.port, path: "/mcp", method: "POST",
      headers: ["Host", "127.0.0.1", "Content-Type", "application/json", "Authorization", auth.authorization,
        "X-Peer-Id", "op", header, value],
    }, response => { response.resume(); resolve(response.statusCode); });
    req.on("error", reject).end(JSON.stringify(data));
  });
  await t.test("stock v0.4.0 bearer-only probes are limited to authenticated MCP readiness", async () => {
    for (const method of ["initialize", "notifications/initialized", "ping", "tools/list"]) {
      const notification = method === "notifications/initialized";
      const probe = { jsonrpc: "2.0", method, ...(notification ? {} : { id: 1 }) };
      const response = await post(auth, probe);
      assert.equal(response.status, notification ? 202 : 200, method);
      if (!notification) {
        const body = await response.json() as { id: number; result: object };
        assert.equal(body.id, 1);
        assert.ok(body.result);
      }
      assert.equal((await post({}, probe)).status, 401, method);
      assert.equal((await post({ authorization: "Bearer wrong" }, probe)).status, 401, method);
      assert.equal((await post({ ...auth, origin: "https://invalid.example" }, probe)).status, 403, method);
      assert.equal((await post({ ...auth, "x-peer-id": "op/evil" }, probe)).status, 403, method);
      assert.equal(await duplicate("X-Peer-Id", "op", probe), 403, method);
      assert.equal(await duplicate("Authorization", auth.authorization, probe), 401, method);
    }
    assert.equal((await post(auth, { ...rpc, method: "unknown" })).status, 403);
    assert.equal((await post(auth, { ...rpc, method: "notifications/initialized" })).status, 403);
    const missingId = { jsonrpc: "2.0", method: "ping" };
    assert.equal((await post(auth, missingId)).status, 403);
    assert.equal((await post(valid, missingId)).status, 400);
  });
  assert.equal(await duplicate("Authorization", auth.authorization), 401);
  assert.equal(await duplicate("X-Peer-Id", "op"), 403);
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ ...valid, authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post({ ...valid, origin: "https://invalid.example" })).status, 403);
  assert.equal((await post(auth)).status, 403);
  for (const peer of ["unknown", "op,op", "op/evil"]) assert.equal((await post({ ...auth, "x-peer-id": peer })).status, 403);
  assert.equal((await post(valid, { ...rpc, params: { ...rpc.params, name: "anchor_cancel_goal" } })).status, 403);
  const forged = signAnchorEnvelope(op, { senderPeerId: "other", targetPeerId: "anchor", operation: envelope.operation, payload: {} });
  assert.equal((await post(valid, { ...rpc, params: { ...rpc.params, arguments: forged } })).status, 403);
  assert.equal((await post(valid, "a".repeat(MAX_ANCHOR_ENVELOPE_BYTES + 8192))).status, 413);
  const res = await post(valid);
  assert.equal(res.status, 200);
  const body = await res.json() as { result: { structuredContent: unknown } };
  assert.equal(verifyAnchorReply(body.result.structuredContent, { expectedSenderPeerId: "anchor", expectedTargetPeerId: "op",
    expectedRequestId: envelope.requestId, expectedSenderPublicKey: server.publicKey }).ok, true);
});

test("owner-only JSONL audit drops prompts, bearer credentials, private keys and local paths", async t => {
  let storage: FileAnchorStorage;
  const dir = await directory(t, async () => storage?.stop());
  storage = await FileAnchorStorage.open(dir);
  await storage.appendAudit({ event: "lease_expired", at: 42, prompt: "CANARY", privateKey: "-----BEGIN PRIVATE KEY-----",
    secret: "Bearer abc", biscuit: "biscuit", path: dir });
  const file = join(dir, "audit.jsonl");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  const text = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(text), { event: "lease_expired", at: 42 });
  assert.ok(!text.includes(dir));
  assert.doesNotMatch(text, /CANARY|PRIVATE KEY|Bearer|biscuit/);
});

test("workers lose participation on expiry, fencing or cancellation and may only upload to their own leased task", async t => {
  const f = await fixture(t);
  const first = plan("A");
  const second = plan("A", [], "docs");
  const goalId = await f.setup([first, second]);
  await f.claim("a");
  await f.claim("b");
  const part = chunks(goalId, first.taskId, Buffer.from("restricted"))[0]!;
  const { taskId, ...unscoped } = part;
  await assert.rejects(f.call("a", "put_artifact_chunk", unscoped), { status: 403 });
  await assert.rejects(f.call("a", "put_artifact_chunk", { ...part, taskId: second.taskId }), { status: 403 });
  await f.call("a", "put_artifact_chunk", part);
  const denied = async (peer: "a" | "b", upload: typeof part) => {
    await assert.rejects(f.call(peer, "get_goal_state", { goalId }), { status: 403 });
    await assert.rejects(f.call(peer, "get_artifact_chunk", { digest: part.digest, index: 0 }), { status: 403 });
    await assert.rejects(f.call(peer, "put_artifact_chunk", upload), { status: 403 });
  };
  f.advance(120_000);
  await denied("a", part);
  f.advance(15_000);
  await f.tick();
  await f.claim("b");
  await denied("a", part);
  const replay = f.envelope("b", "put_artifact_chunk", part);
  await f.send(replay);
  await f.call("op", "cancel_goal", { goalId });
  await denied("b", part);
  await assert.rejects(f.send(replay), { status: 403 });
});

test("identical digests require independent verified uploads per goal, even across restarts", async t => {
  const f = await fixture(t);
  const a = plan("A");
  const b = plan("A", [], "docs");
  const one = await f.setup([a]);
  const two = await f.setup([b]);
  await f.claim("a");
  await f.claim("b");
  const bytes = randomBytes(40_000);
  const partsA = chunks(one, a.taskId, bytes);
  const partsB = chunks(two, b.taskId, bytes);
  const digest = hash(bytes);
  const probe = { digest, index: 0 };
  const partial = { digest, complete: false };
  assert.deepEqual(await f.call("b", "put_artifact_chunk", partsB[0]), partial);
  for (const part of partsA) await f.call("a", "put_artifact_chunk", part);
  await f.restart();
  assert.deepEqual(await f.call("b", "put_artifact_chunk", partsB[0]), partial);
  await assert.rejects(f.call("b", "get_artifact_chunk", probe), { status: 403 });
  await assert.rejects(f.call("b", "get_artifact_chunk", { ...probe, goalId: one }), { status: 403 });
  await assert.rejects(f.call("b", "get_artifact_chunk", { ...probe, goalId: two }), { status: 403 });
  await f.call("a", "get_artifact_chunk", probe);
  assert.deepEqual(await f.call("b", "put_artifact_chunk", partsB[1]), { digest, complete: true });
  await f.restart();
  await f.call("b", "get_artifact_chunk", { ...probe, goalId: two });
  await f.call("a", "get_artifact_chunk", { ...probe, goalId: one });
  await assert.rejects(f.call("b", "get_artifact_chunk", { ...probe, goalId: one }), { status: 403 });
});

test("staging reserves bounded bytes and transfer slots across restart and releases expired reservations", async t => {
  const dir = await directory(t);
  let mirror = await AnchorGitMirror.open(dir);
  const goals = Array.from({ length: 5 }, () => randomUUID());
  const piece = (n: number, goal: number) => ({ goalId: goals[goal]!, digest: hash(Buffer.from(String(n))),
    index: 0, totalChunks: 2, totalBytes: 2, dataBase64: "YQ==" });
  const full = { code: "UNREADY", status: 503 };
  for (let i = 0; i < 16; i++) await mirror.putChunk(piece(i, 0), 1);
  mirror = await AnchorGitMirror.open(dir);
  await assert.rejects(mirror.putChunk(piece(16, 0), 2), full);
  for (let i = 16; i < 64; i++) await mirror.putChunk(piece(i, Math.floor(i / 16)), 2);
  await assert.rejects(mirror.putChunk(piece(64, 4), 3), full);
  assert.equal((await readdir(join(dir, "artifacts", "staging"))).length, 128);
  const later = 15 * 60_000 + 3;
  for (let i = 0; i < 8; i++) {
    await mirror.putChunk({ ...piece(i, 0), totalChunks: 18, totalBytes: 8 * 1024 * 1024 }, later);
  }
  await assert.rejects(mirror.putChunk(piece(9, 1), later), full);
  assert.equal((await readdir(join(dir, "artifacts", "staging"))).length, 16);
  await mirror.expireStaging(later + 15 * 60_000);
  assert.deepEqual(await readdir(join(dir, "artifacts", "staging")), []);
});

test("length and digest mismatches purge every staged file before a clean retry", async t => {
  const dir = await directory(t);
  const mirror = await AnchorGitMirror.open(dir);
  const parts = chunks(randomUUID(), randomUUID(), Buffer.alloc(40_000));
  for (const length of [1, 40_000 - 32_768]) {
    await mirror.putChunk(parts[0]!);
    await assert.rejects(mirror.putChunk({ ...parts[1]!, dataBase64: Buffer.alloc(length, 1).toString("base64") }));
    assert.deepEqual(await readdir(join(dir, "artifacts", "staging")), []);
    assert.equal(mirror.getScope(parts[0]!.digest), undefined);
  }
  await mirror.putChunk(parts[0]!);
  assert.equal((await mirror.putChunk(parts[1]!)).complete, true);
});

test("foreign scopes and unadvertised heads fail before importing any Git objects", async t => {
  const dir = await directory(t);
  const mirror = await AnchorGitMirror.open(dir);
  const source = join(dir, "source");
  await mkdir(source);
  await git(source, "init", "-b", "main");
  await git(source, "commit", "--allow-empty", "-m", "base");
  const baseCommit = await git(source, "rev-parse", "HEAD");
  await git(source, "commit", "--allow-empty", "-m", "tip");
  const tip = await git(source, "rev-parse", "HEAD");
  const bundle = join(dir, "repo.bundle");
  await git(source, "bundle", "create", bundle, "main");
  const bytes = await readFile(bundle);
  const goalId = randomUUID();
  const taskId = randomUUID();
  for (const chunk of chunks(goalId, taskId, bytes)) await mirror.putChunk(chunk);
  const input = { repoId, goalId, taskId, attemptId: randomUUID(), baseCommit, expectedHeadSha: tip,
    bundleDigest: hash(bytes), namespace: "attempts" as const };
  await assert.rejects(mirror.ingestMilestoneBundle({ ...input, goalId: randomUUID() }));
  await assert.rejects(mirror.ingestMilestoneBundle({ ...input, expectedHeadSha: baseCommit }));
  const bare = join(dir, "git", hash(Buffer.from(repoId)) + ".git");
  assert.equal(await git(bare, "rev-parse", "--is-bare-repository"), "true");
  await assert.rejects(git(bare, "cat-file", "-e", tip));
});

test("Class B cannot bind ambiguous dependency heads or approve an expired lease", async t => {
  const f = await fixture(t);
  const parents = [plan("A"), plan("A")];
  const goalId = await f.setup([...parents, plan("B", parents.map(p => p.taskId))]);
  await f.restart(state => {
    for (const [i, task] of state.tasks.slice(0, 2).entries()) {
      task.state = "completed";
      task.acceptedHeadSha = (i ? "a" : "b").repeat(40);
    }
  });
  assert.equal((await f.claim("a")).task, null);
  const snapshot = await f.state(goalId);
  assert.equal(snapshot.tasks[2]?.state, "escalated");
  assert.equal(snapshot.escalations[0]?.kind, "business_ambiguity");
  const other = await f.setup([plan("B")]);
  await f.claim("a");
  const escalationId = (await f.state(other)).escalations[0]!.escalationId;
  f.advance(120_000);
  await assert.rejects(f.call("op", "resolve_escalation", { escalationId,
    resolution: { decision: "approve", approvedHeadSha: base, actionDigest: "b".repeat(64) } }), { code: "EPOCH_FENCED" });
  assert.equal((await f.state(other)).escalations[0]?.status, "open");
});

test("Class B verification and completion reject a persisted approval for an earlier epoch", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("B")]);
  await f.restart(state => { state.tasks[0]!.currentEpoch = 2; });
  const assignment = await f.claim("a");
  const escalationId = (await f.state(goalId)).escalations[0]!.escalationId;
  const approval = { approvedHeadSha: base, actionDigest: "b".repeat(64) };
  const resolution = { decision: "approve", ...approval };
  await assert.rejects(f.call("op", "resolve_escalation", { escalationId, resolution: { ...resolution, epoch: 1 } }));
  await f.call("op", "resolve_escalation", { escalationId, resolution });
  assert.equal((await f.state(goalId)).escalations[0]?.resolution?.epoch, 2);
  await f.restart(state => { state.escalations[0]!.resolution!.epoch = 1; });
  await assert.rejects(f.call("a", "verify_epoch", { ...approval, leaseToken: assignment.leaseToken }), { status: 403 });
  await assert.rejects(f.call("a", "complete_attempt", { ...approval, ...lease(assignment.attempt), outcome: "completed" }), { status: 403 });
});

test("unsafe audit permissions and symlinks block mutations including watchdog transitions",
  { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    const goalId = await f.setup([plan("A")]);
    await f.claim("a");
    const path = join(f.config.dataDir, "audit.jsonl");
    await chmod(path, 0o644);
    const denied = { code: "PERMISSIONS", status: 403 };
    await assert.rejects(f.call("op", "cancel_goal", { goalId }), denied);
    assert.equal((await f.state(goalId)).goal.status, "active");
    await chmod(path, 0o600);
    await rename(path, path + ".original");
    await symlink(path + ".original", path);
    await assert.rejects(f.call("op", "cancel_goal", { goalId }), denied);
    f.advance(135_000);
    await assert.rejects(f.tick(), denied);
    assert.equal((await f.state(goalId)).attempts[0]?.status, "running");
  });

test("version 1 ledgers without verification fields retain execution leases and load bounded defaults", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("A")]);
  const { attempt } = await f.claim("a");
  await f.anchor.stop();
  const file = join(f.config.dataDir, "ledger.json");
  const old = JSON.parse(await readFile(file, "utf8"));
  delete old.verdicts;
  delete old.goals[0].guardrails.maxRepairRounds;
  delete old.tasks[0].roundAttemptCount;
  delete old.attempts[0].role;
  await writeFile(file, JSON.stringify(old));
  await f.restart();
  const state = await f.call<Snapshot & { verdicts: unknown[] }>("op", "get_goal_state", { goalId });
  assert.deepEqual(state.verdicts, []);
  assert.equal(state.goal.guardrails.maxRepairRounds, 2);
  const { leaseTokens } = await f.call<{ leaseTokens: LeaseToken[] }>("a", "worker_heartbeat", { attempts: [lease(attempt)] });
  assert.equal(leaseTokens[0]?.role, "execution");
});

test("only operators can list admitted worker freshness and removal tombstones", async t => {
  const f = await fixture(t);
  type List = { workers: { peerId: string; fresh: boolean }[]; removals: { peerId: string }[] };
  await assert.rejects(f.call("a", "list_workers", {}), { status: 403 });
  const list = () => f.call<List>("op", "list_workers", {});
  assert.ok((await list()).workers.every(w => w.fresh));
  f.advance(120_001);
  await f.call("a", "worker_heartbeat", {});
  assert.deepEqual((await list()).workers.map(w => w.fresh), [true, false]);
  await f.call("op", "remove_worker", { peerId: "b" });
  const result = await list();
  assert.deepEqual(result.workers.map(w => w.peerId), ["a"]);
  assert.equal(result.removals[0]?.peerId, "b");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE KEY|privateKey|Bearer/);
});

test("Class B rejection cancels its running attempt and forbids retry overrides", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("B")]);
  const { attempt } = await f.claim("a");
  const escalationId = (await f.state(goalId)).escalations[0]!.escalationId;
  const resolve = (decision: string) => f.call("op", "resolve_escalation", { escalationId, resolution: { decision } });
  await assert.rejects(resolve("override_retry"), { status: 403 });
  await resolve("reject");
  const state = await f.state(goalId);
  assert.equal(state.tasks[0]?.state, "canceled");
  assert.equal(state.tasks[0]?.currentEpoch, 2);
  assert.equal(state.tasks[0]?.activeAttemptId, undefined);
  assert.equal(state.attempts[0]?.status, "canceled");
  await assert.rejects(f.call("a", "worker_heartbeat", { attempts: [lease(attempt)] }), { code: "EPOCH_FENCED" });
});

test("legacy Class A completion without a current milestone cannot enter verification", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("A")]);
  const { attempt } = await f.claim("a");
  for (const flags of [{}, { verified: false }, { checksPassed: false }]) {
    await assert.rejects(f.call("a", "complete_attempt", { ...lease(attempt), outcome: "completed", ...flags }),
      { code: "CONFLICT", status: 409 });
  }
  const state = await f.state(goalId);
  assert.equal(state.tasks[0]?.state, "leased");
  assert.equal(state.tasks[0]?.currentEpoch, 1);
  assert.equal(state.attempts[0]?.status, "running");
});

test("clarification and Class A policy override require explicit guidance and reject unrelated decisions", async t => {
  const f = await fixture(t);
  const goalId = await f.setup([plan("A"), plan("A"), plan("A")]);
  const ids = Array.from({ length: 4 }, () => randomUUID());
  await f.restart(state => {
    state.tasks.forEach(task => {
      task.state = "escalated";
      task.roundAttemptCount = 2;
      task.candidateAttemptId = randomUUID();
      task.candidateHeadSha = task.acceptedHeadSha = base;
      task.candidateRef = "refs/agentmesh/attempts/" + goalId + "/" + task.taskId + "/" + task.candidateAttemptId;
      task.acceptedRef = "refs/agentmesh/accepted/" + goalId + "/" + task.taskId;
    });
    ids.forEach((escalationId, index) => {
      const task = state.tasks[index];
      state.escalations.push({ escalationId, goalId, ...(task ? { taskId: task.taskId } : {}),
        kind: index === 1 ? "policy_conflict" : "business_ambiguity", status: "open",
        createdAt: 1, summary: "input needed", evidenceRefs: [] });
    });
  });
  const resolve = (index: number, decision: string, note?: string) =>
    f.call("op", "resolve_escalation", { escalationId: ids[index], resolution: { decision, ...(note ? { note } : {}) } });
  await assert.rejects(resolve(0, "approve"));
  await assert.rejects(resolve(0, "clarify", "  "));
  await assert.rejects(resolve(1, "override_retry"));
  await resolve(0, "clarify", "Use the stable API");
  await resolve(1, "override_retry", "Retry with test credentials");
  await resolve(2, "cancel");
  await resolve(3, "clarify", "Target Linux");
  const state = await f.state(goalId);
  assert.equal(state.goal.operatorGuidance, "Target Linux");
  assert.equal(state.tasks[0]?.operatorGuidance, "Use the stable API");
  assert.equal(state.tasks[1]?.operatorGuidance, "Retry with test credentials");
  assert.equal(state.tasks[1]?.currentEpoch, 2);
  assert.deepEqual(state.tasks.map(t => t.state), ["pending", "pending", "canceled"]);
  assert.deepEqual(state.tasks.map(t => t.roundAttemptCount), [0, 0, 2]);
  for (const task of state.tasks.slice(0, 2)) {
    assert.equal(task.candidateAttemptId, undefined);
    assert.equal(task.candidateHeadSha, undefined);
    assert.equal(task.candidateRef, undefined);
    assert.equal(task.acceptedRef, undefined);
    assert.equal(task.acceptedHeadSha, undefined);
  }
});
