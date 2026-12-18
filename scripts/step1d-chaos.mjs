#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, constants, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import {
  AgentMeshClient, AnchorRpcClient, AnchorWorkerClient, ClassBEffectGuard, InstallationIdentity,
  computeClassBActionDigest, ensureOwnerDirectory, publicKeySchema, restoreMilestoneBundle,
  signAnchorEnvelope, verifyAnchorReply,
} from "../packages/mesh-core/dist/src/index.js";
import { connect, request } from "../packages/mesh-core/dist/src/client/transport.js";
import { callMcp } from "../packages/mesh-core/dist/src/mcp/client.js";

const exec = promisify(execFile);
const print = value => console.log(JSON.stringify(value));
const peer = /^[\w-]{1,128}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const repo = /^(?!.*\.\.)(?!.*\.git$)[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/;
const objective = "Step 1D failover chaos verification";
const digestOf = data => createHash("sha256").update(data).digest("hex");
const elapsed = start => Math.round(performance.now() - start);

function check(condition) {
  if (!condition) throw new Error("Step 1D verification failed");
}
function valid(value, pattern) {
  check(typeof value === "string" && pattern.test(value));
  return value;
}
function number(value, min, max = 2_147_483_647) {
  check(/^\d+$/.test(String(value)) && Number(value) >= min && Number(value) <= max);
  return Number(value);
}
function absolute(path) {
  check(typeof path === "string" && isAbsolute(path));
  return path;
}

export function isStockV04(output) {
  return /(?:^|[\s=:])v?0\.4\.\d+(?=$|[\s,)])/i.test(output) && !/dirty|devel/i.test(output);
}

export async function runPreflight({ binDir, allowDev = false } = {}) {
  const dirs = [binDir, ...(process.env.PATH ?? "").split(delimiter)].filter(Boolean);
  const checks = [];
  for (const tool of ["agentmesh-node", "agentmesh-one", "cloudflared", "paseo", "node", "git"]) {
    const core = tool.startsWith("agentmesh-");
    const search = core && binDir !== undefined ? [binDir].filter(Boolean) : dirs;
    let binary;
    for (const dir of search) {
      const file = resolve(dir, tool);
      try {
        await access(file, constants.X_OK);
        if (!(await lstat(await realpath(file))).isFile()) continue;
        binary = file;
        break;
      } catch { /* Try the next search directory. */ }
    }
    let output = "";
    if (binary) {
      try {
        const { stdout, stderr } = await exec(binary, ["--version"], { timeout: 5000, maxBuffer: 65536 });
        output = stdout + "\n" + stderr;
      } catch { /* Unverified versions never count as stock. */ }
    }
    const stockV04 = core && isStockV04(output);
    const ok = Boolean(binary) && (!core || stockV04 || allowDev);
    const version = output.match(/\bv?\d+\.\d+\.\d+(?:[+-][\w.-]+)*/i)?.[0] ?? null;
    checks.push({ tool, ok, found: Boolean(binary), version, stockV04,
      detail: !binary ? "missing" : core && !stockV04 ? "non-stock or unverified" : "present" });
  }
  return { ok: checks.every(row => row.ok), allowDev, checks };
}

async function openIdentity(dir) {
  await ensureOwnerDirectory(absolute(dir));
  return InstallationIdentity.open(dir);
}

export async function runIdentity(dataDir) {
  const { publicKey } = await openIdentity(dataDir);
  return { publicKey };
}

function config(o) {
  const anchorPeerId = valid(o.anchorPeer, peer);
  const serviceName = valid(o.service ?? "anchor", /^[\w-][\w.-]{0,127}$/);
  check(!serviceName.includes("..") && publicKeySchema.safeParse(o.anchorKey).success);
  const dataDir = absolute(o.nodeDir);
  absolute(o.identityDir);
  const transport = o.port === undefined ? { dataDir } : { dataDir, transport: "tcp", port: number(o.port, 1, 65535) };
  return { transport, anchorPeerId, anchorPublicKey: o.anchorKey, serviceName, credentialMode: "stock-v04" };
}

