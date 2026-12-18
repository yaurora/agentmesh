#!/usr/bin/env node
// Darwin arm64, local only. node scripts/first-use.mjs /absolute/path/to/runtime.tgz
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ClassAHandoff, createPortableCheckpoint, restorePortableCheckpoint, verifyCheckpointReceipt,
  MeshError, AgentMeshClient, AnchorRpcClient, InstallationIdentity, startAnchorServer } from "../packages/mesh-core/dist/src/index.js";
import { generateAnchorNodeConfig } from "../packages/mesh-anchor/dist/src/config.js";
import { runS3Cockpit, runS3Worker } from "./step1d-chaos.mjs";
import { initStep2dRepo, runStep2dScenario, runStep2dWorker, runStep2dVerifier } from "./step2d-chaos.mjs";

const sha = "e0f599ce0a39cba810b71718ae722f9818c27676b193576e28f33bf1962656cf";
const report = { ok: false, scope: "local-loopback", joined: 0, ready: 0 };
const children = new Set();
const abort = new AbortController();
let root, anchor, phase = "archive";
function check(ok) { if (!ok) throw new Error("Lab check failed"); }
function options() {
  abort.signal.throwIfAborted();
  return { cwd: root, env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" } };
}
async function run(bin, args) {
  return (await promisify(execFile)(bin, args, { ...options(), signal: abort.signal, timeout: 20000 })).stdout.trim();
}
function launch(bin, args, output) {
  const child = spawn(bin, args, { ...options(), stdio: output ? ["ignore", "pipe", "pipe"] : "ignore" });
  child.stdout?.on("data", output);
  child.stderr?.on("data", output);
  children.add(child);
  child.on("error", () => {});
  child.done = new Promise(resolve => child.once("close", () => { children.delete(child); resolve(); }));
  return child;
}
async function stop(child) {
  if (!children.has(child)) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
  try { await child.done; } finally { clearTimeout(timer); }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  abort.abort();
  for (const child of children) void stop(child);
});

async function until(child, probe) {
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline && children.has(child)) {
    abort.signal.throwIfAborted();
    const value = await probe();
    if (value) return value;
    await sleep(250);
  }
  check(false);
}
function query(dir, path) {
  return new Promise(resolve => {
    get({ socketPath: join(dir, "agentmesh.sock"), path, signal: AbortSignal.timeout(1500) }, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("error", () => resolve(null));
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(path === "/readyz" || JSON.parse(data)); } catch { resolve(null); }
      });
    }).on("error", () => resolve(null));
  });
}

