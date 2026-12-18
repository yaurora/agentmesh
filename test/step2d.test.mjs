import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, parse } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { DeliveryAnchor, AgentMeshClient, AnchorRpcClient, InstallationIdentity, startAnchorServer } from "../packages/mesh-core/dist/src/index.js";
import { startNode } from "../packages/mesh-core/dist/test/seam.js";
import { runIdentity } from "../scripts/step1d-chaos.mjs";
import { initStep2dRepo, runV1Verify19, runStep2dScenario, runStep2dWorker, runStep2dVerifier,
  runStep2dCheck, runPackageAndVerify, runPreflight, isStockV04 } from "../scripts/step2d-chaos.mjs";
const exec = promisify(execFile);
const cli = (...args) => exec(process.execPath, ["scripts/step2d-chaos.mjs", ...args]);
const repoId = "example.org/team/step2d";
const secret = /CANARY|BEGIN |privateKey|bridge\.token|api-token|join-token|admin-token|Bearer |objective|chaos verification|verification chaos|Step 2D autonomous|https?:\/\//i;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function temp(t, close) {
  const root = await mkdtemp(join(tmpdir(), "step2d-CANARY-"));
  t.after(async () => {
    try { await close?.(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return root;
}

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
  return { root, dataDir, nodeFor, rpc, token, ...operator };
}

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


test("stock preflight requires exactly v0.4.0 and sanitizes version output", async t => {
  const binDir = await temp(t);
  for (const name of ["agentmesh-node", "agentmesh-one", "node", "paseo", "cloudflared", "git"]) {
    await writeFile(join(binDir, name), "#!/bin/sh\necho 'v0.4.0 CANARY'\n", { mode: 0o700 });
  }
  assert.ok((await runPreflight({ binDir })).ok);
  for (const version of ["v0.4.1", "v0.4.0-dirty", "v0.4.0+CANARY", "devel v0.4.0"]) {
    assert.equal(isStockV04(version), false);
  }
  await writeFile(join(binDir, "agentmesh-one"), "#!/bin/sh\necho v0.4.0+CANARY\n");
  assert.equal((await runPreflight({ binDir })).ok, false);
  const report = await runPreflight({ binDir, allowDev: true });
  assert.ok(report.ok && !report.checks[1].stockV04);
  assert.doesNotMatch(JSON.stringify(report), secret);
});

test("V1 lists 19 tools, registers both workers, strips forged headers and rejects wrong pins", async t => {
  const f = await fixture(t);
  const a = await f.nodeFor("a"), b = await f.nodeFor("b");
  const report = await runV1Verify19({ ...f.options, workerA: a.pin, workerB: b.pin });
  assert.ok(report.ok, JSON.stringify(report));
  assert.equal(report.toolCount, 19);
  assert.equal(report.workersCount, 2);
  assert.equal(report.freshWorkers, 2);
  assert.equal(report.transportPath, "unknown");
  for (const op of ["caller_header_stripped", "spoof_rejected"]) {
    assert.ok(report.checks.some(row => row.operation === op && row.ok));
  }
  assert.deepEqual(f.headers.slice(2, 4), ["anchor", "anchor"]);
  assert.match(f.headers[4], /^[a-f0-9-]{36}$/);
  assert.equal(f.headers[4], f.headers[5]);
  assert.equal((await runV1Verify19({ ...f.options, anchorKey: a.pin.split("=")[1] })).ok, false);
  assert.doesNotMatch(JSON.stringify(report), secret);
  assert.ok(!JSON.stringify(report).includes(f.options.anchorKey));
});

for (const [scenario, failures, rounds] of [
  ["v2", 1, 2], ["v3", 0, 1], ["v4", 2, 3], ["v5", 0, 2], ["v6-prefer", 0, 1], ["v6-strict", 0, 1],
]) test(scenario + " · real worker, candidate bundle, verification and operator transitions", async t => {
  const f = await fixture(t);
  const a = await f.nodeFor("a"), b = await f.nodeFor("b");
  const repoDir = join(f.root, "repo"), workDir = join(f.root, "work");
  const { baseCommit } = await initStep2dRepo({ repoDir });
  const anchorGitDir = join(f.dataDir, "git", digest(repoId) + ".git");
  const submitted = Promise.withResolvers();
  const logs = [];
  const log = row => {
    logs.push(row);
    if (row.event === "goal_submitted") submitted.resolve(row.goalId);
  };
  const single = scenario.startsWith("v6");
  if (single) assert.ok((await runV1Verify19({ ...f.options, workerB: b.pin })).ok);
  const opts = { pollMs: 40, timeoutMs: 15000, log };
  const scenarioRun = runStep2dScenario({ ...f.options, ...opts, workerA: a.pin, workerB: b.pin,
    scenario, repoId, baseCommit, anchorGitDir, strictHoldMs: 500 });
  const goalId = await Promise.race([submitted.promise, scenarioRun]);
  const runner = { ...opts, repoDir, workDir, heartbeatMs: 1000 };
  const verifier = { ...(single ? a : b).options, ...runner, maxVerdicts: rounds };
  async function verify() {
    if (scenario === "v6-strict") {
      const client = new AgentMeshClient({ dataDir: a.options.nodeDir });
      await client.refresh();
      const rpc = new AnchorRpcClient({ client, identity: await InstallationIdentity.open(a.options.identityDir),
        anchorPeerId: "anchor", anchorPublicKey: f.options.anchorKey });
      await t.waitFor(async () => assert.equal((await f.rpc.getGoalState({ goalId })).tasks[0].state, "verifying"));
      assert.equal((await rpc.claimVerification()).task, null);
      return;
    }
    if (scenario === "v3") {
      const heartbeat = t.mock.method(AnchorRpcClient.prototype, "workerHeartbeat");
      const original = DeliveryAnchor.prototype.tickWatchdog;
      let expire = false;
      t.mock.method(DeliveryAnchor.prototype, "tickWatchdog", function () {
        return original.call(this, Date.now() + (expire ? 36000 : 0));
      });
      const zombie = await runStep2dVerifier({ ...verifier, mode: "zombie-fence", heartbeatMs: 400,
        log(row) {
          log(row);
          // The claim precedes bundle download. Fence only after the zombie is waiting for abort.
          if (row.event === "verification_running") expire = true;
        } });
      expire = false;
      assert.equal(zombie.stopped, "epoch_fenced");
      const stale = heartbeat.mock.calls.findLast(call => call.arguments[0].attempts.length);
      await assert.rejects(stale.result, { status: 409, code: "EPOCH_FENCED" });
    }
    return runStep2dVerifier(verifier);
  }
  const [report, worker, verified] = await Promise.all([scenarioRun,
    runStep2dWorker({ ...a.options, ...runner, failRounds: failures, maxCompletions: rounds }), verify()]);
  assert.ok(report.ok);
  assert.equal(worker.completions, rounds);
  const { goal, tasks: [task], attempts, verdicts, escalations } = await f.rpc.getGoalState({ goalId });
  assert.deepEqual(await readdir(workDir), []);
  assert.equal(await readFile(join(repoDir, "src/step2d-target.txt"), "utf8"), "INIT\n");
  const output = JSON.stringify({ logs, report, worker, verified });
  assert.doesNotMatch(output, secret);
  for (const value of [f.token, f.options.anchorKey, a.pin.slice(2), b.pin.slice(2), repoDir]) assert.ok(!output.includes(value));
  if (scenario === "v6-strict") {
    assert.ok(report.heldVerifying && report.canceled);
    assert.equal(goal.status, "canceled");
    assert.equal(verdicts.length, 0);
    return;
  }
  assert.equal(goal.status, "completed");
  assert.equal(task.acceptedHeadSha, verdicts.at(-1).candidateHeadSha);
  assert.equal(report.acceptedRef, "refs/agentmesh/accepted/" + goalId + "/" + task.taskId);
  assert.equal(verified.verdicts, rounds);
  assert.deepEqual(verdicts.map(v => v.passed), Array.from({ length: rounds }, (_, i) => i >= failures));
  assert.ok(verdicts.every(v => v.verifierPeerId === (single ? "a" : "b") &&
    v.independence === (single ? "same_peer_fresh_worktree" : "different_peer")));
  if (scenario === "v2") assert.ok(report.evidenceRead && report.repairRound === 1);
  if (scenario === "v3") {
    const claims = attempts.filter(row => row.role === "verification");
    assert.deepEqual(claims.map(row => row.status), ["lease_expired", "completed"]);
    assert.equal(claims[1].epoch, claims[0].epoch + 1);
    assert.equal(report.epoch, claims[1].epoch);
    assert.ok(logs.some(row => row.event === "verification_fenced"));
  }
  if (scenario === "v4") {
    assert.equal(task.repairRound, 2);
    assert.equal(goal.guardrails.maxRepairRounds, 2);
    assert.equal(escalations[0].kind, "budget_exhausted");
    assert.equal(escalations[0].resolution.decision, "retry");
    assert.equal(escalations[0].resolution.note, "Apply FIXED target");
  }
  if (scenario === "v5") {
    assert.deepEqual(escalations.map(e => e.resolution.decision), ["request_changes", "accept"]);
    assert.notEqual(verdicts[0].candidateHeadSha, verdicts[1].candidateHeadSha);
    assert.equal(escalations[1].resolution.approvedHeadSha, task.acceptedHeadSha);
  }
});


test("Verifier refuses modified check.mjs and non-allowlisted argv without executing payloads", async t => {
  const cwd = await temp(t);
  const { baseCommit } = await initStep2dRepo({ repoDir: cwd });
  const run = argv => runStep2dCheck({ cwd, baseCommit, argv });
  assert.deepEqual(await run(["node", "check.mjs", "INIT"]), { exitCode: 0, summary: "STEP2D PASS" });
  assert.deepEqual(await run(["node", "check.mjs"]), { exitCode: 1, summary: "STEP2D FAIL" });
  const attack = 'require("node:fs").writeFileSync("CANARY","executed")';
  for (const argv of [["sh", "-c", "touch CANARY"], ["node", "-e", attack], ["touch", "CANARY"],
    ["node", "check.mjs", "FIXED", "extra"], ["node", "check.mjs", "bad;"]]) {
    await assert.rejects(run(argv));
  }
  await assert.rejects(lstat(join(cwd, "CANARY")), { code: "ENOENT" });
  await writeFile(join(cwd, "check.mjs"), 'import {writeFileSync} from "node:fs"; writeFileSync("CANARY","executed");');
  const git = (...args) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.sshCommand=false", "-c", "credential.helper=", "-c", "commit.gpgSign=false",
    "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", ...args], { cwd, env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "",
      GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
    } });
  await git("commit", "-am", "Tampered candidate");
  assert.equal((await git("status", "--porcelain")).stdout, "");
  await assert.rejects(run(["node", "check.mjs"]));
  await assert.rejects(lstat(join(cwd, "CANARY")), { code: "ENOENT" });
});

