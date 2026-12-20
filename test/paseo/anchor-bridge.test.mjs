import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { AgentMeshClient, AnchorRpcClient, AnchorVerifierClient, AnchorWorkerClient, startAnchorServer, TaskCoordinator } from "@agentmesh/core";
import { execCommand } from "@getpaseo/plugin/server";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

const repoId = "example.org/org/repo";
const objective = "SECRET CANARY OBJECTIVE PATH /tmp/private-prompt";
const identity = host => host.rpc("mesh.anchor.identity");
const events = "mesh.anchor.events";
const route = "/mesh/anchor/mcp/anchor";
const blockedNames = ["sh.", "cmd.cmd", "powershell.bat", "BASH", "pwsh.exe"];
const executionPolicy = { preapproved: [{ kind: "tool", name: "bash" }], unmatched: "ask" };

test("v3 accepts optional Anchor settings and rejects secrets and unsafe repository mappings", async t => {
  const { definition: { schema } } = await serverHost(t);
  assert.equal(schema.parse({}).anchor, undefined);
  const valid = { publicKey: "A".repeat(59), repoMap: { [repoId]: "proj-1" } };
  assert.deepEqual(schema.parse({ anchor: valid }).anchor.repoMap, valid.repoMap);
  for (const patch of [
    ...blockedNames.map(name => ({ allowedVerificationBinaries: [name] })),
    ...["A".repeat(58), "A".repeat(60), "!".repeat(59)].map(publicKey => ({ publicKey })),
    ...["../repo", "org/a..b", "org/.git/config", "org/repo.git", "/tmp/project"].map(key => ({
      repoMap: { [key]: "proj-1" },
    })),
    { repoMap: { [repoId]: { unknown: true } } }, { repoMap: { [repoId]: "../path" } },
    { privateKey: "secret" }, { token: "secret" }, { bridgeToken: "secret" }, { unknown: true },
  ]) assert.equal(schema.safeParse({ anchor: { ...valid, ...patch } }).success, false, JSON.stringify(patch));
});

