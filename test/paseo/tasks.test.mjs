import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

const git = { branch: "main", headSha: "abcdef123456", dirty: true, diffStat: "1 file changed, 3 insertions(+)" };
async function pair(t, notify, coordination, legacyPolicy) {
  const wakeups = [], created = [], events = [];
  const commands = [];
  const agent = {
    async refresh() { return { agent: { status: "running", cwd: "/tmp", pendingPermissions: [] } }; },
    async respondToPermission(args) { events.push(args); },
    async archive() { events.push("archive"); },
    id: "remote", cwd: "/tmp",
    async send(...args) { wakeups.push(args); },
    timeline: { async refetch(options) {
      events.push(options);
      return { entries: [
        { turnId: "chosen", item: { type: "assistant_message", text: "done" } },
        { turnId: "next", item: { type: "assistant_message", text: "wrong turn" } },
      ] };
    } },
  };
  const workspace = { id: "ws", projectId: "repo", name: "New", directory: "/tmp",
    agents: { async create(request) { created.push(request); return agent; } } };
  const paseo = {
    providers: { async listAvailable() { return { providers: [{ provider: "codex", available: true }] }; }, async listModels() { return { models: [] }; }, async listModes() { return { modes: [{ id: "auto-review" }, { id: "full-access" }] }; } },
    agents: { ref: () => agent },
    projects: { async list() { return { projects: [{ projectId: "repo", projectDisplayName: "Repo", projectRootPath: "/tmp" }] }; } },
    workspaces: {
      async list() { return { entries: [{ ...workspace, workspaceDirectory: "/tmp" }], pageInfo: { hasMore: false } }; },
      async create(request) { created.push(request); return workspace; },
      ref: () => workspace,
    },
  };
  async function host(id) {
    const node = await startNode(t, "tcp", id);
    node.catalog.mcp.push({ peer_id: id === "a" ? "b" : "a", srv_name: "paseo" });
    const server = await serverHost(t, node.dataDir, {
      notify, connections: [{ local: id, peerId: id === "a" ? "b" : "a", projects: ["repo"] }],
      async execCommand(command, args) {
        commands.push([command, ...args]);
        if (coordination) return { stdout: "# branch.oid " + "a".repeat(40) + "\n# branch.head main\n" };
        if (args[0] === "diff") return { stdout: " 1 file changed, 3 insertions(+)\n" };
        return { stdout: "# branch.oid abcdef123456\n# branch.head main\n? change\n" };
      },
      paseo, settings: { paseoPath: process.execPath, nodeTransport: "tcp", nodePort: node.server.address().port,
        ...(legacyPolicy && { toolPolicy: legacyPolicy }), ...(coordination && { coordination }), allowedProjectIds: ["repo"], defaultProvider: "codex", defaultModel: "test" },
    });
    await t.waitFor(async () => {
      assert.ok((await server.rpc("mesh.status")).ready);
      await readFile(server.tokenFile);
    });
    const target = { port: server.bridgePort, token: await readFile(server.tokenFile, "utf8") };
    return { server, node, target };
  }
  const a = await host("a");
  const b = await host("b");
  a.node.targets.set("/mesh/b/mcp/paseo", b.target);
  b.node.targets.set("/mesh/a/mcp/paseo", a.target);
  const { tools } = await a.server.open();
  async function execute(name, args) {
    const tool = tools.find(tool => tool.name === name);
    assert.ok(tool, name);
    return a.server.execute(tool, args);
  }
  const result = await execute("mesh_spawn_task", {
    peerId: "b", projectId: "repo", createWorktree: { action: "branch-off", baseBranch: coordination ? "a".repeat(40) : "main" },
    title: "Task", prompt: "Review", idempotencyKey: "key",
  });
  assert.equal(result.isError, false, result.text);
  return { a, b, paseo, commands, execute, agent, wakeups, created, events, meshTaskId: result.structuredContent.meshTaskId };
}

