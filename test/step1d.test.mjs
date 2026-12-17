import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { AgentMeshClient, AnchorRpcClient, InstallationIdentity, startAnchorServer } from "../packages/mesh-core/dist/src/index.js";
import { startNode } from "../packages/mesh-core/dist/test/seam.js";
import {
  isStockV04, runIdentity, runPackageCheck, runPreflight, runS2ChunkProbe,
  runS3Cockpit, runS3Worker, runS5ClassB, runVerifyNode,
} from "../scripts/step1d-chaos.mjs";

const exec = promisify(execFile);
const cli = (...args) => exec(process.execPath, ["scripts/step1d-chaos.mjs", ...args]);
const repoId = "example.org/team/step1d";
const secret = /CANARY|BEGIN |privateKey|bridge\.token|api-token|join-token|admin-token|Bearer |objective|chaos verification|https?:\/\//i;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function temp(t, close) {
  const root = await mkdtemp(join(tmpdir(), "step1d-CANARY-"));
  t.after(async () => {
    try { await close?.(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return root;
}

test("preflight requires every binary and distinguishes stock versions from development builds", async t => {
  const binDir = await temp(t);
  const tools = ["agentmesh-node", "agentmesh-one", "cloudflared", "paseo", "node", "git"];
  const fake = (tool, version) => writeFile(join(binDir, tool),
    "#!/bin/sh\necho '" + version + " CANARY https://user:secret@host'\n", { mode: 0o700 });
  const env = { ...process.env, PATH: binDir };
  await assert.rejects(exec(process.execPath, ["scripts/step1d-chaos.mjs", "preflight", "--allow-dev"], { env }), error => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).checks.every(c => !c.found && !c.ok), true);
    return true;
  });
  for (const tool of tools) await fake(tool, "v0.4.0");
  const clean = await runPreflight({ binDir });
  assert.ok(clean.ok && clean.checks.slice(0, 2).every(c => c.stockV04));
  assert.doesNotMatch(JSON.stringify(clean), secret);
  for (const version of ["v0.4.0+dirty", "0.4.1 devel", "10.4.0", "v0.5.0"]) assert.equal(isStockV04(version), false);
  for (const version of ["v0.4.0-dirty", "v0.4.0-1-g2cd63a2", "v0.4.0-rc1", "v0.4.0+patched",
    "v0.0.0-20261214082148-2cd63a294023+dirty", "v0.4.0+dirty"]) {
    assert.equal(isStockV04(version), false);
    await fake(tools[0], version);
    const report = await runPreflight({ binDir });
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].stockV04, false);
    assert.equal(report.checks[0].version, version);
  }
  const dev = await cli("preflight", "--bin-dir", binDir, "--allow-dev");
  assert.doesNotMatch(dev.stdout + dev.stderr, secret);
  assert.equal(JSON.parse(dev.stdout).ok, true);
  assert.equal(JSON.parse(dev.stdout).checks[0].stockV04, false);
});

test("explicit binDir excludes core binaries on PATH but still finds system utilities", async t => {
  const binDir = await temp(t);
  const path = await temp(t);
  for (const tool of ["agentmesh-node", "agentmesh-one", "cloudflared", "paseo", "node", "git"]) {
    await writeFile(join(path, tool), "#!/bin/sh\necho v0.4.0\n", { mode: 0o700 });
  }
  const previous = process.env.PATH;
  try {
    process.env.PATH = path;
    assert.equal((await runPreflight()).ok, true);
    for (const allowDev of [false, true]) {
      const report = await runPreflight({ binDir, allowDev });
      assert.equal(report.ok, false);
      assert.ok(report.checks.slice(0, 2).every(row => !row.found && !row.ok));
      assert.ok(report.checks.slice(2).every(row => row.found && row.ok));
    }
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test("identity exposes only a stable public key and owner-only storage", async t => {
  const dir = join(await temp(t), "identity");
  const { stdout, stderr } = await cli("identity", "--data-dir", dir);
  assert.doesNotMatch(stdout + stderr, secret);
  const { publicKey } = JSON.parse(stdout);
  assert.match(publicKey, /^[\w-]{59}$/);
  assert.deepEqual(JSON.parse(stdout), { publicKey });
  assert.deepEqual(await runIdentity(dir), { publicKey });
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(dir, "installation-key.json"))).mode & 0o777, 0o600);
  await assert.rejects(runIdentity("relative"));
});

