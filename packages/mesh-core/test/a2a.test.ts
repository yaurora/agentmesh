import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startInspectionBridge } from "../src/index.js";
import { MemoryHost, startNode } from "./seam.js";

async function backend(t: TestContext) {
  const node = await startNode(t, "tcp");
  const { dataDir, client } = node;
  await client.refresh();
  const host = new MemoryHost();
  const bridge = await startInspectionBridge({ client, host, dataDir, port: 0, allowedProjectIds: ["alpha"] });
  t.after(() => bridge.close());
  const token = await readFile(join(dataDir, "bridge.token"), "utf8");
  const root = "http://127.0.0.1:" + bridge.address.port + "/a2a";
  const headers = { authorization: "Bearer " + token, "content-type": "application/json", "a2a-version": "1.0" };
  return { node, root, headers, token, port: bridge.address.port };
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

async function external(t: TestContext, invoke: RequestListener, streaming = false) {
  const node = await startNode(t, "tcp");
  const server = createServer((req, res) => {
    if (req.url === "/a2a/.well-known/agent-card.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        supportedInterfaces: [{ url: "http://127.0.0.1/a2a/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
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