test("CLI rejects invalid identifiers and symlink overlap before network or Git and prints only a fixed error", async t => {
  const f = await fixture(t);
  const before = f.node.requests.length;
  const repoDir = join(f.root, "repo");
  await mkdir(repoDir);
  const alias = join(f.root, "alias");
  await symlink(repoDir, alias);
  const common = ["--node-dir", f.options.nodeDir, "--identity-dir", f.options.identityDir,
    "--anchor-peer", "anchor", "--anchor-key", f.options.anchorKey];
  const pin = (await f.nodeFor("a")).pin;
  const flags = ["run-scenario", ...common, "--worker-a", pin, "--scenario", "v6-prefer"];
  for (const args of [
    ["v1-verify-19", ...common, "--worker-a", "https://CANARY.trycloudflare.com"],
    [...flags, "--base-commit", "a".repeat(40), "--repo-id", "../CANARY"],
    [...flags, "--base-commit", "CANARY", "--repo-id", repoId],
    ["worker", ...common, "--repo-dir", repoDir, "--work-dir", join(alias, "nested")],
    ["verifier", ...common, "--repo-dir", repoDir, "--mode", "CANARY"],
    ["init-repo", "--repo-dir", "CANARY"],
  ]) {
    await assert.rejects(cli(...args), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stderr, "");
      assert.deepEqual(JSON.parse(error.stdout), { ok: false, error: "CHECK_ARGUMENTS_OR_VERIFICATION" });
      return true;
    });
  }
  assert.equal(f.node.requests.length, before);
  assert.deepEqual(await readdir(repoDir), []);
  await assert.rejects(initStep2dRepo({ repoDir: process.cwd() }));
});

