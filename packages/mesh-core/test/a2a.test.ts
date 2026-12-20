import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { A2AClient, MeshTaskStore, TaskCoordinator, startInspectionBridge, type PeerAccess } from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

async function backend(t: TestContext, host = new MemoryHost(), access?: PeerAccess) {
  const node = await startNode(t, "tcp");
  const { dataDir, client } = node;
  await client.refresh();
  const tasks = new TaskCoordinator({ client, host, serviceName: "coding", allowedProjectIds: ["alpha"], access, store: await MeshTaskStore.open(dataDir) });
  t.after(() => tasks.stop());
  const bridge = await startInspectionBridge({ client, host, tasks, dataDir, port: 0, allowedProjectIds: ["alpha"], access });
  t.after(() => bridge.close());
  const token = await readFile(join(dataDir, "bridge.token"), "utf8");
  const root = "http://127.0.0.1:" + bridge.address.port + "/a2a";
  const headers = { authorization: "Bearer " + token, "content-type": "application/json", "a2a-version": "1.0" };
  return { node, root, host, tasks, headers, token, port: bridge.address.port };
}

test("the bearer-protected 1.0 Agent Card advertises only allowed project IDs and rewritable interfaces", async t => {
  const { root, headers, token } = await backend(t);
  const address = root + "/.well-known/agent-card.json";
  assert.equal((await fetch(address)).status, 401);
  const res = await fetch(address, { headers });
  assert.equal(res.status, 200);
  const card = await res.json() as { supportedInterfaces: unknown[]; skills: { id: string }[] };
  assert.deepEqual(card.supportedInterfaces, [{ url: root, protocolBinding: "JSONRPC", protocolVersion: "1.0" }]);
  assert.deepEqual(card.skills.map((item: { id: string }) => item.id), ["code-task:alpha"]);
  assert.doesNotMatch(JSON.stringify(card), /private|beta|remoteOrigin|pair|secret|Bearer/);
  assert.ok(!JSON.stringify(card).includes(token));
});

async function external(t: TestContext, invoke: RequestListener, streaming = false, protocolBinding = "JSONRPC") {
  const node = await startNode(t, "tcp");
  const server = createServer((req, res) => {
    if (req.url === "/a2a/.well-known/agent-card.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        supportedInterfaces: [{ url: "http://127.0.0.1/a2a/rpc", protocolBinding, protocolVersion: "1.0" }],
        capabilities: { streaming },
      }));
    } else invoke(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  });
  const address = server.address()!;
  assert.ok(typeof address !== "string");
  node.a2a.set("/mesh/builder/a2a/coding", { port: address.port, token: "external" });
  await node.client.refresh();
  return node;
}

const input = { peerId: "builder", serviceName: "coding", prompt: "check logs" };

test("outbound 1.0 follows a rewritten interface through mTLS and polls a third-party task", async t => {
  const methods: string[] = [];
  const node = await external(t, async (req, res) => {
    assert.equal(req.url, "/a2a/rpc");
    assert.equal(req.headers["a2a-version"], "1.0");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id, params } = JSON.parse(body);
    methods.push(method);
    const task = { id: "ops-1", contextId: "job", status: { state: "TASK_STATE_WORKING" } };
    const result = method === "SendMessage"
      ? { task }
      : { ...task, status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "logs", parts: [{ text: "healthy" }] }] };
    if (method === "SendMessage") {
      assert.equal(params.message.role, "ROLE_USER");
      assert.equal(params.message.parts[0].text, "check logs");
      assert.equal(params.configuration.returnImmediately, true);
    } else assert.equal(params.id, "ops-1");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const updates = [];
  for await (const row of node.client.delegateA2A(input, new AbortController().signal)) updates.push(row);
  assert.deepEqual(methods, ["SendMessage", "GetTask"]);
  assert.deepEqual(updates.map(row => row.state), ["working", "completed"]);
  assert.equal(updates[1]?.lastSummary, "healthy");
  assert.ok(node.requests.includes("/mesh/builder/a2a/coding/.well-known/agent-card.json"));
});