test("MS05-06: worker refuses a launch when provider discovery fails or consent changes while waiting", async t => {
  const { b, paseo, execute, created } = await pair(t);
  const launch = key => execute("mesh_spawn_task", { peerId: "b", projectId: "repo",
    workspaceId: "ws", title: "Task", prompt: "Review", idempotencyKey: key });
  const available = paseo.providers.listAvailable;
  paseo.providers.listAvailable = async () => { throw new Error("unavailable"); };
  assert.equal((await launch("offline")).isError, true);
  paseo.providers.listAvailable = available;
  paseo.providers.listModes = async () => {
    const link = (await b.server.rpc("mesh.links", { local: "b" })).links.find(item => item.peerId === "a");
    await b.server.rpc("mesh.trust", { local: "b", peerId: "a", service: link.service,
      action: "access", requestId: link.requestId, projects: [] });
    return { modes: [] };
  };
  assert.equal((await launch("revoked")).isError, true);
  assert.equal(created.length, 2);
});

test("a host refusal after worktree creation fails both records and retry reuses the workspace", async t => {
  const { a, b, execute, created } = await pair(t);
  const settings = { nodeTransport: "tcp", nodePort: b.node.server.address().port,
    allowedProjectIds: ["repo"], defaultProvider: "codex" };
  async function configure(defaultModel) {
    await b.server.update({ ...settings, defaultModel });
    await t.waitFor(async () => assert.ok((await b.server.rpc("mesh.status")).ready));
  }
  const request = { peerId: "b", projectId: "repo", createWorktree: { action: "branch-off", baseBranch: "main" },
    title: "Task", prompt: "Review", idempotencyKey: "no-model" };
  await configure(null);
  const rejected = await execute("mesh_spawn_task", request);
  assert.equal(rejected.isError, true);
  assert.equal(created.length, 3);
  for (const { server } of [a, b]) {
    const snapshots = [];
    const stop = await server.subscribe("mesh.events", snapshot => snapshots.push(snapshot));
    await stop();
    assert.deepEqual(snapshots.at(-1).tasks.map(task => task.state).sort(), ["failed", "working"]);
  }
  assert.match(rejected.text, /model/i);
  await configure("test");
  const retry = await execute("mesh_spawn_task", request);
  assert.equal(retry.isError, false, retry.text);
  assert.equal(created.length, 4);
});

test("Paseo spawn enforces host defaults and wakes the caller with only the settled turn", async t => {
  const { b, agent, wakeups, created, events } = await pair(t);
  assert.deepEqual(created[0], { source: { kind: "worktree", projectId: "repo", action: "branch-off", baseBranch: "main" } });
  assert.deepEqual(created[1].config, { provider: "codex/test", modeId: "auto-review", toolPolicy: { preapproved: [], unmatched: "deny" } });
  await b.server.hook("agent.turn.after", { agent, turnId: "chosen", outcome: { kind: "completed" } });
  assert.deepEqual(events, [{ direction: "tail", limit: 1, wholeTurns: true }]);
  await t.waitFor(() => assert.deepEqual(wakeups, [["done", { activeTurnBehavior: "queue" }]]));
});

test("live task subscribers share transitions, release independently and notify once per terminal state", async t => {
  const { a, b, agent } = await pair(t);
  const left = [], right = [];
  const remove = await a.server.subscribe("mesh.events", next => left.push(next));
  const cleanup = await a.server.subscribe("mesh.events", next => right.push(next));
  assert.equal(left[0].tasks[0].state, "working");
  assert.deepEqual(left, right);
  await remove();
  const before = a.node.requests.length;
  await b.server.hook("agent.turn.after", { agent, turnId: "chosen", outcome: { kind: "completed" } });
  await t.waitFor(() => assert.equal(right.at(-1).tasks[0].state, "completed"));
  assert.deepEqual(right.at(-1).tasks[0].git, git);
  assert.equal(left.length, 1);
  assert.equal(a.node.requests.length, before);
  assert.equal(a.server.alerts.length, 1);
  const alert = a.server.alerts[0];
  assert.deepEqual(alert.open, { type: "agent", agentId: "local-agent" });
  assert.ok(Buffer.byteLength(JSON.stringify(alert.data)) <= 1024 && Buffer.byteLength(JSON.stringify(alert.open)) <= 1024);
  assert.ok(alert.title.length <= 160 && alert.body.length <= 500);
  await cleanup();
});
test("task controls inspect live Git state, preserve prompt behavior and stop without archive", async t => {
  const { execute, commands, wakeups, events, meshTaskId } = await pair(t);
  assert.equal((await execute("mesh_send_task", { meshTaskId, prompt: "next", behavior: "steer" })).isError, false);
  assert.deepEqual(wakeups[0], ["next", { activeTurnBehavior: "steer" }]);
  const result = await execute("mesh_task_status", { meshTaskId });
  assert.deepEqual(result.structuredContent.task.git, git);
  assert.equal((await execute("mesh_cancel_task", { meshTaskId })).isError, false);
  assert.deepEqual(commands.at(-1), [process.execPath, "agent", "stop", "remote"]);
  assert.ok(!events.includes("archive"));
});