// Keep Seam 1's TLS, discovery, evidence and MCP proxy. Stock grants omit target_peer_id.
async function stockNode(t, peer) {
  const node = await startNode(t, "tcp", peer);
  node.catalog.mcp = [{ peer_id: "anchor", srv_name: "anchor" }];
  const [handle] = node.server.listeners("request");
  const auth = "Bearer " + (await readFile(node.token, "utf8")).trim();
  node.server.off("request", handle).on("request", async (req, res) => {
    const issue = ["/oauth/token", "/mesh/service/authorize"].includes(req.url);
    const revoke = ["/oauth/revoke", "/mesh/service/revoke"].includes(req.url);
    if (!issue && !revoke) return handle(req, res);
    const send = (code, value) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers["x-mesh-authentication"] !== auth) return send(401, {});
    let body = "";
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    if (revoke) return send(node.grants.delete("Bearer " + form.get("token")) ? 200 : 400, {});
    const tar = JSON.parse(form.get("options"));
    const rule = tar.rules[0];
    if ("target_peer_id" in tar || form.get("seal") !== "true" ||
        rule.allowed_services.join() !== "mcp://anchor") return send(400, {});
    const token = randomBytes(24).toString("base64");
    node.grants.set("Bearer " + token, { peer: "anchor", service: "mcp://anchor", tool: rule.operation.allowed_tools[0] });
    return send(200, { access_token: token, expires_in: 300, token_type: "Bearer",
      issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit" });
  });
  return node;
}

async function git(cwd, ...args) {
  return (await execCommand("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout.trim();
}

async function fixture(t, prepareCockpit) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "am2-")));
  const repo = join(root, "repo");
  const hosts = [];
  let anchor;
  t.after(async () => {
    try {
      for (const host of hosts) await host.dispose();
      await anchor?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await mkdir(repo);
  await git(repo, "init", "-b", "main");
  await git(repo, "commit", "--allow-empty", "-m", "base");
  const baseCommit = await git(repo, "rev-parse", "HEAD");
  const starts = [], stops = [], workspaces = new Map();
  const commands = [], archivedAgents = [], archivedWorkspaces = [];
  const daemon = {
    async connect() {}, async close() {},
    agents: {
      ref(id) {
        const agent = starts.find(item => item.id === id);
        return {
          async refresh() {
            return { agent: { id, cwd: agent.cwd, status: daemon.busy ? "running" : "idle", pendingPermissions: [] } };
          },
          timeline: { async refetch() {
            if (daemon.dirty) await writeFile(join(agent.cwd, "unexpected"), "dirty");
            return { entries: [{ item: { type: "assistant_message", text: daemon.reply } }] };
          } },
          async archive() { archivedAgents.push(id); },
        };
      },
    },
    projects: { async list() { return { projects: [{ projectId: "proj-1", projectRootPath: repo }] }; } },
    providers: { async listModes() { return { modes: [{ id: "auto-review" }] }; }, async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; } },
    workspaces: {
      async create({ source }) {
        assert.equal(source.projectId, "proj-1");
        assert.equal(source.baseBranch, baseCommit);
        const id = randomUUID();
        const directory = daemon.useRoot ? repo : join(root, id);
        if (!daemon.useRoot) await git(repo, "worktree", "add", "--detach", directory, source.baseBranch);
        workspaces.set(id, directory);
        return { id, directory, projectId: source.projectId };
      },
      ref(id) {
        return { async archive() { archivedWorkspaces.push(id); }, agents: { async create(input) {
          const agent = { id: randomUUID(), workspaceId: id, cwd: workspaces.get(id), ...input };
          if (input.title.startsWith("Verify task ")) agent.checkout = await checkout(agent.cwd);
          starts.push(agent);
          return agent;
        } } };
      },
    },
  };
  async function hostFor(peer) {
    const node = await stockNode(t, peer);
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, defaultModel: "test",
      paseoPath: process.execPath, allowedProjectIds: ["proj-1"], toolPolicy: executionPolicy };
    const host = await serverHost(t, node.dataDir, {
      settings, paseo: daemon, createPaseoClient: () => daemon,
      async execCommand(command, args, options) {
        if (command === "git") return execCommand(command, args, options);
        if (command !== settings.paseoPath) {
          commands.push({ command, args, options, peer, checkout: await checkout(options.cwd) });
          if (command !== "node") throw new Error("Unexpected verification command");
          return execCommand(command, args, options);
        }
        assert.equal(command, settings.paseoPath);
        stops.push(args);
        return { stdout: "" };
      },
    });
    hosts.push(host);
    await t.waitFor(async () => assert.equal((await identity(host)).peerId, peer));
    const key = await identity(host);
    assert.equal(key.anchorConfigured, false);
    assert.match(key.publicKey, /^[\w-]{59}$/);
    assert.doesNotMatch(JSON.stringify(key), /privateKey|-----BEGIN|bridge.token/i);
    assert.ok(!JSON.stringify(key).includes((await readFile(host.tokenFile, "utf8")).trim()));
    async function configure(config) {
      await host.update({ ...settings, anchor: config });
      await t.waitFor(async () => assert.equal((await identity(host)).peerId, peer));
      return identity(host);
    }
    return { host, node, configure, publicKey: key.publicKey };
  }
  const list = t.mock.method(AnchorRpcClient.prototype, "listGoals");
  const cockpit = await hostFor("op");
  prepareCockpit?.(cockpit.node);
  const agent = await hostFor("worker");
  const op = cockpit.host, worker = agent.host;
  const dataDir = join(root, "anchor");
  anchor = await startAnchorServer({ dataDir, port: 0, anchorPeerId: "anchor", watchdogIntervalMs: 100,
    operators: new Map([["op", cockpit.publicKey]]) });
  const token = await readFile(join(dataDir, "bridge.token"), "utf8");
  for (const { node } of [cockpit, agent]) node.targets.set(route, { port: anchor.address.port, token });
  const pins = { enabled: true, peerId: "anchor", publicKey: anchor.publicKey, credentialMode: "stock-v04" };
  assert.equal((await cockpit.configure({ enabled: true })).anchorConfigured, false);
  assert.equal((await cockpit.configure({ ...pins, role: "cockpit" })).anchorConfigured, true);
  const rpc = (name, input) => op.rpc("mesh.anchor." + name, input);
  const registration = { peerId: "worker", publicKey: agent.publicKey,
    manifest: { peerId: "worker", os: "linux", arch: "arm64", providers: [],
      load: { active: 0, max: 1 }, updatedAt: clock } };
  assert.equal((await rpc("register-worker", registration)).peerId, "worker");
  const goal = { repoId, baseCommit, objective, acceptanceCriteria: ["green"] };
  async function submit(effectClass = "A", repository = repoId) {
    const taskId = randomUUID();
    const result = await rpc("submit-goal", { ...goal, repoId: repository,
      guardrails: { allowedEffectClasses: [effectClass] }, tasks: [{ taskId, effectClass, writeScope: ["src"] }] });
    assert.deepEqual(result.taskIds, [taskId]);
    return result.goalId;
  }
  // Observe the real background poll, including errors hidden from the public event stream.
  const poll = t.mock.method(AnchorWorkerClient.prototype, "pollOnce");
  async function startVerifier() {
    const b = await hostFor("reviewer");
    b.node.targets.set(route, { port: anchor.address.port, token });
    await rpc("register-worker", { peerId: "reviewer", publicKey: b.publicKey,
      manifest: { ...registration.manifest, peerId: "reviewer" } });
    const verification = t.mock.method(AnchorVerifierClient.prototype, "pollOnce");
    const prior = poll.mock.callCount();
    await b.configure({ ...pins, role: "worker", maxConcurrentVerifications: 1,
      allowedVerificationBinaries: ["node"], repoMap: { [repoId]: "proj-1" } });
    await t.waitFor(() => assert.ok(verification.mock.callCount() && poll.mock.callCount() > prior));
    const call = verification.mock.calls.at(-1);
    await Promise.all([call.result, poll.mock.calls.at(-1).result]);
    return { host: b.host, client: call.this };
  }
  async function start() {
    const id = await agent.configure({ ...pins, role: "worker", maxConcurrentAttempts: 1,
      repoMap: { [repoId]: "proj-1", "other/repo": "proj-2" } });
    assert.equal(id.role, "worker");
    assert.equal(id.anchorConfigured, true);
    await t.waitFor(() => assert.ok(poll.mock.callCount()));
    const call = poll.mock.calls.at(-1);
    await call.result;
    return call.this;
  }
  return { op, cockpit, worker, rpc, registration, goal, submit, start, startVerifier, daemon, starts, stops, repo, workspaces,
    commands, archivedAgents, archivedWorkspaces,
    state: goalId => rpc("goal-state", { goalId }), advance: ms => { clock += ms; }, node: agent.node,
    polls: () => list.mock.callCount(), lastPoll: () => list.mock.calls.at(-1).result };
}
test("disabled and worker roles reject all cockpit calls with valid inputs", async t => {
  const f = await fixture(t);
  const goalId = randomUUID();
  for (const status of [503, 403]) {
    if (status === 403) await f.start();
    for (const [name, input] of Object.entries({
      "submit-goal": f.goal, "goal-state": { goalId }, "cancel-goal": { goalId },
      "resolve-escalation": { escalationId: randomUUID(), resolution: { decision: "deny" } },
      "register-worker": f.registration, "remove-worker": { peerId: "worker" },
      "readmit-worker": f.registration, "list-workers": {}, "goal-evidence": { goalId, digest: "a".repeat(64) },
    })) await assert.rejects(f.worker.rpc("mesh.anchor." + name, input), { status });
  }
  assert.equal((await f.rpc("list-workers")).workers[0].fresh, true);
  const removed = await f.rpc("remove-worker", { peerId: "worker" });
  assert.equal(removed.by, "op");
  assert.deepEqual((await f.rpc("list-workers")).removals, [removed]);
  f.advance(1);
  await assert.rejects(f.rpc("register-worker", f.registration), { code: "FORBIDDEN", status: 403 });
  const admitted = await f.rpc("readmit-worker", f.registration);
  assert.ok(admitted.readmittedAt > removed.removedAt);
  const { workers, removals } = await f.rpc("list-workers");
  assert.deepEqual(removals, []);
  assert.equal(workers[0].readmittedAt, admitted.readmittedAt);
  assert.equal(workers[0].fresh, true);
});