test("an external stream that ends mid-task switches to GetTask without resubmission", async t => {
  const methods: string[] = [];
  const node = await external(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    methods.push(method);
    const task = { id: "ops-2", contextId: "ctx", status: { state: "TASK_STATE_SUBMITTED" } };
    if (method === "SendStreamingMessage") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (result: object) => "data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\r\n\r\n";
      res.write(event({ task }));
      res.end(event({ statusUpdate: { taskId: task.id, contextId: "ctx", status: { state: "TASK_STATE_WORKING" } } }));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { ...task, status: { state: "TASK_STATE_FAILED" } } }));
  }, true);
  const states = [];
  for await (const row of node.client.delegateA2A(input, new AbortController().signal)) states.push(row.state);
  assert.deepEqual(states, ["submitted", "working", "failed"]);
  assert.deepEqual(methods, ["SendStreamingMessage", "GetTask"]);
});

function rpc(endpoint: Awaited<ReturnType<typeof backend>>, method: string, params: object, peerId = "sender") {
  return fetch(endpoint.root, { method: "POST", headers: {
    ...endpoint.headers, ...(peerId ? { "x-peer-id": peerId } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method, params }) });
}

function send(projectId = "alpha") {
  return {
    configuration: { returnImmediately: true },
    message: { messageId: "req-1", role: "ROLE_USER", parts: [{ text: "Review." }], metadata: { projectId } },
  };
}

test("only accepted machines reach the bridge, each limited to the projects shared with it", async t => {
  const shares = new Map([["sender", ["alpha"]], ["reviewer", [] as string[]]]);
  const peer = await backend(t, new MemoryHost(), { admits: id => shares.has(id), projectsFor: id => shares.get(id) ?? [], canExecute: id => id === "sender" });
  const card = async (peerId: string) => (await (await fetch(peer.root + "/.well-known/agent-card.json",
    { headers: { ...peer.headers, "x-peer-id": peerId } })).json() as { skills: { id: string }[] }).skills.map(skill => skill.id);
  assert.deepEqual(await card("sender"), ["code-task:alpha"]);
  assert.deepEqual(await card("reviewer"), []);
  assert.deepEqual(await card("stranger"), []);
  const mcp = (peerId: string, name: string) => fetch(peer.root.replace(/\/a2a$/, "/mcp"), { method: "POST",
    headers: { ...peer.headers, accept: "application/json, text/event-stream", "x-peer-id": peerId },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
  const refused = await mcp("stranger", "mesh_list_projects");
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /Connect to this machine first/);
  assert.equal((await mcp("stranger", "mesh_spawn_agent")).status, 403);
  assert.equal((await mcp("reviewer", "mesh_list_projects")).status, 200);
  assert.equal((await rpc(peer, "SendMessage", send(), "stranger")).status, 403);
  assert.equal((await rpc(peer, "SendMessage", send(), "reviewer")).status, 403);
  assert.deepEqual(peer.host.created, []);
  assert.equal((await rpc(peer, "SendMessage", send())).status, 200);
  assert.deepEqual(peer.host.created, ["alpha"]);
});

test("submit, poll and complete only through a valid peer and allowed project", async t => {
  const peer = await backend(t);
  assert.equal((await rpc(peer, "SendMessage", send("private"))).status, 403);
  assert.equal((await rpc(peer, "SendMessage", send(), "")).status, 403);
  const response = await rpc(peer, "SendMessage", send());
  const { result: { task } } = JSON.parse(await response.text());
  assert.equal(task.status.state, "TASK_STATE_WORKING");
  assert.deepEqual(peer.host.created, ["alpha"]);
  assert.equal((await rpc(peer, "GetTask", { id: task.id }, "stranger")).status, 403);
  await peer.tasks.settle("agent-1", "completed", "Reviewed");
  const result = JSON.parse(await (await rpc(peer, "GetTask", { id: task.id })).text()).result;
  assert.equal(result.status.state, "TASK_STATE_COMPLETED");
  assert.equal(result.artifacts[0].parts[0].text, "Reviewed");
});

test("two mesh nodes stream submission, work and completion without polling", async t => {
  const peer = await backend(t);
  const caller = await startNode(t, "tcp", "sender");
  await caller.client.refresh();
  caller.a2a.set("/mesh/builder/a2a/coding", peer);
  const updates = caller.client.delegateA2A({ ...input, projectId: "alpha" }, new AbortController().signal);
  const first = await updates.next();
  assert.equal(first.value?.state, "submitted");
  assert.equal((await updates.next()).value?.state, "working");
  await peer.tasks.settle("agent-1", "completed", "Finished");
  const last = await updates.next();
  assert.equal(last.value?.state, "completed");
  assert.equal(last.value?.lastSummary, "Finished");
  assert.ok((await updates.next()).done);
  assert.equal(caller.requests.filter(path => path === "/mesh/builder/a2a/coding").length, 1);
});

test("completed tasks include bounded worktree diff stats and patch without credential paths or secrets", async t => {
  const { dataDir: cwd } = await startNode(t, "tcp");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(cwd, "main.ts"), "const answer = 0;\n");
  await writeFile(join(cwd, ".env"), "old");
  git("add", "main.ts", ".env");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
  const host = new class extends MemoryHost {
    override async listProjects() { return [{ projectId: "alpha", name: "alpha", rootPath: cwd, remoteOrigin: "secret" }]; }
    override async listWorkspaces() { return [{ projectId: "alpha", workspaceId: "worktree-1", name: "work", cwd, branch: "main" }]; }
  }();
  const peer = await backend(t, host);
  const { result: { task } } = JSON.parse(await (await rpc(peer, "SendMessage", send())).text());
  await writeFile(join(cwd, "main.ts"), "const answer = 42;\nconst password = 'private';\n");
  await writeFile(join(cwd, ".env"), "never-include");
  await peer.tasks.settle("agent-1", "completed", "Done. Bearer very-secret-token");
  const { result } = JSON.parse(await (await rpc(peer, "GetTask", { id: task.id })).text());
  const diff = result.artifacts[1].parts[0].data;
  assert.equal(diff.headSha, git("rev-parse", "HEAD"));
  assert.equal(diff.branch, "main");
  assert.deepEqual(diff.stats, { files: 1, additions: 2, deletions: 1 });
  assert.match(diff.patch, /answer = 42/);
  assert.ok(Buffer.byteLength(diff.patch) <= 32768);
  assert.doesNotMatch(JSON.stringify(result), /never-include|private|very-secret-token|\.env/);
});