async function session(o) {
  const pins = config(o);
  const identity = await openIdentity(o.identityDir);
  const client = new AgentMeshClient(pins.transport);
  // One refresh only, no background discovery timer.
  await client.refresh();
  const local = valid(client.status().localPeerId, peer);
  check(local !== pins.anchorPeerId);
  const rpc = new AnchorRpcClient({ ...pins, client, identity });
  return { ...pins, identity, local, rpc };
}

export async function runVerifyNode(o) {
  const { anchorPeerId, anchorPublicKey, serviceName, transport } = config(o);
  const checks = [];
  const report = { ok: false, anchorPeerId, transportPath: "unknown", checks };
  async function measure(operation, fn) {
    const start = performance.now();
    const row = { operation, ok: false };
    checks.push(row);
    try {
      const result = await fn();
      row.ok = true;
      return result;
    } finally { row.ms = elapsed(start); }
  }
  try {
    const { local, identity, rpc } = await measure("ready_identity", () => session(o));
    const options = await connect(transport);
    const get = path => request(options, path, AbortSignal.timeout(10000));
    await measure("discovery", async () => {
      const catalog = await get("/mesh/service/discover?type=mcp");
      check(catalog.some(item => item.peer_id === anchorPeerId && item.srv_name === serviceName));
    });
    await measure("evidence", async () => {
      const evidence = await get("/mesh/peer/" + anchorPeerId + "/evidence");
      check(evidence.peer_id === anchorPeerId);
      if (Array.isArray(evidence.multiaddrs) && evidence.multiaddrs.some(addr =>
        typeof addr === "string" && /\/p2p-circuit(?:\/|$)/.test(addr))) report.transportPath = "relay";
    });
    await measure("anchor_list_goals", () => rpc.listGoals({ limit: 5 }));
    const operation = "anchor_list_goals";
    async function probe(senderPeerId, header, negative) {
      const envelope = signAnchorEnvelope(identity, { senderPeerId, targetPeerId: anchorPeerId,
        anchorPeerId, operation, payload: { limit: 5 }, now: Date.now() });
      let dispatched = false;
      let raw;
      try {
        raw = await callMcp({ ...options, headers: { ...options.headers, "X-Peer-Id": header } },
          anchorPeerId, serviceName, operation, envelope, () => { dispatched = true; }, "stock-v04");
      } catch (error) {
        if (negative && dispatched && error.status === 403) return;
        throw error;
      }
      const reply = verifyAnchorReply(raw, { expectedSenderPeerId: anchorPeerId,
        expectedSenderPublicKey: anchorPublicKey, expectedTargetPeerId: local, expectedRequestId: envelope.requestId });
      if (negative) check(!reply.ok && ["FORBIDDEN", "IDENTITY_MISMATCH", "UNAUTHORIZED"].includes(reply.payload.code));
      else check(reply.ok && Array.isArray(reply.payload.goals));
    }
    await measure("caller_header_stripped", () => probe(local, anchorPeerId, false));
    const other = randomUUID();
    await measure("spoof_rejected", () => probe(other, other, true));
    report.ok = true;
  } catch { /* Return only the failed check name and timing. */ }
  return report;
}

export async function runS2ChunkProbe(o) {
  const goalId = valid(o.goalId, uuid);
  const taskId = o.taskId === undefined ? undefined : valid(o.taskId, uuid);
  const bytes = Buffer.alloc(number(o.bytes ?? 1_600_000, 1_500_000, 8_388_608));
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const { rpc } = await session(o);
  const chunkBytes = 256 * 1024;
  const start = performance.now();
  const { digest, totalBytes, totalChunks } = await rpc.uploadBlob({ goalId, ...(taskId ? { taskId } : {}), bytes, chunkBytes });
  const uploadMs = elapsed(start);
  const read = performance.now();
  const result = await rpc.downloadBlob({ goalId, digest, chunkBytes });
  const downloadMs = elapsed(read);
  check(totalBytes === bytes.length && totalChunks === Math.ceil(totalBytes / chunkBytes) &&
    digest === digestOf(bytes) && digestOf(result) === digest && Buffer.compare(bytes, result) === 0);
  return { ok: true, totalBytes, totalChunks, digest, uploadMs, downloadMs };
}

