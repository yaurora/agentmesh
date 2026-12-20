import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rename, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { InstallationIdentity, signAnchorEnvelope, startAnchorServer, verifyAnchorReply } from "@agentmesh/core";
import { deploymentTemplates, runCli } from "../src/index.js";

test("init-config and status expose no secrets and generated node settings support signed loopback MCP", async t => {
  const root = await mkdtemp(join(tmpdir(), "anchor-cli-"));
  let server: Awaited<ReturnType<typeof startAnchorServer>>;
  t.after(async () => {
    try { await server?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  const dir = join(root, "data");
  const op = await InstallationIdentity.open(join(root, "operator"));
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  await runCli(["init-config", "--data-dir", dir, "--peer-id", "anchor", "--operator", "operator=" + op.publicKey, "--port", "8791"], write);
  await runCli(["status", "--data-dir", dir], write);
  assert.equal(JSON.parse(lines[1]!).locked, false);
  const yaml = await readFile(join(dir, "agentmesh-node.yaml"), "utf8");
  assert.deepEqual(parse(yaml), { version: "v1alpha1", services: [{ type: "mcp", name: "anchor",
    target_url: "http://127.0.0.1:8791/mcp", target_auth_path: join(dir, "bridge.token") }] });
  server = await startAnchorServer({ dataDir: dir, port: 0, anchorPeerId: "anchor", operators: new Map([["operator", op.publicKey]]) });
  assert.equal(server.publicKey, JSON.parse(lines[0]!).publicKey);
  await runCli(["status", "--data-dir", dir], write);
  assert.equal(JSON.parse(lines[2]!).locked, true);
  const token = await readFile(join(dir, "bridge.token"), "utf8");
  for (const file of ["agentmesh-anchor.service", "org.agentmesh.anchor.plist", "cloudflare.sh", "node-resilient.sh", "anchor.json"]) {
    lines.push(await readFile(join(dir, file), "utf8"));
  }
  const visible = [yaml, ...lines].join("\n");
  assert.ok(!visible.includes(token));
  assert.doesNotMatch(visible, /Bearer|PRIVATE KEY|privateKeyPem/i);
  assert.match(visible, /agentmesh-one --tunnel cloudflare --no-join-token/);
  const resilient = lines.at(-2)!;
  assert.match(resilient, /--config '[^']+agentmesh-node\.yaml'/);
  assert.match(visible, /--bind-addr ""/);
  assert.match(visible, /--listen \/ip4\/0\.0\.0\.0\/udp\/0\/quic-v1/);
  assert.match(visible, /--listen \/ip4\/0\.0\.0\.0\/tcp\/0/);
  assert.match(visible, /--reachability private/);
  assert.match(visible, /--announce-private=false/);
  assert.match(visible, /--monitor-interval 15s/);
  async function rpc(method: string, params: object) {
    const res = await fetch("http://127.0.0.1:" + server.address.port + "/mcp", {
      method: "POST", headers: { authorization: "Bearer " + token, "x-peer-id": "operator", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json() as { result: { protocolVersion?: string; tools?: { name: string }[]; structuredContent?: unknown } }).result;
  }
  assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25" })).protocolVersion, "2025-11-25");
  assert.deepEqual(await rpc("ping", {}), {});
  const tools = (await rpc("tools/list", {})).tools;
  assert.equal(tools?.length, 19);
  for (const name of ["anchor_list_workers", "anchor_claim_verification", "anchor_submit_verdict"]) {
    assert.ok(tools.some(tool => tool.name === name));
  }
  assert.ok(tools.some(tool => tool.name === "anchor_list_goals"));
  assert.ok(tools.some(tool => tool.name === "anchor_readmit_worker"));
  const request = signAnchorEnvelope(op, { senderPeerId: "operator", targetPeerId: "anchor", operation: "anchor_submit_goal",
    payload: { repoId: "repo", baseCommit: "a".repeat(40), objective: "green", acceptanceCriteria: [], guardrails: { allowedEffectClasses: ["A"] } } });
  const reply = await rpc("tools/call", { name: request.operation, arguments: request });
  assert.ok(verifyAnchorReply(reply.structuredContent, { expectedRequestId: request.requestId, expectedTargetPeerId: "operator",
    expectedSenderPeerId: "anchor", expectedSenderPublicKey: server.publicKey }).ok);
});

test("init-config is exclusive and refuses deployment paths with traversal segments", async t => {
  const root = await mkdtemp(join(tmpdir(), "anchor-init-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const op = await InstallationIdentity.open(join(root, "operator"));
  const dir = join(root, "config");
  const init = ["init-config", "--data-dir", dir, "--peer-id", "anchor", "--operator", "operator=" + op.publicKey];
  await runCli(init, () => {});
  const original = await readFile(join(dir, "anchor.json"));
  await assert.rejects(runCli([...init, "--port", "4444"], () => {}), /overwrite/);
  assert.deepEqual(await readFile(join(dir, "anchor.json")), original);
  assert.throws(() => deploymentTemplates(dir + "/../elsewhere"));
  assert.throws(() => deploymentTemplates(dir, dir + "/../bin/anchor"));
  if (process.platform !== "win32") {
    for (const name of ["anchor.json", "agentmesh-node.yaml", ...Object.keys(deploymentTemplates(dir))]) {
      assert.equal((await stat(join(dir, name))).mode & 0o777, 0o600);
    }
  }
});

test("CLI refuses accessible data directories, permissive configuration and symlinked pins",
  { skip: process.platform === "win32" }, async t => {
    const root = await mkdtemp(join(tmpdir(), "anchor-modes-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const op = await InstallationIdentity.open(join(root, "operator"));
    const dir = join(root, "data");
    const config = join(dir, "anchor.json");
    const args = ["--data-dir", dir];
    const init = ["init-config", ...args, "--peer-id", "anchor", "--operator", "operator=" + op.publicKey];
    await runCli(init, () => {});
    const denied = { code: "PERMISSIONS", status: 403 };
    const status = () => runCli(["status", ...args], () => {});
    await chmod(dir, 0o755);
    await assert.rejects(status(), denied);
    await assert.rejects(runCli(init, () => {}), denied);
    await chmod(dir, 0o700);
    await chmod(config, 0o644);
    await assert.rejects(status(), denied);
    await chmod(config, 0o600);
    await rename(config, config + ".owner");
    await symlink(config + ".owner", config);
    await assert.rejects(status(), denied);
  });

test("MS08 invalid Raft pins block startup before serving the local ledger", async t => {
  const root = await mkdtemp(join(tmpdir(), "anchor-raft-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "anchor");
  const op = await InstallationIdentity.open(join(root, "op"));
  const args = ["--data-dir", dir];
  await runCli(["init-config", ...args, "--peer-id", "anchor", "--operator", "op=" + op.publicKey], () => {});
  const { writeOwnerFile } = await import("@agentmesh/core");
  await writeOwnerFile(join(dir, "raft.json"), { voters: [] });
  const output: string[] = [];
  const write = (line: string) => output.push(line);
  for (const command of ["start", "bind-raft", "status"]) {
    await assert.rejects(runCli([command, ...args], write, AbortSignal.abort()), { code: "INVALID_RESPONSE" });
  }
  assert.deepEqual(output, []);
});