test("V7 packages, installs and dry-packs in isolation; live artifact stays untouched", async t => {
  const before = await snapshot("dist/paseo");
  const root = await temp(t);
  const live = join(process.cwd(), "dist/paseo");
  const alias = join(root, "alias");
  await symlink(live, alias);
  for (const stageDir of [live, join(live, "child"), join(process.cwd(), "dist"), join(alias, "child"), root]) {
    await assert.rejects(runPackageAndVerify({ stageDir }));
  }
  const result = await runPackageAndVerify();
  assert.ok(result.ok && result.dryRunPackOk);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.equal(result.installationVerified, undefined);
  assert.deepEqual(await snapshot("dist/paseo"), before);
});

test("all Step 2D directory inputs reject protected roots, ancestors, aliases and mixed traversal", async t => {
  const f = await fixture(t);
  const project = process.cwd();
  const child = join(project, "scripts");
  const personal = join(homedir(), ".paseo");
  const alias = join(f.root, "project-link");
  const childAlias = join(f.root, "scripts-link");
  const personalAlias = join(f.root, "personal-link");
  await symlink(project, alias);
  await symlink(child, childAlias);
  await symlink(personal, personalAlias);
  const repoDir = join(f.root, "synthetic");
  const { baseCommit } = await initStep2dRepo({ repoDir });
  const workerA = (await f.nodeFor("a")).pin;
  const scenario = { ...f.options, scenario: "v6-prefer", repoId, baseCommit, workerA };
  const requests = f.node.requests.length;
  const inventory = async () => ({
    root: await readdir(project), scripts: await readdir(child),
    worktrees: (await exec("git", ["worktree", "list", "--porcelain"])).stdout,
    synthetic: await snapshot(repoDir),
  });
  const before = await inventory();
  const since = new Date().toISOString();
  const blocked = [
    project, child, dirname(project), parse(project).root, alias, childAlias, join(alias, "missing"),
    personal, personalAlias, join(f.root, "safe\\..\\escape"), f.root + "/safe\\../escape",
  ];
  for (const path of blocked) {
    for (const attempt of [
      () => initStep2dRepo({ repoDir: path }),
      () => runStep2dWorker({ ...f.options, repoDir: path }),
      () => runStep2dVerifier({ ...f.options, repoDir, workDir: path }),
      () => runV1Verify19({ ...f.options, identityDir: path }),
      () => runV1Verify19({ ...f.options, nodeDir: path }),
      () => runStep2dScenario({ ...scenario, anchorGitDir: path }),
      () => runPackageAndVerify({ stageDir: path }),
      () => runPackageAndVerify({ paseoHome: path, since }),
    ]) await assert.rejects(attempt, /^Error: Step 2D verification failed$/);
  }
  assert.equal(f.node.requests.length, requests);
  assert.deepEqual(await inventory(), before);
});