function validateGoal(o) {
  valid(o.repoId, repo);
  check(o.repoId.length <= 256);
  valid(o.baseCommit, sha);
}

function workerPin(value) {
  const [peerId, publicKey, ...extra] = value.split("=");
  valid(peerId, peer);
  check(!extra.length && publicKeySchema.safeParse(publicKey).success);
  return { peerId, publicKey };
}

async function register(rpc, { peerId, publicKey }) {
  await rpc.registerWorker({ peerId, publicKey, manifest: { peerId, os: "darwin", arch: process.arch,
    providers: [], load: { active: 0, max: 1 }, updatedAt: Date.now() } });
}

async function plan(rpc, { repoId, baseCommit }, effectClass, guardrails = {}) {
  const { goalId } = await rpc.submitGoal({ repoId, baseCommit, objective, acceptanceCriteria: ["Synthetic checks pass"],
    guardrails: { maxAttempts: 3, allowedEffectClasses: [effectClass], ...guardrails } });
  const taskId = randomUUID();
  await rpc.planTasks({ goalId, tasks: [{ taskId, effectClass, requirements: {}, dependsOn: [],
    writeScope: [effectClass === "A" ? "src" : "release"] }] });
  return { goalId, taskId };
}

function logger(o, ids) {
  return (event, fields = {}) => (o.log ?? print)({ event, at: Date.now(), ...ids, ...fields });
}

export async function runS3Cockpit(o) {
  validateGoal(o);
  const a = workerPin(o.workerA), b = workerPin(o.workerB);
  check(a.peerId !== b.peerId && a.publicKey !== b.publicKey);
  const leaseTtlMs = number(o.leaseTtlMs ?? 120000, 30000, 300000);
  const leaseGraceMs = number(o.leaseGraceMs ?? 15000, 1000, 60000);
  const pollMs = number(o.pollMs ?? 2000, 1);
  const timeoutMs = number(o.timeoutMs ?? 240000, 1);
  const { rpc, local } = await session(o);
  check([a, b].every(pin => ![local, o.anchorPeer].includes(pin.peerId)));
  await register(rpc, a);
  await register(rpc, b);
  const ids = await plan(rpc, o, "A", { leaseTtlMs, leaseGraceMs });
  const emit = logger(o, ids);
  emit("goal_submitted");
  const deadline = performance.now() + timeoutMs;
  const seen = new Set();
  let head;
  while (performance.now() < deadline) {
    const { goal, tasks, attempts } = await rpc.getGoalState({ goalId: ids.goalId });
    const task = tasks.find(row => row.taskId === ids.taskId);
    check(goal.goalId === ids.goalId && task);
    for (const { attemptId, epoch, workerPeerId } of attempts) {
      if (seen.has(attemptId)) continue;
      seen.add(attemptId);
      emit("attempt_started", { attemptId, epoch, workerPeerId });
      if (epoch > 1) emit("failover_epoch_observed", { epoch });
    }
    const m = task.latestMilestone;
    if (m && m.headSha !== head) {
      head = m.headSha;
      emit("milestone_observed", { epoch: m.epoch, seq: m.seq, commit: head.slice(0, 12) });
    }
    if (goal.status === "completed") {
      const { currentEpoch: epoch, acceptedRef, acceptedHeadSha } = task;
      const ok = Boolean(performance.now() < deadline && epoch >= 2 && acceptedRef && acceptedHeadSha &&
        acceptedHeadSha === head && attempts.some(row => row.epoch === 1 && row.workerPeerId === a.peerId) &&
        attempts.some(row => row.epoch === epoch && row.workerPeerId === b.peerId && row.status === "completed"));
      if (ok) emit("goal_completed", { epoch, commit: acceptedHeadSha.slice(0, 12) });
      return { ok, ...ids, epoch, acceptedRef, acceptedHeadSha };
    }
    if (goal.status !== "active") break;
    await sleep(Math.min(pollMs, Math.max(1, deadline - performance.now())));
  }
  return { ok: false, ...ids };
}