test("an HTTP+JSON peer returns a task through the rewritten REST path", async t => {
  const routes: string[] = [];
  const node = await external(t, (req, res) => {
    routes.push(req.method + " " + req.url);
    const task = { id: "run-3", contextId: "ctx", status: { state: "TASK_STATE_WORKING" } };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.method === "POST" ? { task } : { ...task, status: { state: "TASK_STATE_COMPLETED" } }));
  }, false, "HTTP+JSON");
  const states = [];
  for await (const row of node.client.delegateA2A(input, new AbortController().signal)) states.push(row.state);
  assert.deepEqual(states, ["working", "completed"]);
  assert.deepEqual(routes, ["POST /a2a/rpc/message:send", "GET /a2a/rpc/tasks/run-3"]);
});

test("HTTP+JSON cancellation uses the scoped task resource and checks the returned ID", async t => {
  const routes: string[] = [];
  const node = await external(t, (req, res) => {
    routes.push(req.method + " " + req.url);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "run-3", status: { state: "TASK_STATE_CANCELED" } }));
  }, false, "HTTP+JSON");
  const cancel = (taskId: string) => node.client.delegateA2A({
    peerId: input.peerId, serviceName: input.serviceName, taskId, cancel: true,
  }, new AbortController().signal);
  const states = [];
  for await (const row of cancel("run-3")) states.push(row.state);
  assert.deepEqual(states, ["canceled"]);
  assert.deepEqual(routes, ["POST /a2a/rpc/tasks/run-3:cancel"]);
  await assert.rejects(cancel("run-4").next(), { code: "INVALID_RESPONSE" });
});