test("unexpected agent close fails the remote task and wakes the caller", async t => {
  const { b, agent, wakeups } = await pair(t);
  await b.server.hook("agent.close.after", { agent });
  await t.waitFor(() => assert.match(wakeups[0][0], /closed/));
});

test("an immediate permission response waits for the wakeup callback to commit and rejects replay", async t => {
  const { a, b, agent, meshTaskId, wakeups, events } = await pair(t);
  const notified = Promise.withResolvers(), release = Promise.withResolvers();
  const send = agent.send;
  t.mock.method(agent, "send", async (...args) => {
    await send(...args);
    notified.resolve();
    await release.promise;
  });
  const request = { kind: "question", id: "immediate", name: "inspect", title: "Review question", description: "Check" };
  const args = { meshTaskId, permissionId: request.id, decision: "allow", reason: "reviewed" };
  const hook = b.server.hook("agent.permission.before", { agent, request });
  let response;
  try {
    await notified.promise;
    assert.match(wakeups.at(-1)[0], /question/);
    response = a.server.rpc("mesh.respond-permission", args);
  } finally { release.resolve(); }
  await hook;
  assert.deepEqual(await response, { ok: true });
  assert.equal((await a.server.rpc("mesh.respond-permission", args)).code, "FORBIDDEN");
  assert.deepEqual(events.filter(event => event.requestId === request.id),
    [{ requestId: request.id, response: { behavior: "allow" } }]);
});

test("Paseo permission hooks and the host RPC relay non-tool decisions and reject replay", async t => {
  const { a, b, agent, meshTaskId, wakeups, events } = await pair(t);
  for (const kind of ["plan", "question", "mode", "other"]) {
    const request = { kind, id: "id-" + kind, name: "inspect", title: "Review " + kind, description: "Check" };
    await b.server.hook("agent.permission.before", { agent, request });
    await t.waitFor(() => assert.match(wakeups.at(-1)[0], new RegExp(kind)));
    const decision = kind === "question" ? "deny" : "allow";
    const args = { meshTaskId, permissionId: request.id, decision, reason: "later" };
    assert.deepEqual(await a.server.rpc("mesh.respond-permission", args), { ok: true });
    assert.deepEqual(events.at(-1), { requestId: request.id,
      response: decision === "allow" ? { behavior: decision } : { behavior: decision, message: "later" } });
    await b.server.hook("agent.permission.after", { agent, requestId: request.id });
    assert.equal((await a.server.rpc("mesh.respond-permission", args)).code, "FORBIDDEN");
  }
});

test("mesh.task-action shows only the delegated activity and cancels without archiving", async t => {
  const { a, b, commands, meshTaskId, events } = await pair(t);
  const action = (server, action) => server.rpc("mesh.task-action", { meshTaskId, action });
  assert.deepEqual(await action(a.server, "activity"), { entries: ["done", "wrong turn"] });
  for (const host of [a, b]) {
    const snapshots = [];
    const remove = await host.server.subscribe("mesh.events", ({ tasks }) => snapshots.push(tasks));
    assert.deepEqual(snapshots[0][0].git, git);
    await remove();
  }
  await assert.rejects(action(b.server, "cancel"), /outbound/i);
  assert.deepEqual(await action(a.server, "cancel"), { entries: [] });
  assert.deepEqual(commands.at(-1), [process.execPath, "agent", "stop", "remote"]);
  await assert.rejects(action(a.server, "cancel"));
  assert.ok(!events.includes("archive"));
});