for (const useRoot of [false, true]) {
  test(useRoot ? "worker refuses the project checkout" : "worker refuses an unshared mapped project", async t => {
    const f = await fixture(t);
    f.daemon.useRoot = useRoot;
    await f.submit("A", useRoot ? repoId : "other/repo");
    await assert.rejects(f.start(), { status: 403, code: "FORBIDDEN",
      message: useRoot ? /isolated from the project root/ : /allowedProjectIds/ });
    assert.equal(f.workspaces.size, Number(useRoot));
    assert.deepEqual(f.starts, []);
  });
}

test("a failing task hook cannot suppress the Anchor T1 snapshot or local crash recovery", async t => {
  const f = await fixture(t);
  const goalId = await f.submit();
  const client = await f.start();
  const [agent] = f.starts;
  assert.equal(agent.env.GIT_ALLOW_PROTOCOL, "");
  assert.equal(agent.env.GH_TOKEN, "");
  assert.notEqual(agent.cwd, f.repo);
  assert.equal(await git(agent.cwd, "status", "--porcelain"), "");
  assert.equal(client.activeAttempts()[0].cwd, agent.cwd);
  const snapshots = [];
  const unsubscribe = await f.worker.subscribe(events, event => snapshots.push(event));
  assert.equal(snapshots.at(-1).activeWorkerAttempts[0].agentId, agent.id);
  await mkdir(join(agent.cwd, "src"));
  await writeFile(join(agent.cwd, "src", "result"), "T1");
  const inbound = t.mock.method(TaskCoordinator.prototype, "inbound", () => { throw new Error("task hook fault"); });
  const warn = t.mock.method(console, "warn", () => {});
  await f.worker.hook("agent.turn.after", { agent, outcome: { kind: "completed" }, turnId: "t1" });
  assert.deepEqual(inbound.mock.calls[0].arguments, [agent.id]);
  assert.ok(warn.mock.calls.some(call => call.arguments[0].includes("agent.turn.after")));
  inbound.mock.restore();
  warn.mock.restore();
  const { tasks: [task] } = await f.state(goalId);
  assert.equal(task.latestMilestone.seq, 1);
  assert.equal(task.latestMilestone.headSha, await git(agent.cwd, "rev-parse", "HEAD"));
  assert.equal(await git(agent.cwd, "show", "HEAD:src/result"), "T1");
  assert.equal(await git(f.repo, "rev-parse", "HEAD"), f.goal.baseCommit);
  await f.worker.hook("agent.close.after", { agent });
  assert.deepEqual(client.activeAttempts(), []);
  assert.deepEqual(snapshots.at(-1).activeWorkerAttempts, []);
  await unsubscribe();
  assert.equal((await f.state(goalId)).goal.status, "active");
  f.advance(135_001);
  await t.waitFor(async () => assert.equal((await f.state(goalId)).tasks[0].currentEpoch, 2));
  await client.pollOnce();
  const [replacement] = client.activeAttempts();
  assert.equal(replacement.attempt.epoch, 2);
  assert.equal(await readFile(join(replacement.cwd, "src", "result"), "utf8"), "T1");
});