test("canceling a task stops only its owned agent and preserves workspace history", async t => {
  const peer = await backend(t);
  const { result: { task } } = JSON.parse(await (await rpc(peer, "SendMessage", send())).text());
  const { result } = JSON.parse(await (await rpc(peer, "CancelTask", { id: task.id })).text());
  assert.equal(result.status.state, "TASK_STATE_CANCELED");
  assert.deepEqual(peer.host.stopped, [["agent-1", false]]);
});

test("an input-required stream wakes the caller for a decision, then resumes and wakes on completion", async t => {
  const peer = await backend(t);
  const sender = await startNode(t, "tcp", "sender");
  sender.a2a.set("/mesh/builder/a2a/coding", peer);
  await sender.client.refresh();
  const store = await MeshTaskStore.open(sender.dataDir);
  const host = new MemoryHost();
  const tasks = new TaskCoordinator({ store, host, client: sender.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(sender.client, tasks);
  t.after(() => { outbound.dispose(); tasks.stop(); });
  const { meshTaskId } = await outbound.call({ ...input, projectId: "alpha" }, "local-agent");
  await assert.rejects(tasks.receive("builder", "mesh_deliver_callback", {
    meshTaskId, seq: 99, state: "completed", lastSummary: "wrong protocol",
  }), { code: "FORBIDDEN" });
  await peer.tasks.permission("agent-1", { permissionId: "ask", kind: "tool", toolName: "edit" });
  await t.waitFor(() => assert.equal(store.get(meshTaskId)?.state, "input_required"));
  assert.equal(store.get(meshTaskId)?.pendingPermission?.permissionId, "ask");
  assert.equal(host.wakeups.length, 1);
  await assert.rejects(outbound.respondPermission({ meshTaskId, permissionId: "wrong", decision: "allow" }));
  await outbound.respondPermission({ meshTaskId, permissionId: "ask", decision: "deny", reason: "Skip" });
  assert.deepEqual(peer.host.decisions, [["agent-1", "ask", "deny", "Skip"]]);
  await peer.tasks.settle("agent-1", "completed", "Edit skipped");
  await t.waitFor(() => assert.equal(store.get(meshTaskId)?.state, "completed"));
  assert.deepEqual(host.wakeups[1], ["local-agent", "Edit skipped"]);
});

test("a ready snapshot cannot mask a node readiness drop during A2A polling", async t => {
  let calls = 0;
  const node = await external(t, async (req, res) => {
    calls++;
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id } = JSON.parse(body);
    const task = { id: "job", status: { state: "TASK_STATE_WORKING" } };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { task } }));
  });
  const updates = node.client.delegateA2A(input, new AbortController().signal);
  assert.equal((await updates.next()).value?.state, "working");
  node.faults.set("/readyz", { status: 503 });
  await assert.rejects(updates.next(), { code: "UNREADY" });
  assert.equal(calls, 1);
  assert.deepEqual([...new Set(node.scoped)], ["a2a://coding"]);
  assert.equal(node.grants.size, 0);
});

test("an A2A token for a different provider is revoked before fetching the card", async t => {
  const node = await startNode(t, "tcp");
  await node.client.refresh();
  node.faults.set("/oauth/token", { status: 200, body: {
    issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit", token_type: "Bearer",
    access_token: "c2VjcmV0", expires_in: 120, target_peer_id: "other",
  } });
  node.faults.set("/oauth/revoke", { status: 200 });
  const updates = node.client.delegateA2A(input, new AbortController().signal);
  await assert.rejects(updates.next(), /target peer/i);
  assert.equal(node.requests.at(-1), "/oauth/revoke");
  assert.ok(!node.requests.some(path => path.includes("/a2a/")));
});