test("all four notification outcomes preserve task access and Git refresh never repeats a permission alert", async t => {
  const outcomes = [
    { status: "sent", notificationId: "sent" }, { status: "suppressed", reason: "focused" },
    { status: "deduplicated" }, { status: "rate_limited" },
  ];
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(message));
  const { a, b, agent, meshTaskId, wakeups } = await pair(t, () => outcomes.shift());
  for (let i = 0; i < 4; i++) {
    const request = { kind: "question", id: "req-" + i, name: "tool", title: "Private prompt" };
    await b.server.hook("agent.permission.before", { agent, request });
    await t.waitFor(() => assert.equal(a.server.alerts.length, i + 1));
    await a.server.rpc("mesh.task-action", { meshTaskId, action: "activity" });
    assert.equal(a.server.alerts.length, i + 1);
    assert.equal(wakeups.length, i + 1);
    assert.doesNotMatch(JSON.stringify(a.server.alerts.at(-1)), /Private prompt/);
    assert.deepEqual(await a.server.rpc("mesh.respond-permission", {
      meshTaskId, permissionId: request.id, decision: "deny",
    }), { ok: true });
  }
  assert.deepEqual(outcomes, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /notification limit/);
});

test("a team plan is durable and visible before dispatch, with explicit dependencies and no extra work", async t => {
  const { a, execute, created } = await pair(t);
  const snapshots = [];
  const stop = await a.server.subscribe("mesh.events", snapshot => snapshots.push(snapshot));
  t.after(stop);
  const before = created.length;
  const plan = { title: "Release", members: [
    { id: "dev", role: "Implementation", peerId: "b", provider: "codex" },
    { id: "qa", role: "QA", peerId: "b", provider: "pi" },
  ], tasks: [
    { id: "build", memberId: "dev", title: "Build", projectId: "repo" },
    { id: "test", memberId: "qa", title: "Verify", projectId: "repo", requires: ["build"] },
  ] };
  const result = await execute("mesh_plan_run", plan);
  assert.equal(result.isError, false, result.text);
  await t.waitFor(() => assert.equal(snapshots.at(-1).runs?.length, 1));
  const [run] = snapshots.at(-1).runs;
  assert.equal(run.id, result.structuredContent.id);
  assert.equal(run.lead, "local-agent");
  assert.equal(run.tasks[0].state, "ready");
  assert.deepEqual(run.tasks[1].waiting, ["build"]);
  assert.equal(run.completed, 0);
  assert.equal(run.total, 2);
  assert.equal(created.length, before);
  const cyclic = structuredClone(plan);
  cyclic.tasks[0].requires = ["test"];
  assert.equal((await execute("mesh_plan_run", cyclic)).isError, true);
  assert.equal(snapshots.at(-1).runs.length, 1);
});

test("the operator reviews the exact scheduled run before releasing work", async t => {
  const {a,execute,created} = await pair(t);
  const snapshots = [], count = created.length;
  t.after(await a.server.subscribe("mesh.events", row => snapshots.push(row)));
  const proposal = await execute("mesh_plan_run", { title: "Ship API",
    schedule: { source: "Spec", digest: "a".repeat(64), maxParallel: 1,
      requirements: [{ id: "auth", text: "Login", criteria: ["invalid credentials rejected"] }] },
    members: [{ id: "dev", role: "Developer", peerId: "b", provider: "codex" }],
    tasks: [{ id: "login", projectId: "repo", title: "Implement login", memberId: "dev",
      baseCommit: "a".repeat(40), criteria: ["invalid credentials rejected"] }] });
  const request = { runId: proposal.structuredContent.id, revision: 1, action: "approve" };
  assert.equal((await a.server.rpc("mesh.plan-action", request)).ok, true);
  await t.waitFor(() => assert.equal(snapshots.at(-1).runs[0]?.approval, "approved"));
  assert.equal((await a.server.rpc("mesh.plan-action", request)).ok, false);
  assert.equal(created.length, count);
});

