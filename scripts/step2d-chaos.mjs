#!/usr/bin/env node
import { request as http } from "node:http";
import { request as https } from "node:https";
import { runPackageCheck, runPreflight as preflight } from "./step1d-chaos.mjs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import {
  AgentMeshClient, AnchorRpcClient, AnchorWorkerClient, AnchorVerifierClient, InstallationIdentity,
  anchorTools, ensureOwnerDirectory, publicKeySchema, restoreMilestoneBundle,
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
const OBJECTIVE = "Step 2D autonomous verification chaos";
const digestOf = data => createHash("sha256").update(data).digest("hex");
const elapsed = start => Math.round(performance.now() - start);

function check(condition) {
  if (!condition) throw new Error("Step 2D verification failed");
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
  check(typeof path === "string" && isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/).includes(".."));
  return resolve(path);
}

async function openIdentity(dir) {
  await ensureOwnerDirectory(absolute(dir));
  return InstallationIdentity.open(dir);
}

function config(o) {
  const anchorPeerId = valid(o.anchorPeer, peer);
  const serviceName = valid(o.service ?? "anchor", /^[\w-][\w.-]{0,127}$/);
  check(!serviceName.includes("..") && publicKeySchema.safeParse(o.anchorKey).success);
  check(!/canary|objective|token/i.test(anchorPeerId) && anchorPeerId !== o.anchorKey);
  const dataDir = absolute(o.nodeDir);
  absolute(o.identityDir);
  const transport = o.port === undefined ? { dataDir } : { dataDir, transport: "tcp", port: number(o.port, 1, 65535) };
  return { transport, anchorPeerId, anchorPublicKey: o.anchorKey, serviceName, credentialMode: "stock-v04" };
}

async function validatePaths(o) {
  config(o);
  await safeDir(o.identityDir);
  await safeDir(o.nodeDir);
}

async function session(o) {
  await validatePaths(o);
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

export async function runV1Verify19(o) {
  const pins = workerPins(o);
  await validatePaths(o);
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
    const names = await measure("tools_list", () => toolsList(options, anchorPeerId, serviceName));
    report.toolCount = names.length;
    await measure("workers", async () => {
      for (const pin of pins) await register(rpc, pin);
      const { workers } = await rpc.listWorkers();
      check(pins.every(p => workers.some(w => w.peerId === p.peerId && w.publicKey === p.publicKey)));
      report.workersCount = workers.length;
      report.freshWorkers = workers.filter(w => w.fresh).length;
    });
    report.ok = true;
  } catch { /* Return only the failed check name and timing. */ }
  return report;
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
  const rel = relative(root, path);
  check(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel));
}

function disjoint(a, b) {
  outside(a, b);
  outside(b, a);
}

export function isStockV04(output) {
  return /(?:^|[\s=:])v?0\.4\.0(?=$|[\s,)])/i.test(output) && !/dirty|devel/i.test(output);
}

export async function runPreflight(o = {}) {
  if (o.binDir !== undefined) absolute(o.binDir);
  const report = await preflight(o);
  for (const row of report.checks) {
    if (row.tool.startsWith("agentmesh-")) {
      row.stockV04 = row.stockV04 && isStockV04(row.version ?? "");
      row.ok = row.found && (row.stockV04 || report.allowDev);
      if (row.found && !row.stockV04) row.detail = "non-stock or unverified";
    }
    if (!/^v?\d+\.\d+\.\d+$/i.test(row.version)) row.version = null;
  }
  report.ok = report.checks.every(c => c.ok);
  return report;
}

function workerPins(o) {
  const pins = [o.workerA, o.workerB].filter(v => v !== undefined).map(workerPin);
  check(new Set(pins.map(p => p.peerId)).size === pins.length);
  check(pins.every(p => p.peerId !== o.anchorPeer && p.publicKey !== o.anchorKey && p.publicKey !== o.anchorPeer));
  return pins;
}