test("a temporary A2A gateway outage resumes GetTask without another submission", async t => {
  const methods: string[] = [];
  const node = await external(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    methods.push(method);
    if (methods.length === 2) return res.writeHead(503).end();
    const task = { id: "existing", status: { state: methods.length === 1 ? "TASK_STATE_WORKING" : "TASK_STATE_COMPLETED" } };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: method === "SendMessage" ? { task } : task }));
  });
  const store = await MeshTaskStore.open(node.dataDir);
  const host = new MemoryHost();
  const tasks = new TaskCoordinator({ store, host, client: node.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(node.client, tasks);
  t.after(() => { outbound.dispose(); tasks.stop(); });
  const { meshTaskId } = await outbound.call(input, "local-agent");
  await t.waitFor(() => {
    assert.equal(methods.length, 2);
    assert.equal(node.grants.size, 0);
  });
  await t.waitFor(() => {
    outbound.reconcile();
    assert.equal(store.get(meshTaskId)?.state, "completed");
  });
  assert.deepEqual(methods, ["SendMessage", "GetTask", "GetTask"]);
  assert.equal(host.wakeups.length, 1);
});

test("reconciliation notices a peer resolving input without waking twice for the same request", async t => {
  const methods: string[] = [];
  let completed = false;
  const node = await external(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    methods.push(method);
    const task = { id: "existing", status: completed ? { state: "TASK_STATE_COMPLETED" } : {
      state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Approve?" }],
        metadata: { permission: { kind: "tool", permissionId: "ask", toolName: "edit" } } },
    } };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: method === "SendMessage" ? { task } : task }));
  });
  const store = await MeshTaskStore.open(node.dataDir);
  const host = new MemoryHost();
  const tasks = new TaskCoordinator({ store, host, client: node.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(node.client, tasks);
  t.after(() => { outbound.dispose(); tasks.stop(); });
  const { meshTaskId } = await outbound.call(input, "local-agent");
  assert.equal(store.get(meshTaskId)?.pendingPermission?.permissionId, "ask");
  await t.waitFor(() => {
    if (methods.length === 1) outbound.reconcile();
    assert.equal(methods.length, 2);
    assert.equal(node.grants.size, 0);
  });
  assert.equal(host.wakeups.length, 1);
  completed = true;
  await t.waitFor(() => {
    outbound.reconcile();
    assert.equal(store.get(meshTaskId)?.state, "completed");
  });
  assert.equal(store.get(meshTaskId)?.pendingPermission, undefined);
  assert.deepEqual(methods, ["SendMessage", "GetTask", "GetTask"]);
  assert.equal(host.wakeups.length, 2);
});

test("MS06-04/07: a sender's A2A message ID binds the original instructions", async t => {
  const peer = await backend(t);
  const submit = async (params: ReturnType<typeof send>) => {
    const response = await rpc(peer, "SendMessage", params);
    assert.equal(response.status, 200);
    return JSON.parse(await response.text()).result.task.id;
  };
  const id = await submit(send());
  assert.equal(await submit(send()), id);
  const before = peer.tasks.store.get(id);
  assert.ok(before);
  const changed = send();
  changed.message.parts[0]!.text = "Replace the original work";
  assert.equal((await rpc(peer, "SendMessage", changed)).status, 409);
  assert.deepEqual(peer.tasks.store.get(id), before);
  assert.equal(peer.host.spawns.length, 1);
});

test("MS06-06: a lost first A2A response stays tied to one durable operation across restart", async t => {
  let sends = 0;
  const node = await external(t, async (req, res) => {
    for await (const _ of req) { /* request accepted */ }
    sends++;
    res.writeHead(503).end();
  });
  const request = { ...input, idempotencyKey: "delegation-1" };
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = await MeshTaskStore.open(node.dataDir);
    const tasks = new TaskCoordinator({ store, host: new MemoryHost(), client: node.client, allowedProjectIds: [], serviceName: "coding" });
    const outbound = new A2AClient(node.client, tasks);
    try {
      await assert.rejects(outbound.call(request, "caller"));
      assert.equal(store.list().length, 1);
      assert.equal(store.list()[0]?.state, "submitted");
      assert.ok(store.list()[0]?.requestDigest);
      await assert.rejects(outbound.call({ ...request, prompt: "different" }, "caller"), { code: "CONFLICT" });
    } finally { outbound.dispose(); tasks.stop(); }
  }
  assert.equal(sends, 1);
});

