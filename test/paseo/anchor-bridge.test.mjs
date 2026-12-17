import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AnchorRpcClient, AnchorWorkerClient, startAnchorServer, TaskCoordinator } from "@agentmesh/core";
import { execCommand } from "@getpaseo/plugin/server";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

const repoId = "example.org/org/repo";
const objective = "SECRET CANARY OBJECTIVE PATH /tmp/private-prompt";
const identity = host => host.rpc("mesh.anchor.identity");
const events = "mesh.anchor.events";
const route = "/mesh/anchor/mcp/anchor";

test("v3 accepts optional Anchor settings and rejects secrets and unsafe repository mappings", async t => {
  const { definition: { schema } } = await serverHost(t);
  assert.equal(schema.parse({}).anchor, undefined);
  const valid = { publicKey: "A".repeat(59), repoMap: { [repoId]: "proj-1" } };
  assert.deepEqual(schema.parse({ anchor: valid }).anchor.repoMap, valid.repoMap);
  for (const patch of [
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

async function fixture(t) {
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
  const daemon = {
    async connect() {}, async close() {},
    projects: { async list() { return { projects: [{ projectId: "proj-1", projectRootPath: repo }] }; } },
    providers: { async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; } },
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
        return { agents: { async create(input) {
          const agent = { id: randomUUID(), cwd: workspaces.get(id), ...input };
          starts.push(agent);
          return agent;
        } } };
      },
    },
  };
  async function hostFor(peer) {
    const node = await stockNode(t, peer);
    const settings = { nodeTransport: "tcp", nodePort: node.server.address().port, defaultModel: "test",
      paseoPath: process.execPath, allowedProjectIds: ["proj-1"] };
    const host = await serverHost(t, node.dataDir, {
      settings, paseo: daemon, createPaseoClient: () => daemon,
      async execCommand(command, args, options) {
        if (command === "git") return execCommand(command, args, options);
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
  return { op, worker, rpc, registration, goal, submit, start, daemon, starts, stops, repo, workspaces,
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
    })) await assert.rejects(f.worker.rpc("mesh.anchor." + name, input), { status });
  }
  assert.equal((await f.rpc("remove-worker", { peerId: "worker" })).by, "op");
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