async function git(cwd, ...args) {
  const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.sshCommand=false", "-c", "credential.helper=", ...args], {
    cwd, timeout: 30000, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

// Resolve existing ancestors before creating a directory, including through symlinks.
async function destination(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    await lstat(path).then(() => check(false), e => check(e.code === "ENOENT"));
    const parent = dirname(path);
    return join(await destination(parent), path.slice(parent.length));
  }
}
function outside(path, root) {
  check(path !== root && !path.startsWith(root + sep));
}

export async function runS3Worker(o) {
  const resume = o.mode === "resumer";
  check(resume || o.mode === "producer" || o.mode === "zombie");
  const pollMs = number(o.pollMs ?? 1000, 1);
  const limit = o.exitAfterMilestones === undefined ? undefined : number(o.exitAfterMilestones, 1, 2);
  const offline = o.offlineAfterMs === undefined ? undefined : number(o.offlineAfterMs, 0);
  check(!resume || (!limit && offline === undefined && !o.abandon));
  config(o);
  const primary = await realpath(absolute(o.repoDir));
  const parent = await destination(resolve(o.workDir ?? tmpdir()));
  outside(parent, primary);
  check(await realpath(await git(primary, "rev-parse", "--show-toplevel")) === primary);
  const { rpc, local, anchorPeerId, anchorPublicKey } = await session(o);
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "step1d-"));
  const cwd = join(root, "checkout");
  let linked = false, stopped, emit, restored;
  const file = n => join(cwd, "src", "step1d-m" + n + ".txt");
  const host = {
    async prepareWorktree({ goalId, taskId, baseCommit, resumeBundle }) {
      const state = await rpc.getGoalState({ goalId });
      const task = state.tasks.find(row => row.taskId === taskId);
      check(state.goal.objective === objective && task?.effectClass === "A" && task.writeScope.join() === "src");
      check(task.currentEpoch === (resume ? 2 : 1) && Boolean(resumeBundle) === resume);
      valid(baseCommit, sha);
      await git(primary, "worktree", "add", "--detach", cwd, baseCommit);
      linked = true;
      if (resume) {
        const { bytes, expectedHeadSha, refName } = resumeBundle;
        check(task.latestMilestone.headSha === expectedHeadSha);
        restored = await restoreMilestoneBundle(cwd, bytes, baseCommit, expectedHeadSha, refName);
        await git(cwd, "checkout", "--detach", restored);
      }
      await mkdir(join(cwd, "src"), { recursive: true });
      check((await lstat(join(cwd, "src"))).isDirectory());
      const headSha = await git(cwd, "rev-parse", "HEAD");
      if (resume) {
        check(headSha === restored && (await lstat(file(2))).isFile());
        check(await readFile(file(2), "utf8") === "Step 1D milestone 2\n");
      }
      return { cwd, headSha };
    },
    async startAttempt({ attempt }) { return { agentId: attempt.attemptId }; },
    async stopAttempt(_id, reason) {
      if (reason === "epoch_fenced" || reason === "lease_expired_offline") {
        stopped = reason;
        emit?.(reason === "epoch_fenced" ? "fenced" : reason);
      }
    },
  };
  const worker = new AnchorWorkerClient({ rpc, host, now: o.now, replication: o.replication, workerPeerId: local, expectedAnchorPeerId: anchorPeerId,
    expectedAnchorPublicKey: anchorPublicKey, maxConcurrentAttempts: 1 });
  try {
    while (!worker.activeAttempts().length) {
      await worker.pollOnce();
      if (!worker.activeAttempts().length) await sleep(pollMs);
    }
    const [{ agentId, attempt: { goalId, taskId, epoch } }] = worker.activeAttempts();
    emit = logger(o, { goalId, taskId, epoch, attemptId: agentId });
    emit("claimed");
    if (resume) emit("milestone_restored", { commit: restored.slice(0, 12) });
    for (let n = resume ? 3 : 1; n <= (resume ? 3 : limit ?? 2); n++) {
      await writeFile(file(n), "Step 1D milestone " + n + "\n", { flag: "wx" });
      const m = await worker.onTurnSettled(agentId);
      check(m && m.headSha === await git(cwd, "rev-parse", "HEAD"));
      emit("milestone_pushed", { milestone: n, seq: m.seq, commit: m.headSha.slice(0, 12) });
      await o.onMilestone?.({ cwd, milestone: m });
    }
    if (resume) {
      const result = await worker.completeAttempt(agentId, { outcome: "completed", checksPassed: true });
      check(result.goalStatus === "completed");
      emit("attempt_completed");
    } else if (o.abandon) {
      await worker.abandonAttempt(agentId);
    } else if (!limit || o.mode === "zombie") {
      // Hold the lease in memory. In offline mode make no further network calls.
      const cutoff = Date.now() + (offline ?? Infinity);
      while (!stopped) {
        const [active] = worker.activeAttempts();
        if (!active) break;
        if (Date.now() >= active.leaseExpiresAt || Date.now() < cutoff) await worker.tickHeartbeat();
        if (!stopped) await sleep(pollMs);
      }
    }
    return { ok: true, goalId, taskId, epoch, stopped };
  } finally {
    try { await worker.stop(); }
    finally {
      try {
        if (linked) await git(primary, "worktree", "remove", "--force", cwd);
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
}

async function requireDenial(fn, code, status) {
  try { await fn(); }
  catch (error) {
    check(error.code === code && error.status === status);
    return;
  }
  check(false);
}

export async function runS5ClassB(o) {
  validateGoal(o);
  const operator = { ...o, identityDir: o.opIdentityDir };
  const worker = { ...o, nodeDir: o.workerNodeDir, port: o.workerPort, identityDir: o.workerIdentityDir };
  config(operator);
  config(worker);
  await ensureOwnerDirectory(absolute(o.intentDir));
  const { rpc: op } = await session(operator);
  const { rpc, local, identity, anchorPeerId, anchorPublicKey } = await session(worker);
  await register(op, { peerId: local, publicKey: identity.publicKey });
  const open = () => ClassBEffectGuard.open({ dataDir: o.intentDir, rpc, workerPeerId: local,
    expectedAnchorPeerId: anchorPeerId, expectedAnchorPublicKey: anchorPublicKey });
  let guard = await open();
  let sideEffectCount = 0;
  try {
    // Each Class B task has exactly one approval bound to one action digest.
    for (const version of [1, 2]) {
      const { goalId, taskId } = await plan(op, o, "B");
      const { task, leaseToken, attempt } = await rpc.claimWork();
      check(task?.taskId === taskId && attempt.epoch === 1);
      const { escalations } = await op.getGoalState({ goalId });
      const approval = escalations.find(e => e.taskId === taskId && e.kind === "class_b_approval" && e.status === "open");
      check(approval);
      const action = { kind: "release", target: "step1d-v" + version, approvedHeadSha: o.baseCommit };
      const actionDigest = computeClassBActionDigest(action);
      const timeout = new Error("Synthetic timeout");
      const execute = () => guard.execute({ leaseToken, action, executeAction: async () => {
        sideEffectCount++;
        if (version === 1) throw timeout;
        return actionDigest;
      } });
      await requireDenial(execute, "FORBIDDEN", 403);
      check(sideEffectCount === version - 1);
      const binding = { actionDigest, approvedHeadSha: o.baseCommit };
      const resolved = await op.resolveEscalation({ escalationId: approval.escalationId,
        resolution: { decision: "approve", ...binding } });
      check(resolved.resolution.epoch === 1 && resolved.resolution.actionDigest === actionDigest);
      if (version === 1) {
        await execute().then(() => check(false), error => check(error === timeout));
        await guard.stop();
        const file = join(o.intentDir, "anchor-class-b-intents.json");
        check(((await lstat(file)).mode & 0o777) === 0o600);
        guard = await open();
        const pending = guard.listIntents().at(-1);
        check(pending.status === "pending_reconciliation" && pending.actionDigest === actionDigest);
        await requireDenial(execute, "CONFLICT", 409);
        check(sideEffectCount === 1);
        await guard.markReconciled(pending.intentId, "completed");
      } else {
        check(await execute() === actionDigest);
        await requireDenial(execute, "CONFLICT", 409);
        check(sideEffectCount === 2);
      }
      const receipt = guard.listIntents().at(-1);
      check(receipt.status === "completed" && receipt.actionDigest === actionDigest && uuid.test(receipt.receiptId));
      const result = await rpc.completeAttempt({ attemptId: attempt.attemptId, epoch: 1, leaseId: attempt.leaseId,
        outcome: "completed", ...binding });
      check(result.goalStatus === "completed");
    }
    return { ok: true, preApprovalDenied: true, pendingAfterRestart: true, replayBlocked: true,
      sideEffectCount, receiptVerified: true };
  } finally { await guard.stop(); }
}

export async function runPackageCheck(stageDir) {
  const temp = stageDir === undefined;
  const stage = temp ? await mkdtemp(join(tmpdir(), "step1d-paseo-pkg-")) : resolve(stageDir);
  try {
    const live = resolve("dist/paseo");
    outside(stage, live);
    outside(live, stage);
    const canonical = await destination(stage);
    const liveCanon = await destination(live);
    outside(canonical, liveCanon);
    outside(liveCanon, canonical);
    await mkdir(canonical, { recursive: true });
    check(!(await readdir(canonical)).length);
    const { stdout } = await exec(process.execPath, ["scripts/package-paseo.mjs", canonical]);
    const { revision, version, sha256 } = JSON.parse(stdout);
    valid(revision, /^[a-f0-9]{40}(?:-dirty)?$/);
    valid(version, /^\d+\.\d+\.\d+$/);
    valid(sha256, /^[a-f0-9]{64}$/);
    const cleanNpmEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));
    await exec("npm", ["ci", "--omit=dev", "--ignore-scripts"], { cwd: canonical, env: cleanNpmEnv });
    await exec("npm", ["pack", "--dry-run", "--ignore-scripts"], { cwd: canonical, env: cleanNpmEnv });
    return { ok: true, revision, version, sha256, dryRunPackOk: true };
  } finally {
    if (temp) await rm(stage, { recursive: true, force: true });
  }
}

