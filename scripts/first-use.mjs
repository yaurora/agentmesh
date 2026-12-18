#!/usr/bin/env node
// Darwin arm64, local only. node scripts/first-use.mjs /absolute/path/to/runtime.tgz
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { AgentMeshClient, AnchorRpcClient, InstallationIdentity, startAnchorServer } from "../packages/mesh-core/dist/src/index.js";
import { generateAnchorNodeConfig } from "../packages/mesh-anchor/dist/src/config.js";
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

async function lab(archive) {
  check(process.platform === "darwin" && process.arch === "arm64" && isAbsolute(archive));
  const bytes = await readFile(archive);
  check(createHash("sha256").update(bytes).digest("hex") === sha);
  root = await mkdtemp("/tmp/am-lab-");
  await writeFile(join(root, "runtime.tgz"), bytes);
  await run("/usr/bin/tar", ["-xzf", "runtime.tgz", "agentmesh-one", "agentmesh-node"]);
  const one = join(root, "agentmesh-one"), node = join(root, "agentmesh-node");
  for (const bin of [one, node]) check((await run(bin, ["--version"])).endsWith(" version v0.4.0"));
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
    const token = join(root, "join");
    const minted = await run(one, ["token", "create", "--data-dir", data, "--server", url,
      "--max-usages", "1", "--ttl-hours", "1"]);
    const secret = minted.match(/^Token:\s+(\S+)$/m)?.[1];
    check(secret);
    await writeFile(token, secret, { mode: 0o600, flag: "wx" });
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
  const { baseCommit } = await initStep2dRepo({ repoDir });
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
}

process.umask(0o077);
try {
  await lab(process.argv[2]);
  report.ok = true;
} catch (error) {
  report.failedAt = phase;
  if (["UNREADY", "UNREACHABLE", "FORBIDDEN", "INVALID_RESPONSE", "EPOCH_FENCED"].includes(error.code)) report.code = error.code;
} finally {
  try {
    await Promise.all([...children].map(stop));
    await anchor?.close();
    if (root) await rm(root, { recursive: true, force: true });
    report.cleaned = children.size === 0;
  } catch { report.cleaned = false; }
  report.ok &&= report.cleaned && !abort.signal.aborted;
  if (!report.ok) process.exitCode = 1;
  console.log(JSON.stringify(report));
}