async function fixture(t) {
  let anchor;
  const root = await temp(t, () => anchor?.close());
  const identityDir = join(root, "op");
  const op = await InstallationIdentity.open(identityDir);
  const dataDir = join(root, "anchor");
  anchor = await startAnchorServer({ dataDir, port: 0, anchorPeerId: "anchor",
    operators: new Map([["op", op.publicKey]]), watchdogIntervalMs: 100 });
  const token = await readFile(join(dataDir, "bridge.token"), "utf8");
  async function nodeFor(peerId) {
    const node = await startNode(t, "unix", peerId);
    const identityDir = join(root, peerId);
    const { publicKey } = await runIdentity(identityDir);
    const route = "/mesh/anchor/mcp/anchor";
    node.catalog.mcp = [{ peer_id: "anchor", srv_name: "anchor" }];
    node.targets.set(route, { port: anchor.address.port, token });
    const headers = [];
    const [handle] = node.server.listeners("request");
    // Retain the Seam 1 proxy's authenticated X-Peer-Id rewrite and revoke handling.
    node.server.off("request", handle).on("request", async (req, res) => {
      if (req.url === route && req.headers["mcp-protocol-version"]) headers.push(req.headers["x-peer-id"]);
      if (req.url !== "/oauth/token") return handle(req, res);
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const tar = JSON.parse(form.get("options"));
      assert.equal(form.get("seal"), "true");
      assert.equal("target_peer_id" in tar, false);
      assert.deepEqual(tar.rules[0].allowed_services, ["mcp://anchor"]);
      const key = randomBytes(24).toString("base64");
      node.grants.set("Bearer " + key, { peer: "anchor", service: "mcp://anchor",
        tool: tar.rules[0].operation.allowed_tools[0] });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        access_token: key, expires_in: 300, token_type: "Bearer",
        issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit",
      }));
    });
    t.after(() => assert.equal(node.grants.size, 0));
    return { node, headers, pin: peerId + "=" + publicKey,
      options: { identityDir, nodeDir: node.dataDir, anchorPeer: "anchor", anchorKey: anchor.publicKey } };
  }
  const operator = await nodeFor("op");
  const client = new AgentMeshClient({ dataDir: operator.node.dataDir });
  await client.refresh();
  const rpc = new AnchorRpcClient({ client, identity: op, anchorPeerId: "anchor", anchorPublicKey: anchor.publicKey });
  return { root, nodeFor, rpc, token, ...operator };
}

test("S1 wires conflicting caller headers, rejects spoofed sender and fails closed on a wrong pin", async t => {
  const f = await fixture(t);
  const report = await runVerifyNode(f.options);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.transportPath, "unknown");
  assert.equal(f.headers.length, 6);
  assert.deepEqual(f.headers.slice(0, 4), [undefined, undefined, "anchor", "anchor"]);
  assert.match(f.headers[5], /^[a-f0-9-]{36}$/);
  assert.equal(f.headers[4], f.headers[5]);
  assert.ok(report.checks.every(c => c.ok && c.ms >= 0));
  assert.ok(!JSON.stringify(report).includes(f.token));
  const wrong = await runIdentity(join(f.root, "wrong"));
  assert.equal((await runVerifyNode({ ...f.options, anchorKey: wrong.publicKey })).ok, false);
});

test("S2 transfers 1,600,000 deterministic bytes in seven chunks and validates the digest", async t => {
  const f = await fixture(t);
  const { goalId } = await f.rpc.submitGoal({ repoId, baseCommit: "a".repeat(40), objective: "CANARY",
    acceptanceCriteria: [], guardrails: { allowedEffectClasses: ["A"] } });
  const report = await runS2ChunkProbe({ ...f.options, goalId });
  const pattern = Buffer.from(Array.from({ length: 251 }, (_, i) => i));
  assert.equal(report.digest, digest(Buffer.alloc(1_600_000, pattern)));
  assert.equal(report.totalBytes, 1_600_000);
  assert.equal(report.totalChunks, 7);
  assert.equal(report.ok, true);
  assert.doesNotMatch(JSON.stringify(report), secret);
  assert.ok(report.uploadMs >= 0 && report.downloadMs >= 0);
});

test("invalid CLI parameters fail before contacting the node or exposing input", async t => {
  const f = await fixture(t);
  const before = f.node.requests.length;
  await assert.rejects(runVerifyNode({ ...f.options, anchorPeer: "../CANARY" }));
  await assert.rejects(runS2ChunkProbe({ ...f.options, goalId: "CANARY" }));
  await assert.rejects(cli("verify-node", "--anchor-peer", "https://CANARY:secret@host"), error => {
    assert.equal(error.code, 1);
    assert.doesNotMatch(error.stdout + error.stderr, secret);
    return true;
  });
  assert.equal(f.node.requests.length, before);
});