async function toolsList(options, peerId, service) {
  const send = options.socketPath ? http : https;
  const headers = { ...options.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  async function exchange(method, params, id) {
    const res = await new Promise((done, reject) => {
      send({ ...options, path: "/mesh/" + peerId + "/mcp/" + service, method: "POST", headers,
        agent: false, signal: AbortSignal.timeout(10000) }, done)
        .on("error", reject).end(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
    let body = "";
    res.setEncoding("utf8");
    for await (const chunk of res) {
      body += chunk;
      check(body.length <= 1048576);
    }
    check(res.statusCode === (id ? 200 : 202));
    if (!id) return;
    const msg = JSON.parse(body);
    check(msg.id === id && msg.jsonrpc === "2.0" && msg.result);
    return msg.result;
  }
  const protocolVersion = "2025-11-25";
  const init = await exchange("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "step2d", version: "1" } }, 1);
  check(init.protocolVersion === protocolVersion);
  headers["Mcp-Protocol-Version"] = protocolVersion;
  await exchange("notifications/initialized", {});
  const names = (await exchange("tools/list", {}, 2)).tools.map(t => t.name);
  check(names.length === 19 && new Set(names).size === 19 && anchorTools.every(name => names.includes(name)));
  check(["anchor_claim_verification", "anchor_submit_verdict", "anchor_list_workers", "anchor_readmit_worker"]
    .every(name => names.includes(name)));
  return names;
}

const env = () => ({
  PATH: (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
});
async function git(cwd, ...args) {
  const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.sshCommand=false", "-c", "credential.helper=", "-c", "commit.gpgSign=false", ...args],
  { cwd, env: env(), timeout: 30000, shell: false });
  return stdout.trim();
}

const project = resolve(import.meta.dirname, "..");
const live = join(project, "dist/paseo");
async function safeDir(path, ...extras) {
  const raw = absolute(path);
  const protectedDirs = [project, live, join(homedir(), ".paseo")];
  for (const root of protectedDirs) disjoint(raw, root);
  const canon = await destination(raw);
  for (const root of protectedDirs) disjoint(canon, await destination(root));
  // A shared temporary parent may contain the synthetic repo, never vice versa.
  for (const root of extras) {
    outside(raw, root);
    outside(canon, await destination(root));
  }
  return canon;
}

const script = [
  'import { readFileSync } from "node:fs";',
  'const first = readFileSync("src/step2d-target.txt", "utf8").split("\\n")[0].trim();',
  'const ok = first === (process.argv[2] ?? "FIXED");',
  'console.log(ok ? "STEP2D PASS" : "STEP2D FAIL");',
  'process.exitCode = ok ? 0 : 1;',
  "",
].join("\n");

export async function initStep2dRepo({ repoDir }) {
  const cwd = await safeDir(repoDir);
  await mkdir(cwd, { recursive: true });
  check(!(await readdir(cwd)).length);
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "check.mjs"), script, { flag: "wx" });
  await writeFile(join(cwd, "src/step2d-target.txt"), "INIT\n", { flag: "wx" });
  await git(cwd, "init", "-b", "main");
  await git(cwd, "add", "check.mjs", "src/step2d-target.txt");
  await git(cwd, "-c", "user.name=Step2D", "-c", "user.email=qa@example.invalid", "commit", "-m", "Step 2D base");
  return { ok: true, baseCommit: valid(await git(cwd, "rev-parse", "HEAD"), sha) };
}

function safeVerifyEnv() {
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  return { PATH: paths.length ? paths.join(delimiter) : "/usr/bin:/bin" };
}

export async function runPackageAndVerify({ stageDir, paseoHome, since } = {}) {
  check(process.cwd() === project && (paseoHome === undefined) === (since === undefined));
  if (paseoHome !== undefined) {
    paseoHome = await safeDir(paseoHome);
    check(/^\d{4}-\d\d-\d\dT/.test(since) && Number.isFinite(Date.parse(since)));
  }
  const temp = stageDir === undefined;
  const stage = temp ? await mkdtemp(join(await safeDir(tmpdir()), "step2d-package-")) : await safeDir(stageDir);
  try {
    const report = await runPackageCheck(stage);
    if (paseoHome !== undefined) {
      const { stdout } = await exec(process.execPath, ["scripts/verify-paseo.mjs", stage, paseoHome, since], {
        cwd: project, shell: false, timeout: 30000, maxBuffer: 65536, env: safeVerifyEnv(),
      });
      check(JSON.parse(stdout).status === "match");
      report.installationVerified = true;
    }
    return report;
  } finally {
    if (temp) await rm(stage, { recursive: true, force: true });
  }
}

const command = { id: "step2d-check", label: "Step 2D target check", kind: "command",
  argv: ["node", "check.mjs", "FIXED"], required: true, timeoutMs: 30000 };
const emit = (o, event, fields = {}) => (o.log ?? print)({ event, at: Date.now(), ...fields });

async function verifyRef(dir, ref, expected) {
  if (!dir) return;
  check(await git(dir, "rev-parse", "--is-bare-repository") === "true");
  const actual = await git(dir, "rev-parse", "--verify", "--quiet", ref).catch(error => {
    check(error.code === 1 && !expected);
    return undefined;
  });
  check(actual === expected);
}


export async function runStep2dScenario(o) {
  const { scenario, repoId, baseCommit } = o;
  check(["v2", "v3", "v4", "v5", "v6-prefer", "v6-strict"].includes(scenario));
  validateGoal(o);
  const single = scenario.startsWith("v6-");
  const strict = scenario === "v6-strict";
  const [a, b] = workerPins(o);
  check(o.workerA && (single || b));
  const poll = number(o.pollMs ?? 1000, 1);
  const timeout = number(o.timeoutMs ?? 240000, 1);
  const hold = number(o.strictHoldMs ?? 8000, 1);
  const leaseTtlMs = number(o.leaseTtlMs ?? (scenario === "v3" ? 30000 : 120000), 30000, 300000);
  const leaseGraceMs = number(o.leaseGraceMs ?? (scenario === "v3" ? 5000 : 15000), 1000, 60000);
  const mirror = o.anchorGitDir === undefined ? undefined : await safeDir(o.anchorGitDir);
  const { rpc } = await session(o);
  await register(rpc, a);
  if (single) {
    const other = (await rpc.listWorkers()).workers.find(w => w.peerId === b?.peerId);
    if (other) {
      check(other.publicKey === b.publicKey);
      await rpc.removeWorker({ peerId: b.peerId });
    }
    const { workers } = await rpc.listWorkers();
    check(workers.length === 1 && workers[0].peerId === a.peerId && workers[0].fresh);
  } else await register(rpc, b);
  const { goalId } = await rpc.submitGoal({ repoId, baseCommit, objective: OBJECTIVE, acceptanceCriteria: ["Target passes"],
    guardrails: { maxAttempts: 3, allowedEffectClasses: ["A"], maxRepairRounds: scenario === "v4" ? 1 : 2,
      leaseTtlMs, leaseGraceMs },
    verification: { mode: "independent_required", executor: "command_only", checks: [command],
      independence: strict ? "strict_different_peer" : "prefer_different_peer", requireHumanResultReview: scenario === "v5" } });
  valid(goalId, uuid);
  const taskId = randomUUID();
  const ids = { goalId, taskId };
  const ref = "refs/agentmesh/accepted/" + goalId + "/" + taskId;
  await rpc.planTasks({ goalId, tasks: [{ taskId, effectClass: "A", requirements: { pinnedPeerId: a.peerId },
    dependsOn: [], writeScope: ["src"] }] });
  emit(o, "goal_submitted", ids);
  const deadline = performance.now() + timeout;
  const seen = new Set();
  let since, firstHead, evidenceRead = false, retried = false, accepted = false;
  while (performance.now() < deadline) {
    const { goal, tasks: [task], attempts, verdicts, escalations } = await rpc.getGoalState({ goalId });
    check(task.taskId === taskId && !["failed", "canceled"].includes(goal.status));
    const claims = attempts.filter(row => row.role === "verification");
    for (const row of claims) {
      if (seen.has(row.attemptId)) continue;
      seen.add(row.attemptId);
      emit(o, "verification_claimed", { ...ids, epoch: row.epoch, claim: seen.size });
    }
    if (strict && (since !== undefined || task.state === "verifying")) {
      check(task.state === "verifying" && task.candidateHeadSha && !task.acceptedRef && !claims.length && !verdicts.length);
      since ??= performance.now();
      if (performance.now() - since >= hold) {
        check((await rpc.cancelGoal({ goalId })).status === "canceled");
        return { ok: true, ...ids, heldVerifying: true, verdicts: 0, canceled: true };
      }
    }
    const last = verdicts.at(-1);
    for (const v of verdicts) {
      check(v.verifierPeerId === (single ? a : b).peerId &&
        v.independence === (single ? "same_peer_fresh_worktree" : "different_peer"));
      check(v.checks.length === 1 && v.checks[0].id === command.id &&
        v.checks[0].exitCode === (v.passed ? 0 : 1) && v.checks[0].status === (v.passed ? "passed" : "failed"));
    }
    if (scenario === "v2" && last && !evidenceRead) {
      const first = verdicts[0];
      check(!first.passed && first.repairRound === 0 && task.repairRound === 1 &&
        (task.state === "repairing" || task.lastVerificationFailure?.verdictId === first.verdictId));
      const digest = first.checks[0].evidenceRef;
      check(digest && first.evidenceRefs.includes(digest));
      const bytes = await rpc.downloadBlob({ goalId, digest });
      check(digestOf(bytes) === digest && bytes.toString() === "STEP2D FAIL");
      evidenceRead = true;
      emit(o, "repair_evidence_verified", { ...ids, repairRound: 1 });
    }
    const open = escalations.find(row => row.status === "open" && row.taskId === taskId);
    if (open) {
      check(task.state === "escalated" && !task.acceptedRef && !task.acceptedHeadSha);
      const { escalationId } = open;
      if (scenario === "v4") {
        check(open.kind === "budget_exhausted" && !retried &&
          goal.guardrails.maxRepairRounds === 1 && verdicts.length === 2 && verdicts.every(v => !v.passed));
        await rpc.resolveEscalation({ escalationId, resolution: { decision: "retry", note: "Apply FIXED target" }, maxRepairRounds: 2 });
        retried = true;
        emit(o, "budget_extended", ids);
      } else {
        check(scenario === "v5" && open.kind === "result_review" && last.passed && last.candidateHeadSha === task.candidateHeadSha);
        await verifyRef(mirror, ref, undefined);
        if (!firstHead) {
          check(last.repairRound === 0);
          firstHead = last.candidateHeadSha;
          await rpc.resolveEscalation({ escalationId, resolution: { decision: "request_changes", note: "Append REV2 line" } });
          const { tasks: [next] } = await rpc.getGoalState({ goalId });
          check(next.repairRound === 1 && !next.acceptedRef && !next.acceptedHeadSha &&
            (next.state === "repairing" || next.state === "leased"));
          await verifyRef(mirror, ref, undefined);
          emit(o, "changes_requested", ids);
        } else {
          check(last.repairRound === 1 && last.candidateHeadSha !== firstHead && !accepted);
          await rpc.resolveEscalation({ escalationId, resolution: { decision: "accept", approvedHeadSha: task.candidateHeadSha } });
          accepted = true;
          emit(o, "result_accepted", ids);
        }
      }
    }
    if (goal.status === "completed") {
      const round = { v2: 1, v3: 0, v4: 2, v5: 1, "v6-prefer": 0 }[scenario];
      check(last?.passed && verdicts.length === round + 1 && verdicts.every((v, i) => v.repairRound === i) &&
        task.state === "completed" && task.acceptedRef === ref && task.acceptedHeadSha === last.candidateHeadSha);
      if (scenario === "v2") check(evidenceRead && verdicts[0].candidateHeadSha !== last.candidateHeadSha);
      if (scenario === "v3") check(last.epoch >= 2 && claims.some(c => c.epoch < last.epoch &&
        ["lease_expired", "fenced"].includes(c.status)));
      if (scenario === "v4") check(retried && goal.guardrails.maxRepairRounds === 2);
      if (scenario === "v5") check(accepted);
      await verifyRef(mirror, ref, task.acceptedHeadSha);
      emit(o, "goal_completed", { ...ids, epoch: last.epoch });
      return { ok: true, ...ids, epoch: last.epoch, independence: last.independence, repairRound: round,
        acceptedRef: ref, acceptedHeadSha: task.acceptedHeadSha, verdicts: verdicts.length, evidenceRead };
    }
    await sleep(poll);
  }
  check(false);
}


async function workspace(o) {
  await validatePaths(o);
  const primary = await safeDir(o.repoDir);
  const parent = await safeDir(o.workDir ?? tmpdir(), primary);
  await safeDir(o.identityDir, primary);
  check(await realpath(await git(primary, "rev-parse", "--show-toplevel")) === primary);
  await mkdir(parent, { recursive: true });
  let root, linked;
  async function cleanupWorktree() {
    if (!root) return;
    try {
      if (linked) await git(primary, "worktree", "remove", "--force", join(root, "checkout"));
    } finally {
      await rm(root, { recursive: true, force: true });
      root = undefined;
      linked = false;
    }
  }
  async function prepareWorktree({ baseCommit, resumeBundle }) {
    valid(baseCommit, sha);
    check(!root);
    root = await mkdtemp(join(parent, "step2d-"));
    const cwd = join(root, "checkout");
    try {
      await git(primary, "worktree", "add", "--detach", cwd, baseCommit);
      linked = true;
      if (resumeBundle) {
        const { bytes, expectedHeadSha, refName } = resumeBundle;
        valid(expectedHeadSha, sha);
        const restored = await restoreMilestoneBundle(cwd, bytes, baseCommit, expectedHeadSha, refName);
        check(restored === expectedHeadSha);
        await git(cwd, "checkout", "--detach", restored);
      }
      const headSha = await git(cwd, "rev-parse", "HEAD");
      check(headSha === (resumeBundle?.expectedHeadSha ?? baseCommit));
      await clean(cwd, baseCommit);
      return { cwd, headSha };
    } catch (error) {
      await cleanupWorktree();
      throw error;
    }
  }
  return { prepareWorktree, cleanupWorktree };
}

async function clean(cwd, baseCommit) {
  valid(baseCommit, sha);
  check(!(await git(cwd, "status", "--porcelain", "--untracked-files=all")));
  await git(cwd, "diff", "--quiet", baseCommit, "--", "check.mjs");
  check((await lstat(join(cwd, "check.mjs"))).isFile() && (await lstat(join(cwd, "src"))).isDirectory() &&
    (await lstat(join(cwd, "src/step2d-target.txt"))).isFile());
  check(await readFile(join(cwd, "check.mjs"), "utf8") === script);
}

export async function runStep2dCheck({ cwd, baseCommit, argv, signal }) {
  check(Array.isArray(argv) && argv[0] === "node" && argv[1] === "check.mjs" &&
    (argv.length === 2 || (argv.length === 3 && valid(argv[2], /^[A-Z0-9_]{1,32}$/))));
  await clean(absolute(cwd), baseCommit);
  let exitCode = 0;
  const result = await exec(process.execPath, argv.slice(1), {
    cwd, shell: false, signal, timeout: 30000, env: env(), maxBuffer: 4096,
  }).catch(error => {
    check(error.code === 1);
    exitCode = 1;
    return error;
  });
  await clean(cwd, baseCommit);
  const summary = exitCode ? "STEP2D FAIL" : "STEP2D PASS";
  check(result.stdout.trim() === summary && result.stderr === "");
  return { summary, exitCode };
}

function assignment(goal, task) {
  check(goal.objective === OBJECTIVE && task.effectClass === "A" && task.writeScope.join() === "src");
}

async function participant(o, verifier) {
  const poll = number(o.pollMs ?? 1000, 1);
  const heartbeat = number(o.heartbeatMs ?? 10000, 1);
  const timeout = number(o.timeoutMs ?? 240000, 1);
  const work = await workspace(o);
  const { rpc, local, anchorPeerId, anchorPublicKey } = await session(o);
  const options = { rpc, workerPeerId: local, expectedAnchorPeerId: anchorPeerId,
    expectedAnchorPublicKey: anchorPublicKey, now: o.now };
  const deadline = performance.now() + timeout;
  let fault, beating;
  const client = verifier ? new AnchorVerifierClient({ ...options, host: { ...work, ...verifier } })
    : new AnchorWorkerClient({ ...options, maxConcurrentAttempts: 1, host: {
      ...work,
      async startAttempt({ goal, task, attempt }) {
        assignment(goal, task);
        return { agentId: attempt.attemptId };
      },
      async stopAttempt() { fault = true; },
    } });
  try {
    await client.tickHeartbeat();
    const timer = setInterval(() => {
      beating ??= client.tickHeartbeat().catch(() => { fault = true; }).finally(() => { beating = undefined; });
    }, heartbeat);
    return {
      client, work, rpc,
      async next() {
        check(!fault && performance.now() < deadline);
        await sleep(Math.min(poll, Math.max(1, deadline - performance.now())));
      },
      async close() {
        clearInterval(timer);
        await beating;
        try { await client.stop(); }
        finally { await work.cleanupWorktree(); }
      },
    };
  } catch (error) {
    await client.stop();
    throw error;
  }
}

export async function runStep2dWorker(o) {
  const failures = number(o.failRounds ?? 0, 0, 10);
  const limit = number(o.maxCompletions ?? 1, 1);
  const p = await participant(o);
  let completions = 0;
  try {
    while (completions < limit) {
      await p.client.pollOnce();
      const [active] = p.client.activeAttempts();
      if (active) {
        const { task, agentId, cwd } = active;
        const round = task.repairRound ?? 0;
        const target = round < failures ? "BROKEN_ROUND_" + round + "\n" :
          task.operatorGuidance?.includes("REV2") ? "FIXED\nREV2\n" : "FIXED\n";
        await writeFile(join(cwd, "src/step2d-target.txt"), target);
        const milestone = await p.client.onTurnSettled(agentId);
        check(milestone && milestone.headSha === await git(cwd, "rev-parse", "HEAD"));
        const result = await p.client.completeAttempt(agentId, { outcome: "completed", checksPassed: true });
        check(result.task.state === "verifying");
        completions++;
        emit(o, "candidate_pushed", { repairRound: round, commit: milestone.headSha.slice(0, 12) });
        await p.work.cleanupWorktree();
      }
      if (completions < limit) await p.next();
    }
    return { ok: true, completions };
  } finally { await p.close(); }
}

export async function runStep2dVerifier(o) {
  const mode = o.mode ?? "normal";
  check(["normal", "crash-after-claim", "zombie-fence"].includes(mode));
  const limit = number(o.maxVerdicts ?? 1, 1);
  let verdicts = 0, stopped, failed, claimed;
  const p = await participant(o, {
    async runVerification({ goal, task, cwd, headSha, signal }) {
      assignment(goal, task);
      check(headSha === task.candidateHeadSha && goal.verification.checks.length === 1);
      if (mode === "zombie-fence") {
        await new Promise(resolve => {
          signal.addEventListener("abort", resolve, { once: true });
          emit(o, "verification_running");
        });
        throw new Error("Stopped");
      }
      check(mode === "normal");
      const [spec] = goal.verification.checks;
      check(spec.kind === "command" && spec.id === command.id);
      const { summary, exitCode } = await runStep2dCheck({ cwd, baseCommit: task.baseCommit, argv: spec.argv, signal });
      const passed = exitCode === 0;
      return { passed, summary, checks: [{ id: spec.id, label: command.label, kind: spec.kind,
        exitCode, status: passed ? "passed" : "failed", summary }], evidence: [{ checkId: spec.id, text: summary }] };
    },
    async stopVerification(_, reason) { stopped = reason; },
    onEvent({ type }) {
      if (type === "error") failed = true;
      if (type === "passed" || type === "failed") {
        verdicts++;
        emit(o, "verdict_submitted", { passed: type === "passed" });
      }
    },
  });
  // Observe the claim at the RPC boundary, before any bundle transfer or check.
  const claim = p.rpc.claimVerification.bind(p.rpc);
  p.rpc.claimVerification = async () => {
    const result = await claim();
    if (result.task) claimed = result.attempt;
    return result;
  };
  try {
    while (verdicts < limit && !stopped && !failed) {
      claimed = undefined;
      await p.client.pollOnce();
      if (claimed) {
        emit(o, "verification_claimed", { epoch: claimed.epoch, attemptId: valid(claimed.attemptId, uuid) });
        if (mode === "crash-after-claim") return { ok: true, crashed: true, epoch: claimed.epoch };
      }
      await p.next();
    }
    if (mode === "zombie-fence") {
      check(["epoch_fenced", "lease_expired_offline"].includes(stopped));
      emit(o, "verification_fenced", { reason: stopped });
      return { ok: true, stopped };
    }
    check(!failed && !stopped && verdicts === limit);
    return { ok: true, verdicts };
  } finally { await p.close(); }
}

const common = "node-dir port identity-dir anchor-peer anchor-key service";
const runner = common + " repo-dir work-dir poll-ms heartbeat-ms timeout-ms";
const commands = {
  preflight: ["bin-dir allow-dev", runPreflight],
  "init-repo": ["repo-dir", initStep2dRepo],
  "v1-verify-19": [common + " worker-a worker-b", runV1Verify19],
  "run-scenario": [common + " scenario repo-id base-commit worker-a worker-b anchor-git-dir lease-ttl-ms lease-grace-ms poll-ms timeout-ms strict-hold-ms", runStep2dScenario],
  worker: [runner + " fail-rounds max-completions", runStep2dWorker],
  verifier: [runner + " mode max-verdicts", runStep2dVerifier],
  "package-and-verify": ["stage-dir paseo-home since", runPackageAndVerify],
};

if (import.meta.main) {
  try {
    const [command, ...args] = process.argv.slice(2);
    check(Object.hasOwn(commands, command));
    const [flags, run] = commands[command];
    const options = Object.fromEntries(flags.split(" ").map(flag => [flag, { type: flag === "allow-dev" ? "boolean" : "string" }]));
    const { values, tokens } = parseArgs({ args, options, tokens: true });
    check(tokens.length === Object.keys(values).length);
    const result = await run(Object.fromEntries(Object.entries(values).map(([key, value]) =>
      [key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value])));
    if (!result.ok) process.exitCode = 1;
    print(result);
  } catch {
    print({ ok: false, error: "CHECK_ARGUMENTS_OR_VERIFICATION" });
    process.exitCode = 1;
  }
}