async function lab(archive, report, midRun = false) {
  check(process.platform === "darwin" && process.arch === "arm64" && isAbsolute(archive));
  const bytes = await readFile(archive);
  check(createHash("sha256").update(bytes).digest("hex") === sha);
  root = await mkdtemp("/tmp/am-lab-");
  await writeFile(join(root, "runtime.tgz"), bytes);
  await run("/usr/bin/tar", ["-xzf", "runtime.tgz", "agentmesh-one", "agentmesh-node", "agentmesh-router"]);
  const one = join(root, "agentmesh-one"), node = join(root, "agentmesh-node");
  const router = join(root, "agentmesh-router");
  for (const bin of [one, node, router]) check((await run(bin, ["--version"])).endsWith(" version v0.4.0"));
  report.stock = "v0.4.0";
  phase = "control_plane";
  const data = join(root, "one");
  await mkdir(data);
  const policy = join(root, "policy.json");
  const services = ["mcp://anchor", "system://mesh.catalog"];
  await writeFile(policy, JSON.stringify({ roles: [
    { name: "mesh:role:router", allowed_services: services, allowed_targets: ["*"] },
    { name: "mesh:role:node", allowed_services: services, allowed_targets: ["*"], allowed_publish: ["mcp://anchor"] }
  ] }));
  let port, banner = "";
  const server = launch(one, ["--data-dir", data, "--bind-address", "127.0.0.1", "--port", "0",
    "--policy-file", policy, "--no-join-token", "--enroll-qr=false"], chunk => {
    if (!port) {
      banner += chunk.toString();
      port = banner.match(/API URL:\s+http:\/\/(?:localhost|127\.0\.0\.1):([1-9]\d{0,4})\s/)?.[1];
      if (port) banner = "";
    }
  });
  const url = "http://127.0.0.1:" + await until(server, () => Number(port));
  report.controlPlane = true;
  async function mint(role) {
    const token = join(root, role + "-join");
    const minted = await run(one, ["token", "create", "--data-dir", data, "--server", url,
      "--role", "mesh:role:" + role, "--max-usages", "1", "--ttl-hours", "1"]);
    const secret = minted.match(/^Token:\s+(\S+)$/m)?.[1];
    check(secret);
    await writeFile(token, secret, { mode: 0o600, flag: "wx" });
    return token;
  }
  phase = "independent_router";
  const relay = launch(router, ["--control-plane", url, "--bootstrap-token-path", await mint("router"),
    "--allow-loopback", "--listen", "/ip4/127.0.0.1/tcp/0"]);
  async function start(dir, config) {
    const child = launch(node, ["run", "--data-dir", dir, "--allow-loopback", "--bind-addr", "",
      "--listen", "/ip4/127.0.0.1/tcp/0", ...(config ? ["--config", config] : [])]);
    const peer = await until(child, async () => await query(dir, "/readyz") &&
      (await query(dir, "/mesh/identity"))?.peer_id);
    check(/^[\w-]+$/.test(peer));
    return { child, peer };
  }
  const peers = [];
  for (const role of ["anchor", "operator", "worker", "verifier"]) {
    phase = "mint";
    const nodeDir = join(root, role), identityDir = join(root, role + "-id");
    await mkdir(nodeDir);
    const token = await mint("node");
    phase = "join";
    try {
      await run(node, ["join", url, "--data-dir", nodeDir, "--allow-loopback", "--bootstrap-token-path", token]);
      report.joined++;
    } finally { await rm(token, { force: true }); }
    phase = "socket_ready";
    const { child, peer } = await start(nodeDir);
    report.ready++;
    const identity = await InstallationIdentity.open(identityDir);
    peers.push({ nodeDir, identityDir, child, peer, key: identity.publicKey });
  }
  phase = "identity";
  check(new Set(peers.map(p => p.peer)).size === 4 && new Set(peers.map(p => p.key)).size === 4);
  report.distinctIdentities = true;
  const [host, op, worker, verifier] = peers;
  await stop(host.child);
  phase = "anchor";
  anchor = await startAnchorServer({ dataDir: host.identityDir, anchorPeerId: host.peer, port: 0,
    operators: new Map([[op.peer, op.key]]) });
  check(anchor.publicKey === host.key);
  const config = join(root, "anchor.yaml");
  await writeFile(config, generateAnchorNodeConfig(host.identityDir, anchor.address.port));
  phase = "restart";
  const restarted = await start(host.nodeDir, config);
  check(restarted.peer === host.peer);
  report.restartIdentityPreserved = true;
  phase = "discovery";
  for (const p of [op, worker, verifier]) {
    await until(p.child, async () => {
      const page = await query(p.nodeDir, "/mesh/service/discover?type=mcp&limit=100&offset=0");
      report.services = page?.length ?? -1;
      return page?.some(item => item.peer_id === host.peer && item.srv_name === "anchor");
    });
  }
  report.anchorDiscovered = true;
  phase = "signed_goal";
  const repoDir = join(root, "repo");
  if (midRun) return midRunCase({ op, worker, verifier, host, server, relay, node: restarted.child, repoDir, data, report });
  const { baseCommit } = await initStep2dRepo({ repoDir });
  const standbyDir = join(root, "standby");
  await cp(repoDir, standbyDir, { recursive: true }); // Independent objects, before any candidate exists.
  const submitted = Promise.withResolvers();
  const opts = p => ({ nodeDir: p.nodeDir, identityDir: p.identityDir, anchorPeer: host.peer,
    anchorKey: host.key, repoDir, workDir: join(root, "work"), pollMs: 1000, timeoutMs: 60000,
    log({ event }) {
      if (event === "goal_submitted") { report.signedGoal = true; submitted.resolve(); }
      if (event === "candidate_pushed") report.candidates = (report.candidates ?? 0) + 1;
      if (event === "verdict_submitted") report.verdicts = (report.verdicts ?? 0) + 1;
    } });
  const scenario = runStep2dScenario({ ...opts(op), scenario: "v2", repoId: "lab/target", baseCommit,
    workerA: worker.peer + "=" + worker.key, workerB: verifier.peer + "=" + verifier.key });
  await Promise.race([submitted.promise, scenario]);
  phase = "signed_result";
  const results = await Promise.allSettled([scenario,
    runStep2dWorker({ ...opts(worker), failRounds: 1, maxCompletions: 2 }),
    runStep2dVerifier({ ...opts(verifier), maxVerdicts: 2 })]);
  for (const [i, result] of results.entries()) {
    if (result.status === "rejected") {
      phase = ["operator", "worker", "verifier"][i];
      throw result.reason;
    }
  }
  const result = results[0].value;
  check(result.ok && result.evidenceRead && result.independence === "different_peer" && result.acceptedHeadSha);
  report.independentRepairAccepted = true;
  phase = "unauthorized_operator";
  const client = new AgentMeshClient({ dataDir: worker.nodeDir });
  await client.refresh();
  const rpc = new AnchorRpcClient({ client, identity: await InstallationIdentity.open(worker.identityDir),
    anchorPeerId: host.peer, anchorPublicKey: host.key, serviceName: "anchor", credentialMode: "stock-v04" });
  try { await rpc.listWorkers(); } catch (error) {
    check(error.status === 403 && error.code === "FORBIDDEN");
    report.unauthorizedDenied = true;
  }
  check(report.unauthorizedDenied);

  const loss = report.ownerLoss = { ok: false, milestones: 0, restored: false };
  const survivors = [{ ...host, child: restarted.child }, op, verifier];
  async function attachments() {
    return Promise.all(survivors.map(async p => (await query(p.nodeDir, "/debug/mesh-info"))?.attached_routers ?? []));
  }
  phase = "dual_attachment";
  const routers = await until(relay, async () => {
    const rows = await attachments();
    return new Set(rows[0]).size === 2 && rows.every(row => rows[0].every(id => row.includes(id))) && rows[0];
  });
  loss.dualAttached = true;
  phase = "owner_goal";
  const planned = Promise.withResolvers();
  const cockpit = runS3Cockpit({ ...opts(op), repoId: "lab/owner", baseCommit,
    workerA: worker.peer + "=" + worker.key, workerB: verifier.peer + "=" + verifier.key,
    leaseTtlMs: 30000, leaseGraceMs: 1000, timeoutMs: 70000,
    log(row) {
      if (row.event === "goal_submitted") planned.resolve(row);
      if (row.event === "failover_epoch_observed") loss.observedEpoch = row.epoch;
    }
  }).catch(() => { loss.operatorError = true; });
  const goal = await Promise.race([planned.promise, cockpit]);
  check(goal?.event === "goal_submitted");
  const reader = new AgentMeshClient({ dataDir: op.nodeDir });
  await reader.refresh();
  const operator = new AnchorRpcClient({ client: reader, identity: await InstallationIdentity.open(op.identityDir),
    anchorPeerId: host.peer, anchorPublicKey: host.key, serviceName: "anchor", credentialMode: "stock-v04" });
  const readGoal = () => operator.getGoalState({ goalId: goal.goalId });
  const replica = report.replica = { domains: "simulated", physicalProtection: "unproved" };
  const store = join(op.identityDir, "replica");
  await mkdir(store);
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const nextStep = "Write src/step1d-m3.txt";
  const pinsFile = join(store, "recovery-pins.json");
  let parent = null, expected;
  async function capture({ cwd, milestone }) {
    phase = "portable_capture";
    const state = await readGoal();
    const task = state.tasks.find(t => t.taskId === goal.taskId);
    const m = task?.latestMilestone;
    const attempt = state.attempts.find(a => a.attemptId === m?.attemptId);
    check(m && m.epoch === 1 && m.seq === loss.milestones + 1 && m.headSha === milestone.headSha &&
      m.bundleDigest === milestone.bundleDigest && attempt?.workerPeerId === worker.peer && attempt.status === "running");
    const name = "step1d-m" + m.seq + ".txt";
    const bytes = await readFile(join(cwd, "src", name));
    check(bytes.toString() === "Step 1D milestone " + m.seq + "\n");
    const snapshot = await createPortableCheckpoint({
      identity: await InstallationIdentity.open(worker.identityDir), domain: "lab-producer",
      worker: { cwd, goal: state.goal, task, attempt }, parent,
      taskSummary: "Committed " + name, decisions: [], checks: [{ input: name, result: "Exact content matched" }],
      nextStep: m.seq === 1 ? "Write src/step1d-m2.txt" : nextStep,
      artifacts: [{ name, bytes, digest: hash(bytes) }]
    });
    const { attemptId, epoch, seq, headSha } = m;
    const position = { attemptId, epoch, seq, headSha, revision: snapshot.revision };
    loss.milestones = seq;
    if (seq === 1) { parent = position; return; }
    check(seq === 2 && parent && parent.attemptId === attemptId);
    check(state.goal.goalId === goal.goalId && task.repoId === "lab/owner" && task.baseCommit === baseCommit &&
      task.writeScope.join() === "src");
    expected = { ...position, parent, goalId: state.goal.goalId, taskId: task.taskId, repoId: task.repoId,
      baseCommit: task.baseCommit, writeScope: task.writeScope, anchorDomain: "lab-anchor",
      producer: { peerId: worker.peer, domain: "lab-producer" }, receiver: { peerId: op.peer, domain: "lab-operator" } };
    // Pin the authenticated assignment separately before receiving any replica bytes.
    await writeFile(pinsFile, JSON.stringify({ ...expected, producerHash: hash(worker.key), receiverHash: hash(op.key) }),
      { mode: 0o600, flag: "wx" });
    phase = "portable_transfer";
    const wire = JSON.stringify(snapshot);
    check(!wire.includes(attempt.leaseId));
    const { digest } = await rpc.uploadBlob({ goalId: goal.goalId, taskId: goal.taskId, bytes: Buffer.from(wire) });
    const copy = await operator.downloadBlob({ goalId: goal.goalId, digest, maxBytes: 1024 * 1024 });
    check(hash(copy) === digest);
    await writeFile(join(store, "m2.json"), copy, { flag: "wx" });
    replica.transfer = "signed-mesh-blob";
  }

  phase = "owner_checkpoints";
  // Bound polling by shutting down only this lab's producer socket on timeout.
  const deadline = setTimeout(() => { loss.timedOut = true; void stop(worker.child); }, 15000);
  try {
    const produced = await runS3Worker({ ...opts(worker), mode: "producer", exitAfterMilestones: 2,
      onMilestone: capture });
    check(!loss.timedOut && produced.ok && produced.epoch === 1 && produced.goalId === goal.goalId &&
      produced.taskId === goal.taskId && loss.milestones === 2 && expected);
  } finally { clearTimeout(deadline); }
  phase = "creator_loss";
  const victims = [worker.child, server];
  for (const child of victims) check(children.has(child) && child.kill("SIGKILL"));
  await Promise.all(victims.map(child => child.done));
  check(victims.every(child => child.signalCode === "SIGKILL"));
  loss.creatorKilled = true;
  let accepted, survivingRouter;
  phase = "standby_resume";
  try {
    const result = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, "step1d-chaos.mjs"), "s3-worker",
      "--node-dir", verifier.nodeDir, "--identity-dir", verifier.identityDir, "--anchor-peer", host.peer,
      "--anchor-key", host.key, "--repo-dir", standbyDir, "--work-dir", join(root, "resumer"), "--mode", "resumer"
    ], { ...options(), signal: abort.signal, timeout: 50000 }).catch(error => error);
    if (result.killed) loss.timedOut = true;
    for (const line of result.stdout.trim().split("\n").filter(Boolean)) {
      const row = JSON.parse(line);
      check(row.goalId === goal.goalId && row.taskId === goal.taskId && row.epoch === 2);
      if (row.event === "milestone_restored") loss.restored = expected.headSha.slice(0, 12) === row.commit;
      if (row.event === "attempt_completed") loss.completed = true;
    }
    check(!(result instanceof Error));
    check(loss.restored && loss.completed);
    phase = "owner_acceptance";
    accepted = await cockpit;
    check(accepted?.ok && accepted.epoch === 2 && accepted.acceptedRef && accepted.acceptedHeadSha);
    loss.acceptedEpoch = accepted.epoch;
  } finally {
    const rows = await attachments();
    survivingRouter = rows[0][0];
    loss.survivingRouter = children.has(relay) && survivors.every(p => children.has(p.child)) &&
      rows.every(row => row.length === 1 && row[0] === rows[0][0] && routers.includes(row[0]));
  }
  check(loss.survivingRouter);
  phase = "accepted_goal_read";
  const state = await readGoal();
  const task = state.tasks.find(t => t.taskId === goal.taskId);
  check(state.goal.goalId === goal.goalId && state.goal.status === "completed" &&
    task?.acceptedRef === accepted.acceptedRef && task.acceptedHeadSha === accepted.acceptedHeadSha);
  loss.anchorSurvived = true;
  loss.acceptedGoalReadable = true;
  loss.ok = true;

  // The same authenticated route cannot replace the sole authority for confirmed progress.
  phase = "anchor_loss";
  const gap = report.anchorLoss = { expectedAvailabilityGap: true, observed: false };
  await anchor.close();
  anchor = undefined;
  await stop(restarted.child);
  check([...victims, restarted.child].every(child => !children.has(child)));
  phase = "anchor_unavailable_read";
  try {
    await readGoal();
    gap.confirmedGoalReadable = true;
  } catch (error) {
    if (!(error instanceof MeshError)) throw error;
    gap.code = error.code;
    gap.status = error.status;
    if (error.code !== "UNREACHABLE" &&
        !(error.code === "HTTP_ERROR" && [502, 503, 504].includes(error.status))) throw error;
    gap.confirmedGoalReadable = false;
  }
  check(gap.confirmedGoalReadable === false);
  phase = "survivor_attachment";
  const attached = (await query(op.nodeDir, "/debug/mesh-info"))?.attached_routers;
  gap.routerAttached = children.has(relay) && children.has(op.child) &&
    attached?.length === 1 && attached[0] === survivingRouter;
  check(gap.routerAttached);
  gap.observed = true;

  phase = "portable_m2_restore";
  expected = undefined;
  parent = null;
  for (const dir of [repoDir, standbyDir, join(root, "work"), join(root, "resumer"),
    worker.nodeDir, worker.identityDir, host.nodeDir, host.identityDir]) {
    await rm(dir, { recursive: true });
  }
  replica.sourceReposRemoved = true;
  const { producerHash, receiverHash, ...pins } = JSON.parse(await readFile(pinsFile, "utf8"));
  const identity = await InstallationIdentity.open(op.identityDir);
  const checkpoint = JSON.parse(await readFile(join(store, "m2.json"), "utf8"));
  const producerKey = checkpoint?.manifest?.producer?.publicKey;
  check(typeof producerKey === "string" && producerKey.length > 0);
  check(hash(producerKey) === producerHash && hash(identity.publicKey) === receiverHash);
  expected = { ...pins, producer: { ...pins.producer, publicKey: producerKey },
    receiver: { ...pins.receiver, publicKey: identity.publicKey } };
  replica.pinsReloaded = true;
  const restored = await restorePortableCheckpoint({ expected, dataDir: join(store, "restore"), identity, checkpoint });
  const { cwd, manifest, artifacts, receipt } = restored;
  const git = (...args) => run("/usr/bin/git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args]);
  check(await git("rev-parse", "HEAD") === expected.headSha);
  check(await git("rev-parse", "HEAD^") === expected.parent.headSha);
  check(await git("show", expected.baseCommit + ":src/step2d-target.txt") === "INIT");
  for (const n of [1, 2]) check(await readFile(join(cwd, "src", "step1d-m" + n + ".txt"), "utf8") ===
    "Step 1D milestone " + n + "\n");
  check(manifest.goal.objective === "Step 1D failover chaos verification" && manifest.taskId === expected.taskId &&
    manifest.taskSummary === "Committed step1d-m2.txt" && manifest.nextStep === nextStep);
  const digest = hash(Buffer.from("Step 1D milestone 2\n"));
  check(manifest.artifacts?.length === 1 && artifacts?.length === 1);
  check(manifest.artifacts[0]?.digest === digest && typeof artifacts[0]?.path === "string" && artifacts[0].path.length > 0);
  check(hash(await readFile(artifacts[0].path)) === digest);
  check(verifyCheckpointReceipt(receipt, expected).revision === expected.revision);
  check(!("leaseToken" in restored) && !("leaseId" in manifest) && !await git("for-each-ref", "refs/agentmesh/accepted"));
  Object.assign(replica, { restoredMilestone: 2, receiptVerified: true, executionAuthority: false });
}