test("cancellation fences a running worker on its next signed heartbeat", async t => {
  const f = await fixture(t);
  const goalId = await f.submit();
  const client = await f.start();
  const heartbeat = t.mock.method(AnchorRpcClient.prototype, "workerHeartbeat");
  assert.deepEqual(await f.rpc("cancel-goal", { goalId }), { goalId, status: "canceled" });
  await client.tickHeartbeat();
  await assert.rejects(heartbeat.mock.calls[0].result, { code: "EPOCH_FENCED", status: 409 });
  assert.deepEqual(f.stops, [["agent", "stop", f.starts[0].id]]);
  assert.deepEqual(client.activeAttempts(), []);
});

test("offline worker stops at its local lease deadline and failover stays silent", async t => {
  const f = await fixture(t);
  const goalId = await f.submit();
  const client = await f.start();
  const [active] = client.activeAttempts();
  assert.equal(f.polls(), 0);
  f.node.faults.set(route, { status: 503, body: {} });
  await assert.rejects(client.tickHeartbeat());
  assert.deepEqual(f.stops, []);
  f.advance(active.leaseExpiresAt - Date.now() + 1);
  await client.tickHeartbeat();
  assert.deepEqual(f.stops, [["agent", "stop", active.agentId]]);
  assert.deepEqual(client.activeAttempts(), []);
  f.advance(15_000);
  await t.waitFor(async () => assert.equal((await f.state(goalId)).attempts[0].status, "lease_expired"));
  const snapshots = [];
  const unsubscribe = await f.op.subscribe(events, event => snapshots.push(event));
  await t.waitFor(() => assert.equal(snapshots.at(-1).recentFailovers[0]?.status, "lease_expired"));
  assert.equal(snapshots.at(-1).recentFailovers[0].attemptId, active.attempt.attemptId);
  assert.deepEqual(f.op.alerts, []);
  await unsubscribe();
});

test("cockpit polls only with subscribers and sends sanitized escalation and terminal alerts once", async t => {
  // Restore native clearInterval before fixture teardown stops the real worker timers.
  t.after(() => t.mock.timers.reset());
  const f = await fixture(t);
  const goalId = await f.submit("B");
  const client = await f.start();
  const { escalations: [open], goal } = await f.state(goalId);
  assert.equal(open.kind, "class_b_approval");
  assert.equal(goal.objective, objective);
  assert.equal(f.polls(), 0);
  assert.deepEqual(f.op.alerts, []);
  // Only advance the cockpit interval. TLS, watchdog and worker deadlines remain real.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const snapshots = [];
  const unsubscribe = await f.op.subscribe(events, event => snapshots.push(event));
  await t.waitFor(() => assert.equal(snapshots.at(-1).openEscalations[0]?.escalationId, open.escalationId));
  const approval = { approvedHeadSha: goal.baseCommit, actionDigest: "a".repeat(64) };
  const resolved = await f.rpc("resolve-escalation", { escalationId: open.escalationId,
    resolution: { decision: "approve", ...approval } });
  assert.equal(resolved.status, "resolved");
  await t.waitFor(() => assert.deepEqual(snapshots.at(-1).openEscalations, []));
  await client.completeAttempt(f.starts[0].id, { outcome: "completed", ...approval });
  t.mock.timers.tick(5000);
  await t.waitFor(() => assert.equal(snapshots.at(-1).goals[0]?.status, "completed"));
  const before = f.polls();
  t.mock.timers.tick(5000);
  assert.equal(f.polls(), before + 1);
  await f.lastPoll();
  await unsubscribe();
  const after = f.polls();
  t.mock.timers.tick(10000);
  const other = await f.submit();
  await f.rpc("cancel-goal", { goalId: other });
  assert.equal(f.polls(), after);
  assert.deepEqual(f.op.alerts.map(a => a.data), [{ goalId, escalationId: open.escalationId }, { goalId }]);
  for (const alert of f.op.alerts) {
    assert.ok(Buffer.byteLength(JSON.stringify(alert.data), "utf8") <= 1024);
    assert.equal(alert.open.screenId, "mesh");
    assert.doesNotMatch(JSON.stringify(alert), /CANARY|private-prompt|\/tmp\/|\/Users\/|\/private\/|[A-Z]:\\/i);
  }
});

