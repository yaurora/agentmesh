import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { startNode } from "../packages/mesh-core/dist/test/seam.js";
import { check, serve } from "../scripts/m0.mjs";

async function fixture(t, transport, expected = "sender") {
  const node = await startNode(t, transport, "sender");
  const events = [];
  const server = await serve(node.dataDir, expected, event => events.push(event), 0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const token = await readFile(join(node.dataDir, "bridge.token"), "utf8");
  const port = server.address().port;
  node.targets.set("/mesh/builder/mcp/m0-mcp", { port, token });
  node.a2a.set("/mesh/builder/a2a/m0-a2a", { port, token });
  const config = { dataDir: node.dataDir, transport };
  if (transport === "tcp") config.port = node.server.address().port;
  return { node, config, events, token, url: "http://127.0.0.1:" + port };
}

test("M0 checks authenticated MCP, rewritten card and A2A with and without a conflicting peer header", async t => {
  const { node, config, events, token } = await fixture(t, "tcp");
  const supplied = [];
  node.server.prependListener("request", req => {
    if (req.url.startsWith("/mesh/builder/")) supplied.push(req.headers["x-peer-id"]);
  });
  const report = await check(config, "builder");
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks.map(row => row.operation), ["mcp", "card", "a2a", "mcp", "card", "a2a"]);
  assert.ok(report.checks.every(row => row.ok && row.ms >= 0));
  assert.deepEqual(supplied, [...Array(5).fill(undefined), ...Array(5).fill("builder")]);
  assert.equal(events.length, 10);
  assert.ok(events.every(row => row.bearer && row.peer === "expected"));
  assert.ok(!JSON.stringify({ report, events }).includes(token));
});

test("M0 CLI checks the Unix node and exits nonzero on policy denial", { skip: process.platform === "win32" }, async t => {
  const { config, node } = await fixture(t, "unix");
  const run = () => promisify(execFile)(process.execPath, ["scripts/m0.mjs", "check", config.dataDir, "builder"]);
  assert.equal(JSON.parse((await run()).stdout).ok, true);
  node.faults.set("/mesh/builder/mcp/m0-mcp", { status: 403, body: "private" });
  await assert.rejects(run(), error => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).checks[0].status, 403);
    assert.doesNotMatch(error.stdout + error.stderr, /private/);
    return true;
  });
});

test("M0 fails closed on a wrong peer, bad bearer and an unrewritten card", async t => {
  const { config, node, events, token } = await fixture(t, "tcp", "other");
  const report = await check(config, "builder");
  assert.equal(report.ok, false);
  assert.ok(report.checks.every(row => !row.ok && row.status === 403));
  assert.ok(events.some(row => row.peer === "unexpected"));
  node.targets.get("/mesh/builder/mcp/m0-mcp").token = "invalid";
  node.faults.set("/mesh/builder/a2a/m0-a2a/.well-known/agent-card.json", { status: 200,
    body: { supportedInterfaces: [{ protocolVersion: "1.0", protocolBinding: "JSONRPC", url: "http://127.0.0.1/a2a" }] } });
  const rejected = await check(config, "builder");
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.checks.map(row => row.operation), ["mcp", "card", "mcp", "card"]);
  assert.ok(rejected.checks.every(row => !row.ok));
  assert.ok(events.some(row => !row.bearer));
  assert.ok(!JSON.stringify({ rejected, events }).includes(token));
});

test("M0 requires bearer on local card probes and never logs claim values or request bodies", async t => {
  const { url, events, token, config, node } = await fixture(t, "tcp");
  const card = url + "/a2a/.well-known/agent-card.json";
  assert.equal((await fetch(card)).status, 401);
  const headers = { authorization: "Bearer " + token, "x-oidc-subject": "private-subject", "x-roles": "private-role" };
  assert.equal((await fetch(card, { headers })).status, 200);
  const body = JSON.stringify({ id: 1, jsonrpc: "2.0", method: "GetTask", params: { id: "private-body" } });
  assert.equal((await fetch(url + "/a2a", { method: "POST", headers, body })).status, 403);
  assert.equal(events.at(-1).peer, "missing");
  assert.ok(events.at(-1).headers.includes("x-oidc-subject"));
  assert.doesNotMatch(JSON.stringify(events), /private-|Bearer/);
  node.faults.set("/readyz", { status: 503 });
  await assert.rejects(check(config, "builder"), { code: "UNREADY" });
  assert.ok(!node.requests.some(path => path.startsWith("/mesh/builder/")));
});