test("operator dispatch starts one eligible assignment and refuses a repeated start", async t => {
  const { a, execute, agent, created } = await pair(t);
  agent.refresh = async () => ({ agent: { id: "local-agent", workspaceId: null } });
  const plan = await execute("mesh_plan_run", {
    title: "Review", members: [{ id: "qa", role: "QA", peerId: "b" }],
    tasks: [{ id: "verify", memberId: "qa", title: "Verify", projectId: "repo" }],
  });
  const input = { runId: plan.structuredContent.id, revision: 1, taskId: "verify", prompt: "Run checks" };
  const count = created.length;
  assert.deepEqual(await a.server.rpc("mesh.start-assignment", input), { started: true });
  await assert.rejects(a.server.rpc("mesh.start-assignment", input));
  assert.equal(created.length, count + 2);
  const snapshots = [];
  t.after(await a.server.subscribe("mesh.events", row => snapshots.push(row)));
  const meshTaskId = snapshots.at(-1).runs[0].tasks[0].meshTaskId;
  await a.server.rpc("mesh.task-action", { meshTaskId, action: "cancel" });
  await t.waitFor(() => assert.ok(a.server.alerts.length));
  const params = { runId: input.runId, taskId: input.taskId, meshTaskId };
  assert.deepEqual(a.server.alerts.at(-1).data, params);
  assert.deepEqual(a.server.alerts.at(-1).open, { type: "screen", screenId: "mesh", params });
  assert.doesNotMatch(JSON.stringify(a.server.alerts), /Run checks|Verify/);
});

test("Paseo shows authorized competition, rejects stale decisions and removes revoked claims", async t => {
  const coordination = { authority: "a", projects: [{ peerId: "b", projectId: "repo", repositoryId: "checkout" }] };
  const { a, execute, created } = await pair(t, undefined, coordination);
  const snapshots = [];
  t.after(await a.server.subscribe("mesh.events", row => snapshots.push(row)));
  const conflict = await execute("mesh_spawn_task", { peerId: "b", projectId: "repo", title: "Other",
    createWorktree: { action: "branch-off", baseBranch: "a".repeat(40) }, writes: ["auth"], prompt: "Check" });
  assert.equal(conflict.isError, true);
  assert.equal(created.length, 2);
  await t.waitFor(() => assert.equal(snapshots.at(-1).coordination?.length, 2));
  const [owner, blocked] = snapshots.at(-1).coordination;
  assert.deepEqual(blocked.blockedBy, [owner.attempt]);
  const decision = { attempt: blocked.attempt, version: blocked.version, action: "split" };
  await a.server.rpc("mesh.coordinate", decision);
  await assert.rejects(a.server.rpc("mesh.coordinate", decision));
  assert.equal(snapshots.at(-1).coordination[1].decision, "split");
  assert.equal(created.length, 2);
  await a.server.update({ nodeTransport: "tcp", nodePort: a.node.server.address().port, allowedProjectIds: [] });
  await t.waitFor(() => assert.deepEqual(snapshots.at(-1).coordination, []));
});

test("only an unattended connection launches Codex Full Access in projects the worker shared with that caller", async t => {
  const { a, b, created, execute } = await pair(t, undefined, undefined, { preapproved: [], unmatched: "ask" });
  assert.equal(created[1].config.toolPolicy.unmatched, "deny");
  const lead = { local: "a", peerId: "b", service: "paseo" };
  const worker = { local: "b", peerId: "a", service: "paseo" };
  const seeded = (await a.server.rpc("mesh.links", { local: "a" })).links[0].requestId;
  await a.server.rpc("mesh.trust", { ...lead, action: "revoke", requestId: seeded });
  await assert.rejects(a.server.rpc("mesh.trust", { ...lead, action: "connect" }), /trust/);
  const { requestId, phase } = await a.server.rpc("mesh.trust", { ...lead, action: "connect", level: "unattended" });
  assert.equal(phase, "outgoing");
  const incoming = (await b.server.rpc("mesh.links", { local: "b" })).links.find(link => link.peerId === "a");
  assert.equal(incoming.level, "unattended");
  const approval = { ...worker, requestId, action: "approve" };
  await assert.rejects(b.server.rpc("mesh.trust", { ...approval, projects: ["other"] }));
  await b.server.rpc("mesh.trust", { ...approval, projects: ["repo"] });
  const spawn = key => execute("mesh_spawn_task", {
    peerId: "b", projectId: "repo", workspaceId: "ws", title: "Check", prompt: "Verify", idempotencyKey: key,
  });
  for (const key of ["first", "second"]) {
    const result = await spawn(key);
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(created.at(-1).config, { provider: "codex/test", modeId: "full-access" });
  }
  const access = { ...worker, action: "access", requestId };
  await b.server.rpc("mesh.trust", { ...access, projects: [] });
  const before = created.length;
  assert.equal((await spawn("unshared")).isError, true);
  assert.equal(created.length, before);
  await b.server.rpc("mesh.trust", { ...access, projects: ["repo"] });
  assert.equal((await spawn("resumed")).isError, false);
  assert.equal(created.at(-1).config.modeId, "full-access");
  b.node.faults.set("/mesh/a/mcp/paseo", { status: 403 });
  const denied = created.length;
  assert.equal((await spawn("denied")).isError, true);
  assert.equal(created.length, denied);
  b.node.faults.clear();
  await b.server.rpc("mesh.trust", { ...access, projects: ["repo"], level: "approval" });
  await assert.rejects(b.server.rpc("mesh.trust", { ...access, projects: ["repo"], level: "unattended" }));
  assert.equal((await spawn("lowered")).isError, false);
  assert.equal(created.at(-1).config.toolPolicy.unmatched, "deny");
  await b.server.rpc("mesh.trust", { ...worker, action: "revoke", requestId });
  assert.equal((await spawn("disconnected")).isError, true);
});