async function checkout(cwd) {
  return {
    branch: await git(cwd, "branch", "--show-current"),
    head: await git(cwd, "rev-parse", "HEAD"),
    status: await git(cwd, "status", "--porcelain"),
  };
}

const command = (id, ...argv) => ({ id, label: id, kind: "command", argv });
const review = { id: "review", label: "Independent review", kind: "agent_review", criterion: "Check src/result" };

async function verificationFixture(t, checks, maxRepairRounds = 2) {
  // Create and dispose all intervals under the same clock. Drive both clients explicitly.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t);
  const producer = await f.start();
  const { host, client } = await f.startVerifier();
  const { workers } = await f.rpc("list-workers");
  assert.deepEqual(workers.filter(w => w.fresh).map(w => w.peerId).sort(), ["reviewer", "worker"]);
  const snapshots = [];
  const unsubscribe = await host.subscribe(events, event => snapshots.push(event));
  t.after(unsubscribe);
  const claim = t.mock.method(AnchorRpcClient.prototype, "claimVerification");
  const { goalId } = await f.rpc("submit-goal", { ...f.goal, guardrails: { maxRepairRounds },
    verification: { mode: "independent_required", independence: "prefer_different_peer", executor: "hybrid", checks },
    tasks: [{ taskId: randomUUID(), effectClass: "A", writeScope: ["src"] }] });
  const state = () => f.state(goalId);
  async function produce(content) {
    await producer.pollOnce();
    const [attempt] = producer.activeAttempts();
    const agent = f.starts.find(item => item.id === attempt.agentId);
    await mkdir(join(agent.cwd, "src"), { recursive: true });
    await writeFile(join(agent.cwd, "src", "result"), content);
    await f.worker.hook("agent.turn.after", { agent, outcome: { kind: "completed" }, turnId: randomUUID() });
    await producer.completeAttempt(agent.id, { outcome: "completed", checksPassed: true });
    const { tasks: [task], goal } = await state();
    assert.equal(goal.status, "active");
    assert.equal(task.state, "verifying");
    assert.equal(task.candidateWorkerPeerId, "worker");
    assert.equal(task.candidateHeadSha, await git(agent.cwd, "rev-parse", "HEAD"));
    assert.equal(task.acceptedRef, undefined);
    return { agent, head: task.candidateHeadSha };
  }
  async function verify(interrupt) {
    const index = f.archivedWorkspaces.length;
    await client.pollOnce();
    const { attempt, leaseToken } = await claim.mock.calls.at(-1).result;
    assert.equal(leaseToken.role, "verification");
    assert.equal(attempt.workerPeerId, "reviewer");
    assert.equal(attempt.independence, "different_peer");
    const active = () => snapshots.some(s => s.activeVerifications.some(v => v.attemptId === attempt.attemptId));
    if (interrupt) {
      await t.waitFor(() => assert.ok(active() && f.starts.at(-1).title.startsWith("Verify task ")), { timeout: 10000 });
      await interrupt(client);
    }
    await t.waitFor(() => assert.ok(f.archivedWorkspaces[index]), { timeout: 10000 });
    const cwd = f.workspaces.get(f.archivedWorkspaces[index]);
    assert.ok(cwd && cwd !== f.repo);
    await t.waitFor(async () => assert.rejects(lstat(cwd), { code: "ENOENT" }), { timeout: 5000 });
    // A synchronous policy denial can be coalesced into the idle snapshot.
    if (f.commands.length || f.starts.some(agent => agent.title.startsWith("Verify task "))) assert.ok(active());
    assert.deepEqual(snapshots.at(-1).activeVerifications, []);
    assert.ok(!(await git(f.repo, "worktree", "list", "--porcelain")).includes(cwd));
    assert.deepEqual(await checkout(f.repo), { branch: "main", head: f.goal.baseCommit, status: "" });
    return state();
  }
  return { ...f, goalId, produce, verify, state };
}