test("MS06-06: concurrent keyless A2A calls cannot duplicate an unconfirmed launch", async t => {
  let sends = 0;
  const node = await external(t, async (req, res) => {
    for await (const _ of req) { /* request accepted */ }
    sends++;
    res.writeHead(503).end();
  });
  const store = await MeshTaskStore.open(node.dataDir);
  const tasks = new TaskCoordinator({ store, host: new MemoryHost(), client: node.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(node.client, tasks);
  try {
    await Promise.allSettled([outbound.call(input, "caller"), outbound.call(input, "caller")]);
    assert.equal(sends, 1);
    assert.equal(store.list().length, 1);
  } finally { outbound.dispose(); tasks.stop(); }
});

test("MS06-06: an A2A discovery failure permits the original key to be sent once after recovery", async t => {
  let sends = 0;
  const node = await external(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    sends++;
    res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: {
      task: { id: "receipt", contextId: "job", status: { state: "TASK_STATE_COMPLETED" } },
    } }));
  });
  const store = await MeshTaskStore.open(node.dataDir);
  const tasks = new TaskCoordinator({ store, host: new MemoryHost(), client: node.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(node.client, tasks);
  const submit = () => outbound.call({ ...input, idempotencyKey: "same" }, "caller");
  try {
    const path = "/mesh/builder/a2a/coding";
    const target = node.a2a.get(path)!;
    node.a2a.delete(path);
    await assert.rejects(submit());
    node.a2a.set(path, target);
    assert.deepEqual(await submit(), await submit());
    assert.equal(sends, 1);
  } finally { outbound.dispose(); tasks.stop(); }
});

test("MS03-04: a project-only receiver exposes no execution skills and rejects launch", async t => {
  const peer = await backend(t, new MemoryHost(), { admits: () => true, projectsFor: () => ["alpha"] });
  const card = await fetch(peer.root + "/.well-known/agent-card.json", { headers: { ...peer.headers, "x-peer-id": "sender" } });
  assert.deepEqual((await card.json() as { skills: unknown[] }).skills, []);
  assert.equal((await rpc(peer, "SendMessage", send())).status, 403);
  assert.deepEqual(peer.host.created, []);
});

test("MS06-06: a confirmed A2A refusal remains a refusal on keyed replay", async t => {
  let sends = 0;
  const node = await external(t, async (req, res) => {
    for await (const _ of req) { /* received */ }
    sends++;
    res.writeHead(403).end();
  });
  const store = await MeshTaskStore.open(node.dataDir);
  const tasks = new TaskCoordinator({ store, host: new MemoryHost(), client: node.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(node.client, tasks);
  const submit = () => outbound.call({ ...input, idempotencyKey: "denied" }, "caller");
  try {
    await assert.rejects(submit(), { status: 403 });
    await assert.rejects(submit(), { status: 403 });
    assert.equal(sends, 1);
    assert.equal(store.list()[0]?.state, "failed");
  } finally { outbound.dispose(); tasks.stop(); }
});

test("unattended A2A delegation denies a tool request and terminates without a pending human decision", async t => {
  const decisions: string[] = [];
  const node = await external(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, params } = JSON.parse(body);
    const decision = params.message?.metadata?.decision;
    if (decision) decisions.push(decision);
    const task = { id: "existing", status: decision ? { state: "TASK_STATE_FAILED" } : {
      state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Approve?" }],
        metadata: { permission: { kind: "tool", permissionId: "ask", toolName: "edit" } } },
    } };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { task } }));
  });
  const store = await MeshTaskStore.open(node.dataDir);
  const host = new MemoryHost();
  const tasks = new TaskCoordinator({ store, host, client: node.client, allowedProjectIds: [], serviceName: "coding" });
  const outbound = new A2AClient(node.client, tasks, { unattended: true });
  t.after(() => { outbound.dispose(); tasks.stop(); });
  const { meshTaskId } = await outbound.call(input, "local-agent");
  assert.deepEqual(decisions, ["deny"]);
  assert.equal(store.get(meshTaskId)?.state, "failed");
  assert.equal(store.get(meshTaskId)?.pendingPermission, undefined);
  assert.match(store.get(meshTaskId)?.lastSummary ?? "", /Task blocked/);
});