test("MS05-06: reject provider loss and revoked worktree creation before any native effect", async t => {
  const { b, paseo, execute, created } = await pair(t);
  const launch = key => execute("mesh_spawn_task", { peerId: "b", projectId: "repo",
    createWorktree: { action: "branch-off", baseBranch: "main" }, title: "Task", prompt: "Review", idempotencyKey: key });
  const available = paseo.providers.listAvailable;
  paseo.providers.listAvailable = async () => { throw new Error("unavailable"); };
  assert.equal((await launch("offline-tree")).isError, true);
  assert.equal(created.length, 2);
  let changed = false;
  paseo.providers.listAvailable = async () => {
    const link = (await b.server.rpc("mesh.links", { local: "b" })).links.find(item => item.peerId === "a");
    await b.server.rpc("mesh.trust", { local: "b", peerId: "a", service: link.service,
      action: "access", requestId: link.requestId, projects: [] });
    changed = true;
    return available();
  };
  assert.equal((await launch("revoked-tree")).isError, true);
  assert.ok(changed);
  assert.equal(created.length, 2);
});

test("a required interactive mode cannot start an unattended task", async t => {
  const { paseo, execute, created } = await pair(t);
  paseo.providers.listModes = async () => ({ modes: [{ id: "default" }] });
  const failed = await execute("mesh_spawn_task", { peerId: "b", projectId: "repo", workspaceId: "ws",
    title: "Interactive", prompt: "Test", idempotencyKey: "interactive" });
  assert.equal(failed.isError, true);
  assert.match(failed.text, /unattended/i);
  assert.equal(created.length, 2);
});

test("unexpected tool prompts are denied and the task reports a blocker without waiting for a user", async t => {
  const { a, b, agent, events, meshTaskId } = await pair(t);
  await b.server.hook("agent.permission.before", { agent, request: { kind: "tool", id: "tool1", name: "shell", title: "Run" } });
  assert.equal(events.find(e => e.requestId === "tool1")?.response.behavior, "deny");
  const updates = [];
  const stop = await a.server.subscribe("mesh.events", snapshot => updates.push(snapshot));
  t.after(stop);
  await t.waitFor(() => assert.equal(updates.at(-1).tasks.find(t => t.meshTaskId === meshTaskId).state, "failed"));
  assert.equal(updates.at(-1).tasks[0].pendingPermission, undefined);
});

test("automatic execution skips unusable models and creates a worktree with a signed-in alternate", async t => {
  const { b, paseo, execute, created } = await pair(t);
  await b.server.update({ nodeTransport: "tcp", nodePort: b.node.server.address().port,
    allowedProjectIds: ["repo"], defaultProvider: "codex", defaultModel: null });
  await t.waitFor(async () => assert.ok((await b.server.rpc("mesh.status")).ready));
  paseo.providers.listModels = async id => ({ models: id === "pi" ? [{ id: "native", isDefault: true }] : [] });
  for (const available of [true, false]) {
    paseo.providers.listAvailable = async () => ({ providers: [{ provider: "codex", available }, { provider: "pi", available: true }] });
    const result = await execute("mesh_spawn_task", { peerId: "b", projectId: "repo", title: "Auto", prompt: "Review",
      createWorktree: { action: "branch-off", baseBranch: "main" }, idempotencyKey: "automatic-" + available });
    assert.equal(result.isError, false, result.text);
    assert.equal(created.at(-1).config.provider, "pi/native");
  }
});