test("goal evidence rejects referenced invalid UTF-8 without a NUL byte", async t => {
  const f = await fixture(t);
  const submit = t.mock.method(AnchorRpcClient.prototype, "submitGoal");
  const goalId = await f.submit();
  const operator = submit.mock.calls[0].this;
  const bytes = Buffer.from([0xff, 0xfe, 0x01]);
  const { digest } = await operator.uploadBlob({ goalId, bytes });
  const producer = await f.start();
  const [{ agentId }] = producer.activeAttempts();
  await producer.completeAttempt(agentId, { outcome: "failed", evidenceRefs: [digest] });
  assert.deepEqual((await f.state(goalId)).attempts[0].evidenceRefs, [digest]);
  await assert.rejects(f.rpc("goal-evidence", { goalId, digest }),
    { status: 400, code: "INVALID_RESPONSE", message: /non-UTF-8/ });
});

test("verification command PATH retains only absolute directories", async t => {
  const f = await verificationFixture(t, [command("version", "node", "--version")]);
  await f.produce("candidate");
  const original = process.env.PATH;
  const absolute = original.split(delimiter).filter(isAbsolute);
  assert.ok(absolute.length > 0);
  try {
    process.env.PATH = [".", "./node_modules/.bin", "", ...absolute, ""].join(delimiter);
    const { verdicts: [verdict] } = await f.verify();
    assert.equal(verdict.passed, true);
    assert.deepEqual(f.commands[0].options.env.PATH.split(delimiter), absolute);
  } finally {
    process.env.PATH = original;
  }
});

test("hybrid verification redacts evidence, returns failed checks for repair and promotes only the fixed head", async t => {
  const f = await verificationFixture(t, [
    command("result", "node", "-e", "const ok=require('fs').readFileSync('src/result','utf8')==='fixed';" +
      "console.log(ok?'result OK':'incorrect result');console.log('Authorization: Bearer CANARY');process.exitCode=ok?0:1"),
    command("binary", "node", "-e", "process.stdout.write('binary\\0data')"),
    command("bundle", "node", "-e", "console.log('# v2 git bundle')"),
  ]);
  const first = await f.produce("broken");
  const { tasks: [task], verdicts: [failed] } = await f.verify();
  assert.equal(task.state, "repairing");
  assert.equal(task.repairRound, 1);
  assert.equal(task.acceptedRef, undefined);
  assert.equal(failed.passed, false);
  assert.equal(failed.checks[0].status, "failed");
  assert.equal(failed.checks[0].exitCode, 1);
  assert.match(failed.summary, /incorrect result/);
  assert.doesNotMatch(JSON.stringify(failed), /CANARY/);
  const evidence = digest => f.rpc("goal-evidence", { goalId: f.goalId, digest });
  const text = await evidence(failed.checks[0].evidenceRef);
  assert.match(text.text, /incorrect result\n\[redacted\]/);
  assert.doesNotMatch(text.text, /CANARY/);
  assert.equal(text.bytes, Buffer.byteLength(text.text));
  await assert.rejects(evidence("a".repeat(64)), { status: 403, code: "FORBIDDEN" });
  for (const check of failed.checks.slice(1)) {
    await assert.rejects(evidence(check.evidenceRef), { status: 400, code: "INVALID_RESPONSE" });
  }
  const second = await f.produce("fixed");
  assert.match(second.agent.prompt, /Failed checks: result/);
  assert.ok(second.agent.prompt.includes("Verification summary: " + failed.summary));
  assert.ok(second.agent.prompt.includes("Repair hint: " + failed.repairHint));
  assert.doesNotMatch(second.agent.prompt, /Bearer CANARY/);
  const { tasks: [accepted], verdicts, goal } = await f.verify();
  assert.deepEqual(verdicts.map(v => [v.repairRound, v.passed, v.independence]),
    [[0, false, "different_peer"], [1, true, "different_peer"]]);
  assert.equal(goal.status, "completed");
  assert.match(accepted.acceptedRef, /^refs\/agentmesh\/accepted\//);
  assert.equal(accepted.acceptedHeadSha, second.head);
  assert.notEqual(first.head, second.head);
  assert.equal(f.commands.length, 6);
  assert.equal(new Set(f.commands.map(c => c.options.cwd)).size, 2);
  for (const [i, { command, peer, options, checkout }] of f.commands.entries()) {
    assert.equal(peer, "reviewer");
    assert.equal(command, "node");
    assert.equal(options.shell, false);
    assert.equal(options.env.GIT_ALLOW_PROTOCOL, "");
    assert.equal(options.env.GH_TOKEN, "");
    assert.equal(options.env.GIT_NO_REPLACE_OBJECTS, "1");
    assert.equal(options.env.GIT_NO_LAZY_FETCH, "1");
    assert.equal(options.env.GIT_CONFIG_COUNT, "4");
    assert.deepEqual([0, 1, 2, 3].map(i =>
      [options.env["GIT_CONFIG_KEY_" + i], options.env["GIT_CONFIG_VALUE_" + i]]), [
      ["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"],
      ["core.sshCommand", "false"], ["credential.helper", ""],
    ]);
    assert.deepEqual(checkout, { branch: "", status: "", head: i < 3 ? first.head : second.head });
    assert.ok(![f.repo, first.agent.cwd, second.agent.cwd].includes(options.cwd));
  }
});

test("disallowed binaries never reach execCommand and operator retry guidance reaches the repair agent", async t => {
  const checks = [
    command("shell", "sh", "-c", "true"), command("path", "/bin/echo"), command("unlisted", "pytest"),
    ...blockedNames.map((name, i) => command("blocked-" + i, name)),
  ];
  const f = await verificationFixture(t, checks, 0);
  await f.produce("broken");
  const { verdicts: [failed], escalations: [open] } = await f.verify();
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.checks.map(c => [c.id, c.status]), checks.map(c => [c.id, "error"]));
  for (const check of failed.checks) assert.match(check.summary, /not allowed by worker policy/);
  assert.deepEqual(f.commands, []);
  assert.equal(open.kind, "budget_exhausted");
  const note = "Use the approved test runner";
  await f.rpc("resolve-escalation", { escalationId: open.escalationId, maxRepairRounds: 1,
    resolution: { decision: "retry", note } });
  const { agent } = await f.produce("retry");
  assert.ok(agent.prompt.includes("Operator guidance: " + note));
  assert.match(agent.prompt, /Failed checks: shell, path, unlisted/);
  assert.ok(agent.prompt.includes("Repair hint: " + failed.repairHint));
});