test("V7 temporary stage survives verification, strips inherited environment and is removed on success or failure", async t => {
  const root = await realpath(await temp(t));
  const home = join(root, "isolated-home");
  const scratch = join(root, "scratch");
  await mkdir(home);
  await mkdir(scratch);
  const installed = join(root, "installed");
  const { revision, version, sha256 } = await runPackageAndVerify({ stageDir: installed });
  const message = "agentmesh-build " + JSON.stringify({ revision, version, sha256 });
  const since = new Date().toISOString();
  const fake = [
    "#!" + process.execPath,
    'const { isAbsolute, delimiter } = require("node:path");',
    'const args = process.argv.slice(2);',
    'if (Object.keys(process.env).some(k => /^(node_options|npm_|.*token)/i.test(k))) process.exit(2);',
    'if (!process.env.PATH.split(delimiter).every(isAbsolute)) process.exit(3);',
    'if (args.at(-3) !== "--home" || args.at(-2) !== ' + JSON.stringify(home) + ' || args.at(-1) !== "--json") process.exit(4);',
    'const replies = ' + JSON.stringify({
      status: { daemonVersion: "test" },
      ls: [{ id: "agentmesh", status: "running", path: installed }],
      logs: [{ timestamp: since, message }],
    }) + ';',
    'console.log(JSON.stringify(replies[args[1]]));',
  ].join("\n");
  await writeFile(join(root, "paseo"), fake, { mode: 0o700 });
  const env = { ...process.env, TMPDIR: scratch, NODE_OPTIONS: "--no-warnings",
    npm_config_step2d: "CANARY", STEP2D_TOKEN: "CANARY",
    PATH: [root, ".", "", "./node_modules/.bin", process.env.PATH].join(delimiter) };
  const run = timestamp => exec(process.execPath, ["scripts/step2d-chaos.mjs", "package-and-verify",
    "--paseo-home", home, "--since", timestamp], { env });
  const { stdout, stderr } = await run(since);
  assert.doesNotMatch(stdout + stderr, secret);
  assert.equal(JSON.parse(stdout).installationVerified, true);
  const stages = async () => (await readdir(scratch)).filter(name => name.startsWith("step2d-package-"));
  assert.deepEqual(await stages(), []);
  await assert.rejects(run("2099-01-01T00:00:00Z"), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr, "");
    assert.deepEqual(JSON.parse(error.stdout), { ok: false, error: "CHECK_ARGUMENTS_OR_VERIFICATION" });
    return true;
  });
  assert.deepEqual(await stages(), []);
});