async function midRunCase({ op, worker, verifier, host, server, relay, node, repoDir, data, report }) {
  phase = "mid_run_plan";
  const { baseCommit } = await initStep2dRepo({ repoDir });
  const goalId = randomUUID(), taskId = randomUUID(), repoId = "lab/mid-run", writeScope = ["src"];
  const pin = (p, domain) => ({ peerId: p.peer, publicKey: p.key, domain });
  const offline = new Set();
  const config = {
    dataDir: join(op.identityDir, "replica"),
    anchor: pin(host, "lab-anchor"), producer: pin(worker, "lab-producer"),
    receiver: pin(op, "lab-operator"), successor: pin(verifier, "lab-successor"),
    goalId, taskId, repoId, baseCommit, writeScope,
    voters: [host, op, verifier].map((p, i) => ({ domain: "v" + (i + 1), dir: join(p.identityDir, "voter") })),
    available: domain => !offline.has(domain)
  };
  const client = new AgentMeshClient({ dataDir: op.nodeDir });
  await client.refresh();
  const receiverIdentity = await InstallationIdentity.open(op.identityDir);
  const operator = new AnchorRpcClient({ client, identity: receiverIdentity, anchorPeerId: host.peer,
    anchorPublicKey: host.key, serviceName: "anchor", credentialMode: "stock-v04" });
  for (const p of [worker, verifier]) {
    await operator.registerWorker({ peerId: p.peer, publicKey: p.key, manifest: { peerId: p.peer,
      os: process.platform, arch: process.arch, providers: [], repositories: [repoId], tools: ["git"], load: { active: 0, max: 1 }, updatedAt: Date.now() } });
  }
  const admitted = (await operator.listWorkers()).workers.find(w => w.peerId === verifier.peer);
  check(admitted?.fresh && admitted.publicKey === verifier.key);
  const guardrails = { maxAttempts: 3, allowedEffectClasses: ["A"], leaseTtlMs: 30000, leaseGraceMs: 1000 };
  const submitted = await operator.submitGoal({ goalId, repoId, baseCommit, guardrails,
    objective: "Step 1D failover chaos verification", acceptanceCriteria: ["Synthetic checks pass"] });
  check(submitted.goalId === goalId);
  await operator.planTasks({ goalId, tasks: [{ taskId, effectClass: "A", requirements: {}, dependsOn: [], writeScope }] });

  const planned = await operator.getGoalState({ goalId });
  check(planned.tasks.length === 1 && planned.tasks[0].taskId === taskId && planned.tasks[0].effectClass === "A" &&
    planned.goal.guardrails.allowedEffectClasses.join() === "A");
  const handoff = await ClassAHandoff.provision(config);
  await handoff.manage(anchor);
  const routers = await until(relay, async () => {
    const rows = await Promise.all([op, verifier].map(async p =>
      (await query(p.nodeDir, "/debug/mesh-info"))?.attached_routers ?? []));
    return new Set(rows[0]).size === 2 && rows[0].every(id => rows[1].includes(id)) && rows[0];
  });
  phase = "mid_run_replication";
  const replication = handoff.replication({ operator, receiverIdentity, identity: await InstallationIdentity.open(worker.identityDir),
    async context({ cwd, task }) {
      const seq = task.latestMilestone.seq;
      const name = "step1d-m" + seq + ".txt";
      const bytes = await readFile(join(cwd, "src", name));
      check(bytes.toString() === "Step 1D milestone " + seq + "\n");
      return { taskSummary: "Committed " + name, decisions: [], checks: [{ input: name, result: "Matched" }],
        nextStep: "Write src/step1d-m" + (seq + 1) + ".txt",
        artifacts: [{ name, bytes, digest: createHash("sha256").update(bytes).digest("hex") }] };
    }
  });
  let previous;
  const timer = setTimeout(() => { report.timedOut = true; void stop(worker.child); }, 20000);
  try {
    const produced = await runS3Worker({ nodeDir: worker.nodeDir, identityDir: worker.identityDir,
      anchorPeer: host.peer, anchorKey: host.key, repoDir, workDir: join(root, "work"),
      mode: "producer", exitAfterMilestones: 2, replication, log() {},
      async onMilestone({ milestone }) {
        const receipt = await handoff.latest();
        check(receipt?.seq === (previous?.seq ?? 0) + 1 && receipt.seq === milestone.seq &&
          receipt.epoch === 1 && receipt.headSha === milestone.headSha && receipt.taskId === taskId &&
          (previous ? receipt.parent?.revision === previous.revision : receipt.parent === null));
        previous = receipt;
        report.replicated = receipt.seq;
      } });
    check(!report.timedOut && produced.ok && produced.goalId === goalId && previous?.seq === 2);
  } finally { clearTimeout(timer); }

  phase = "mid_run_loss";
  const victims = [server, worker.child, node];
  for (const child of victims) check(children.has(child) && child.kill("SIGKILL"));
  await Promise.all([anchor.close(), ...victims.map(child => child.done)]);
  anchor = undefined;
  check(victims.every(child => child.signalCode === "SIGKILL"));
  await rm(config.voters[0].dir, { recursive: true });
  for (const dir of [data, repoDir, join(root, "work"), worker.nodeDir, worker.identityDir, host.nodeDir, host.identityDir]) {
    await rm(dir, { recursive: true, force: true });
  }
  offline.add(config.voters[0].domain);
  previous = undefined;
  report.replication = "signed-mesh-blob";
  report.originalStoresRemoved = true;
  report.voterRemoved = true;

  phase = "mid_run_reopen";
  const survivor = await ClassAHandoff.open(config);
  const receipt = await survivor.latest();
  check(receipt?.seq === 2 && receipt.parent?.seq === 1 && receipt.epoch === 1 && receipt.taskId === taskId);
  const { leaseExpiresAt, graceUntil } = await survivor.deadline();
  check(graceUntil >= leaseExpiresAt && graceUntil - Date.now() <= 35000);
  phase = "mid_run_live_lease";
  const identity = await InstallationIdentity.open(verifier.identityDir);
  const continuation = { revision: receipt.revision, epoch: receipt.epoch, identity,
    workDir: join(root, "verifier-continuation") };
  let earlyCalls = 0;
  function unexpected() { earlyCalls++; check(false); }
  check(Date.now() < leaseExpiresAt);
  try {
    await survivor.continueOnce({ ...continuation, ready: unexpected, run: unexpected });
  } catch (error) {
    if (!(error instanceof MeshError) || error.code !== "UNREADY" || error.status !== 503) throw error;
    check(earlyCalls === 0);
    report.liveLeaseDenied = true;
  }
  check(report.liveLeaseDenied && earlyCalls === 0);
  phase = "mid_run_grace";
  await sleep(Math.max(0, graceUntil - Date.now()), undefined, { signal: abort.signal });
  check(Date.now() >= graceUntil);
  phase = "mid_run_continue";
  async function ready() {
    let common;
    for (const [p, other] of [[op, verifier], [verifier, op]]) {
      check(children.has(p.child) && children.has(relay) && await query(p.nodeDir, "/readyz"));
      check((await query(p.nodeDir, "/mesh/identity"))?.peer_id === p.peer);
      const attached = (await query(p.nodeDir, "/debug/mesh-info"))?.attached_routers;
      check(attached?.length === 1 && routers.includes(attached[0]));
      common ??= attached[0];
      check(common === attached[0]);
      const evidence = await query(p.nodeDir, "/mesh/peer/" + other.peer + "/evidence");
      check(evidence?.peer_id === other.peer);
    }
    report.sharedRouter = Boolean(common);
    report.mutualPeerEvidence = true;
    const { os, arch, load, repositories, tools } = admitted.manifest;
    const eligible = identity.publicKey === admitted.publicKey && admitted.peerId === config.successor.peerId &&
      Date.now() - admitted.lastHeartbeatAt < 120000 && os === process.platform && arch === process.arch &&
      repositories.includes(repoId) && tools.includes("git") && load.active < load.max && writeScope.join() === "src" && (await run("/usr/bin/git", ["--version"])).startsWith("git version ");
    return { network: Boolean(common), eligible, pendingEffects: planned.tasks.some(task => task.effectClass !== "A") };
  }
  const git = (cwd, ...args) => run("/usr/bin/git", ["-C", cwd, "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "user.name=Lab",
    "-c", "user.email=lab@example.invalid", ...args]);
  const request = { ...continuation, ready,
    async run({ cwd, manifest, epoch }) {
      check(++report.continuations === 1 && epoch === 2 && manifest.taskId === taskId &&
        manifest.nextStep === "Write src/step1d-m3.txt" && manifest.writeScope.join() === "src");
      check(await git(cwd, "rev-parse", "HEAD") === receipt.headSha);
      check(await readFile(join(cwd, "src/step1d-m2.txt"), "utf8") === "Step 1D milestone 2\n");
      report.restoredMilestone = manifest.seq;
      const path = "src/step1d-m3.txt";
      await writeFile(join(cwd, path), "Step 1D milestone 3\n", { flag: "wx" });
      await git(cwd, "add", "--", path);
      await git(cwd, "commit", "-m", "Isolated Class A continuation");
      check(await git(cwd, "diff", "--name-only", receipt.headSha, "HEAD") === path);
    }
  };
  const result = await survivor.continueOnce(request);
  report.epoch = result.epoch;
  check(result.revision === receipt.revision && await git(result.cwd, "rev-parse", "HEAD^") === receipt.headSha);
  report.m3Committed = await git(result.cwd, "rev-parse", "HEAD") === result.headSha &&
    await git(result.cwd, "show", "HEAD:src/step1d-m3.txt") === "Step 1D milestone 3";
  report.accepted = Boolean(await git(result.cwd, "for-each-ref", "refs/agentmesh/accepted"));
  phase = "mid_run_stale";
  const reopened = await ClassAHandoff.open(config);
  try { await reopened.continueOnce(request); }
  catch (error) {
    if (!(error instanceof MeshError) || error.code !== "EPOCH_FENCED" || error.status !== 409) throw error;
    report.staleDenied = true;
  }
  check(report.staleDenied && report.continuations === 1);
}