for (const scenario of ["valid", "invalid JSON", "non-boolean", "dirty", "timeout", "fenced"]) {
  test("isolated agent review cleans up after " + scenario, async t => {
    const f = await verificationFixture(t, [{ ...review, timeoutMs: 5000 }]);
    f.daemon.reply = scenario === "invalid JSON" ? "not JSON" :
      JSON.stringify({ passed: scenario === "non-boolean" ? "true" : true, summary: "Reviewed" });
    f.daemon.dirty = scenario === "dirty";
    f.daemon.busy = scenario === "timeout" || scenario === "fenced";
    const candidate = await f.produce("candidate");
    const interrupted = [];
    const { verdicts, goal } = await f.verify(!f.daemon.busy ? undefined : async client => {
      if (scenario === "timeout") {
        f.advance(5001);
      } else {
        client.subscribe(event => interrupted.push(event.type));
        await f.rpc("cancel-goal", { goalId: f.goalId });
        await client.tickHeartbeat();
      }
    });
    const agent = f.starts.at(-1);
    assert.notEqual(agent.cwd, candidate.agent.cwd);
    assert.deepEqual(agent.checkout, { branch: "", status: "", head: candidate.head });
    assert.deepEqual(candidate.agent.config.toolPolicy, { ...executionPolicy, unmatched: "deny" });
    assert.deepEqual(agent.config.toolPolicy, { preapproved: [], unmatched: "deny" });
    assert.equal(agent.env.GIT_ALLOW_PROTOCOL, "");
    assert.equal(agent.env.GH_TOKEN, "");
    assert.ok(Object.values(agent.env).every(value => value === ""));
    assert.ok(agent.prompt.includes(review.criterion));
    assert.deepEqual(f.archivedWorkspaces, [agent.workspaceId]);
    assert.ok(f.archivedAgents.includes(agent.id));
    assert.ok(f.stops.some(args => args.join(" ") === "agent stop " + agent.id));
    if (scenario === "fenced") {
      assert.ok(interrupted.includes("fenced"));
      assert.equal(goal.status, "canceled");
      assert.deepEqual(verdicts, []);
      return;
    }
    const [verdict] = verdicts;
    assert.equal(verdict.passed, scenario === "valid");
    assert.equal(verdict.checks[0].status, scenario === "valid" ? "passed" : "error");
    if (scenario === "valid") assert.equal(goal.status, "completed");
    else if (scenario === "dirty") assert.match(verdict.summary, /modified worktree/);
    else if (scenario === "timeout") assert.match(verdict.summary, /timed out/);
    else assert.match(verdict.summary, /valid JSON verdict/);
  });
}

function drift(node, routers = ["router"]) {
  const v4 = "/ip4/192.0.2.77/tcp/5001";
  const v6 = "/ip6/2001:db8::73/tcp/5002";
  node.faults.set("/debug/network-info", { status: 200, body: {
    listen_addresses: [v4, v6], announced_addresses: [v4, v6],
    directory_addresses: [v6, v4 + "/p2p/router/p2p-circuit/p2p/op"],
  } });
  node.faults.set("/debug/mesh-info", { status: 200, body: { attached_routers: routers } });
}