const nodeFlags = "node-dir port anchor-peer anchor-key service";
const common = nodeFlags + " identity-dir";
const commands = {
  preflight: ["bin-dir allow-dev", runPreflight],
  identity: ["data-dir", o => runIdentity(o.dataDir)],
  "verify-node": [common, runVerifyNode],
  "s2-chunk-probe": [common + " goal-id task-id bytes", runS2ChunkProbe],
  "s3-cockpit": [common + " repo-id base-commit worker-a worker-b lease-ttl-ms lease-grace-ms poll-ms timeout-ms", runS3Cockpit],
  "s3-worker": [common + " repo-dir work-dir mode exit-after-milestones offline-after-ms poll-ms abandon", runS3Worker],
  "s5-classb": [nodeFlags + " op-identity-dir worker-node-dir worker-port worker-identity-dir intent-dir repo-id base-commit", runS5ClassB],
  "package-check": ["stage-dir", o => runPackageCheck(o.stageDir)],
};

if (import.meta.main) {
  try {
    const [command, ...args] = process.argv.slice(2);
    check(Object.hasOwn(commands, command));
    const [flags, run] = commands[command];
    const options = Object.fromEntries(flags.split(" ").map(flag =>
      [flag, { type: ["allow-dev", "abandon"].includes(flag) ? "boolean" : "string" }]));
    const { values } = parseArgs({ args, options });
    const result = await run(Object.fromEntries(Object.entries(values).map(([key, value]) =>
      [key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value])));
    if (!command.startsWith("s3-")) print(result);
    else if (!result.ok) print({ event: "verification_failed", at: Date.now() });
    if (result.ok === false) process.exitCode = 1;
  } catch {
    print({ ok: false, error: "CHECK_ARGUMENTS_OR_VERIFICATION" });
    process.exitCode = 1;
  }
}