async function cleanup() {
  await Promise.all([...children].map(stop));
  await anchor?.close();
  anchor = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  check(children.size === 0);
}

process.umask(0o077);
try {
  await lab(process.argv[2], report);
  phase = "between_labs_cleanup";
  await cleanup();
  phase = "mid_run_setup";
  report.midRun = { joined: 0, ready: 0, continuations: 0, domains: "simulated", physicalProtection: "unproved",
    voters: "three local directories", decisionTransport: "local filesystem" };
  await lab(process.argv[2], report.midRun, true);
  phase = "mid_run_continuation";
  check(report.midRun?.restoredMilestone === 2 && report.midRun.epoch === 2 &&
    report.midRun.continuations === 1 && report.midRun.m3Committed && !report.midRun.accepted);
  report.ok = true;
} catch (error) {
  report.failedAt = phase;
  if (["UNREADY", "UNREACHABLE", "FORBIDDEN", "INVALID_RESPONSE", "EPOCH_FENCED"].includes(error.code)) report.code = error.code;
} finally {
  try {
    await cleanup();
    report.cleaned = true;
  } catch { report.cleaned = false; }
  report.ok &&= report.cleaned && !abort.signal.aborted;
  if (!report.ok) process.exitCode = 1;
  console.log(JSON.stringify(report));
}