function assertNoAddresses(value) {
  assert.doesNotMatch(JSON.stringify(value), /\b(?:\d{1,3}\.){3}\d{1,3}\b|::|(?:[\da-f]{1,4}:){2,}|\/ip[46]\//i);
}

test("Doctor reports listener drift and detached routers without exposing IPv4 or IPv6", async t => {
  const node = await stockNode(t, "op");
  drift(node, []);
  const host = await serverHost(t, node.dataDir, {
    settings: { nodeTransport: "tcp", nodePort: node.server.address().port },
    execCommand: async () => ({ stdout: "v0.4.0" }),
  });
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).ready, true));
  const { checks } = await host.rpc("mesh.doctor");
  assertNoAddresses(checks);
  for (const [name, detail] of [
    ["Node P2P listeners", /2 concrete bindings/],
    ["Node address drift", /2 stale announced, 1 stale directory/],
    ["Mesh router attachment", /No attached routers/],
  ]) {
    const row = checks.find(item => item.check === name);
    assert.equal(row?.ok, false, name);
    assert.match(row.detail, detail);
  }
});

test("Anchor throttles network probes and resumes polling on the same discovery client after a drop", async t => {
  const starts = t.mock.method(AgentMeshClient.prototype, "start");
  const probes = t.mock.method(AgentMeshClient.prototype, "networkHealth");
  const f = await fixture(t, drift);
  const node = f.cockpit.node;
  const snapshots = [];
  const latest = () => snapshots.at(-1);
  const unsubscribe = await f.op.subscribe(events, event => snapshots.push(event));
  t.after(unsubscribe);
  await t.waitFor(() => assert.equal(latest()?.nodeNetwork?.status, "degraded"));
  const health = latest().nodeNetwork;
  assert.deepEqual(health, {
    status: "degraded", staleAnnouncedCount: 2, staleDirectoryCount: 1, concreteListenCount: 2,
    attachedRouterCount: 1, hasRelayCircuit: true, summary: "Node listener bindings or published addresses need attention.",
  });
  assertNoAddresses(health);
  const client = probes.mock.calls.at(-1).this;
  assert.equal(client.status().localPeerId, "op");
  const notify = starts.mock.calls.find(call => call.this === client).arguments[0];
  const initial = probes.mock.callCount();
  drift(node, []);
  f.advance(4999);
  notify();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes.mock.callCount(), initial);
  f.advance(1);
  notify();
  await t.waitFor(() => assert.equal(latest().nodeNetwork?.status, "detached"));
  assert.equal(probes.mock.callCount(), initial + 1);
  assert.equal(latest().nodeNetwork.attachedRouterCount, 0);
  assertNoAddresses(latest().nodeNetwork);

  await f.lastPoll();
  const goalId = await f.submit();
  const startCount = starts.mock.callCount();
  node.faults.set("/readyz", { status: 503, body: {} });
  await assert.rejects(client.refresh());
  assert.equal(client.status().ready, false);
  notify();
  await t.waitFor(() => assert.equal(latest().anchorStatus, "unreachable"));
  assert.equal(Object.hasOwn(latest(), "nodeNetwork"), false);
  const polls = f.polls();
  node.faults.delete("/readyz");
  drift(node);
  await client.refresh();
  notify();
  await t.waitFor(() => {
    assert.equal(latest().anchorStatus, "ready");
    assert.deepEqual(latest().nodeNetwork, health);
    assert.ok(latest().goals.some(item => item.goalId === goalId));
  });
  assert.ok(f.polls() > polls);
  assert.equal(starts.mock.callCount(), startCount);
  assert.equal(probes.mock.calls.at(-1).this, client);
  await f.cockpit.configure({ enabled: false });
  await t.waitFor(() => assert.equal(latest().anchorStatus, "disabled"));
  assert.equal(Object.hasOwn(latest(), "nodeNetwork"), false);
});

test("Anchor still polls when a legacy client has no networkHealth method", async t => {
  const start = AgentMeshClient.prototype.start;
  t.mock.method(AgentMeshClient.prototype, "start", function (...args) {
    this.networkHealth = undefined;
    return start.apply(this, args);
  });
  const f = await fixture(t);
  const goalId = await f.submit();
  const snapshots = [];
  const unsubscribe = await f.op.subscribe(events, event => snapshots.push(event));
  t.after(unsubscribe);
  await t.waitFor(() => assert.ok(snapshots.at(-1)?.goals.some(item => item.goalId === goalId)));
  assert.equal(snapshots.at(-1).anchorStatus, "ready");
  assert.ok(snapshots.every(event => !Object.hasOwn(event, "nodeNetwork")));
});