async function failover(t, zombie) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  const a = await f.nodeFor("a"), b = await f.nodeFor("b");
  const repoDir = join(f.root, "project");
  await mkdir(repoDir);
  const git = async (...args) => (await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repoDir })).stdout.trim();
  await git("init", "-b", "main");
  await git("commit", "--allow-empty", "-m", "base");
  const baseCommit = await git("rev-parse", "HEAD");
  const logs = [];
  const submitted = Promise.withResolvers();
  const log = row => {
    logs.push(row);
    if (row.event === "goal_submitted") submitted.resolve(row);
    if (row.event === "milestone_pushed" && row.milestone === 2) now += 32_000;
  };
  const cockpit = runS3Cockpit({ ...f.options, workerA: a.pin, workerB: b.pin, repoId, baseCommit,
    leaseTtlMs: 30000, leaseGraceMs: 1000, pollMs: 40, timeoutMs: 15000, log });
  const { goalId } = await Promise.race([submitted.promise, cockpit]);
  const options = { repoDir, pollMs: 25, log, workDir: join(f.root, "work") };
  // Suspend only the zombie's lease clock. The transport and Anchor advance normally.
  const suspended = now;
  const heartbeat = t.mock.method(AnchorRpcClient.prototype, "workerHeartbeat");
  const producer = await runS3Worker({ ...a.options, ...options, mode: zombie ? "zombie" : "producer",
    ...(zombie ? { now: () => suspended } : { offlineAfterMs: 0 }) });
  assert.equal(producer.stopped, zombie ? "epoch_fenced" : "lease_expired_offline");
  if (zombie) await assert.rejects(heartbeat.mock.calls.at(-1).result, { status: 409, code: "EPOCH_FENCED" });
  else assert.equal(heartbeat.mock.callCount(), 0);
  await t.waitFor(async () => assert.equal((await f.rpc.getGoalState({ goalId })).attempts[0].status, "lease_expired"));
  const resumer = await runS3Worker({ ...b.options, ...options, mode: "resumer" });
  assert.equal(resumer.epoch, 2);
  const result = await cockpit;
  assert.ok(result.ok);
  assert.equal(result.epoch, 2);
  assert.match(result.acceptedRef, /^refs\/agentmesh\/accepted\//);
  assert.match(result.acceptedHeadSha, /^[0-9a-f]{40}$/);
  const pushed = logs.filter(row => row.event === "milestone_pushed");
  assert.deepEqual(pushed.map(row => row.milestone), [1, 2, 3]);
  assert.equal(logs.find(row => row.event === "milestone_restored").commit, pushed[1].commit);
  assert.equal(result.acceptedHeadSha.slice(0, 12), pushed[2].commit);
  for (const event of ["goal_submitted", "claimed", "attempt_started", "milestone_observed",
    "failover_epoch_observed", zombie ? "fenced" : "lease_expired_offline", "goal_completed"]) assert.ok(logs.some(row => row.event === event));
  assert.doesNotMatch(JSON.stringify(logs), secret);
  assert.ok(!JSON.stringify(logs).includes(f.token));
  assert.equal(await git("rev-parse", "HEAD"), baseCommit);
  assert.equal(await git("status", "--porcelain"), "");
  assert.deepEqual(await readdir(options.workDir), []);
}

test("S3 producer expires offline, second worker restores M2 and completes at epoch 2", t => failover(t, false));
test("S4 Anchor rejects the zombie heartbeat and stops the stale agent", t => failover(t, true));

test("S5 approval, durable ambiguous intent, blocked replay and separate release receipt", async t => {
  const f = await fixture(t);
  const worker = await f.nodeFor("worker");
  const intentDir = join(f.root, "intents");
  const report = await runS5ClassB({ ...f.options, opIdentityDir: f.options.identityDir, intentDir,
    workerNodeDir: worker.options.nodeDir, workerIdentityDir: worker.options.identityDir,
    repoId, baseCommit: "a".repeat(40) });
  assert.deepEqual(report, { ok: true, preApprovalDenied: true, pendingAfterRestart: true,
    replayBlocked: true, sideEffectCount: 2, receiptVerified: true });
  const file = join(intentDir, "anchor-class-b-intents.json");
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  const rows = JSON.parse(await readFile(file, "utf8")).filter(row => row.status === "completed");
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].actionDigest, rows[1].actionDigest);
  assert.ok(rows.every(row => row.receiptId && row.epoch === 1));
});

async function snapshot(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return null;
  const metadata = [stat.ino, stat.mode, stat.mtimeMs];
  if (stat.isDirectory()) {
    for (const name of (await readdir(path)).sort()) metadata.push([name, await snapshot(join(path, name))]);
  } else if (stat.isFile()) metadata.push(digest(await readFile(path)));
  return metadata;
}

test("S7 stages, installs and dry-packs a real package without touching dist/paseo", async t => {
  const before = await snapshot("dist/paseo");
  await assert.rejects(runPackageCheck("dist/paseo"));
  await assert.rejects(runPackageCheck("dist"));
  const root = await temp(t);
  await writeFile(join(root, "keep"), "CANARY");
  await assert.rejects(runPackageCheck(root));
  const previous = process.env.npm_config_allow_scripts;
  try {
    process.env.npm_config_allow_scripts = "@google/genai,protobufjs";
    const result = await runPackageCheck();
    assert.ok(result.ok && result.dryRunPackOk);
    assert.match(result.revision, /^[a-f0-9]{40}(-dirty)?$/);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
  } finally {
    if (previous === undefined) delete process.env.npm_config_allow_scripts;
    else process.env.npm_config_allow_scripts = previous;
  }
  assert.deepEqual(await snapshot("dist/paseo"), before);
});
