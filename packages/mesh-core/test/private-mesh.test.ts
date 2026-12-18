import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgentMeshClient, diagnoseNode, MeshError, startPrivateMesh } from "../src/index.js";

const binaries = process.env.AGENTMESH_STOCK_BIN_DIR;
const stock = { skip: !binaries || process.platform === "win32" };

async function profile(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "am-private-"));
  const root = join(dir, "private");
  const abort = new AbortController();
  const options = { root, signal: abort.signal, nodePath: join(binaries ?? dir, "agentmesh-node"),
    onePath: join(binaries ?? dir, "agentmesh-one") };
  const runs: Awaited<ReturnType<typeof startPrivateMesh>>[] = [];
  t.after(async () => {
    abort.abort();
    for (const run of runs) await run.stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function start(input = options) {
    const run = await startPrivateMesh(input);
    runs.push(run);
    return run;
  }
  return { root, dir, abort, options, start };
}

test("stock private network starts attached on loopback and reopens with the same hub and peer", stock, async t => {
  const f = await profile(t);
  const first = await f.start();
  const client = new AgentMeshClient({ dataDir: first.dataDir });
  t.after(() => client.stop());
  const mesh = await client.meshInfo();
  assert.equal(mesh?.peer_id, first.peerId);
  assert.equal(mesh?.attached_routers.length, 1);
  const addresses = (await client.networkInfo())!.listen_addresses;
  const listeners = addresses.filter(ma => ma !== "/p2p-circuit");
  assert.ok(listeners.length);
  for (const ma of listeners) assert.match(ma, /^\/ip4\/127\.0\.0\.1\/tcp\//);
  assert.equal(await readFile(first.configPath, "utf8"), "version: v1alpha1\nservices: []\n");
  const checks = await diagnoseNode(client, { bridgePort: 7123, tokenPath: join(f.root, "bridge.token"),
    mcpServiceName: "dev", a2aServiceName: "dev-chat" }, first.configPath);
  assert.deepEqual(checks.find(row => row.check === "a2a://dev-chat"), {
    check: "a2a://dev-chat", ok: false, detail: "A2A is unavailable on this node. MCP is checked separately.",
  });
  assert.equal((await stat(f.root)).mode & 0o777, 0o700);
  for (const file of ["hub/agentmesh.db", "node/agent.db", "hub/admin-token"]) {
    assert.equal((await stat(join(f.root, file))).mode & 0o777, 0o600);
  }
  assert.equal((await stat(first.configPath)).mode & 0o777, 0o600);
  assert.ok(!(await readdir(f.root)).includes("bootstrap-token"));
  const binding = await readFile(join(f.root, "profile.json"), "utf8");
  assert.doesNotMatch(binding, /mesh[-_](bt-|adm_|tok_)/);
  await assert.rejects(f.start(), MeshError);
  await first.stop();
  await first.stop();
  const second = await f.start();
  assert.equal(second.peerId, first.peerId);
  assert.equal(await readFile(join(f.root, "profile.json"), "utf8"), binding);
  const reopened = new AgentMeshClient({ dataDir: second.dataDir });
  t.after(() => reopened.stop());
  assert.deepEqual((await reopened.meshInfo())?.attached_routers, mesh?.attached_routers);
  f.abort.abort();
  await second.stop();
  await assert.rejects(reopened.meshInfo());
});

test("confirmed profile recovers after process loss and refuses an occupied hub port without sending credentials", stock, async t => {
  const f = await profile(t);
  const first = await f.start();
  const { port } = JSON.parse(await readFile(join(f.root, "profile.json"), "utf8"));
  const secret = await readFile(join(f.root, "hub", "admin-token"), "utf8");
  async function tokens(mint = false) {
    const response = await fetch("http://127.0.0.1:" + port + "/admin/bootstrap-tokens", {
      redirect: "error", method: mint ? "POST" : "GET", signal: AbortSignal.timeout(2000),
      headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json", Connection: "close" },
      ...(mint ? { body: JSON.stringify({ role: "mesh:role:node", ttl_hours: 1, max_usages: 1 }) } : {}),
    });
    assert.ok(response.ok);
    return await response.json() as { token: string; id: string; tokens: { id: string; revoke_time?: string }[] };
  }
  const unused = await tokens(true);
  const interrupted = await tokens(true);
  await first.stop();
  const lock = join(f.root, "run.lock");
  await rm(lock, { recursive: true });
  await mkdir(lock, { recursive: true, mode: 0o700 });
  const token = join(f.root, "bootstrap-token");
  await writeFile(token, unused.token, { mode: 0o600 });
  let bytes = 0;
  const other = createServer(socket => socket.on("data", chunk => { bytes += chunk.length; socket.destroy(); }));
  other.listen(port, "127.0.0.1");
  await once(other, "listening");
  try {
    await assert.rejects(f.start(), MeshError);
    assert.equal(bytes, 0);
    assert.ok(other.listening);
  } finally { await new Promise<void>(resolve => other.close(() => resolve())); }
  const resumed = await f.start();
  assert.equal(resumed.peerId, first.peerId);
  await assert.rejects(stat(token), { code: "ENOENT" });
  const after = (await tokens()).tokens;
  for (const old of [unused, interrupted]) assert.ok(after.find(row => row.id === old.id)?.revoke_time);
});

test("ambiguous existing data, pre-abort and failed start never expose private paths or take ownership", async t => {
  const f = await profile(t);
  const safe = (e: unknown) => e instanceof MeshError && !e.message.includes(f.dir) && !e.message.includes("canary");
  await mkdir(f.root, { mode: 0o700 });
  const external = join(f.root, "agent.db");
  await writeFile(external, "canary");
  await assert.rejects(f.start(), safe);
  assert.deepEqual(await readdir(f.root), ["agent.db"]);
  assert.equal(await readFile(external, "utf8"), "canary");
  await rm(external);
  await assert.rejects(f.start({ ...f.options, onePath: join(f.dir, "canary") }), safe);
  f.abort.abort(new Error("canary"));
  await assert.rejects(f.start(), safe);
});

test("stock node offline past hub key rotation and grace re-enrolls with the original identity", stock, async t => {
  const f = await profile(t);
  const onePath = join(f.dir, "rotating-hub");
  await writeFile(onePath, '#!/bin/sh\nexec "' + f.options.onePath +
    '" --control-plane-key-rotation-interval 4s --control-plane-key-grace-period 1s "$@"\n', { mode: 0o700 });
  const first = await f.start({ ...f.options, onePath });
  const { port, router } = JSON.parse(await readFile(join(f.root, "profile.json"), "utf8"));
  async function keys() {
    const res = await fetch("http://127.0.0.1:" + port + "/keys", {
      redirect: "error", signal: AbortSignal.timeout(1000), headers: { Connection: "close" },
    });
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    // KeysResponse field 1, length-delimited Ed25519 public key.
    assert.equal(bytes.readUInt16BE(), 0x0a20);
    return bytes;
  }
  const oldKey = (await keys()).subarray(2, 34);
  await first.stop();
  const hub = spawn(onePath, ["--data-dir", join(f.root, "hub"), "--bind-address", "127.0.0.1",
    "--port", String(port), "--admin-token-path", join(f.root, "hub", "admin-token"), "--no-join-token", "--enroll-qr=false", "--policy-file", join(f.root, "policy.json")],
  { stdio: "ignore", cwd: f.dir, env: { HOME: f.dir, TMPDIR: f.dir, PATH: "/usr/bin:/bin" } });
  const closed = once(hub, "close");
  try {
    for (let n = 0; n < 60; n++) {
      await sleep(200);
      assert.equal(hub.exitCode, null);
      const response = await keys().catch(() => undefined);
      if (response && !response.includes(oldKey)) break;
    }
    assert.ok(!(await keys()).includes(oldKey), "old signing key must have expired before restart");
  } finally {
    hub.kill("SIGTERM");
    await closed;
  }
  const resumed = await f.start();
  assert.equal(resumed.peerId, first.peerId);
  const client = new AgentMeshClient({ dataDir: resumed.dataDir });
  t.after(() => client.stop());
  assert.deepEqual((await client.meshInfo())?.attached_routers, [router]);
});

test("after a live node exits, the supervisor restarts both children and cancels further retries", stock, async t => {
  const f = await profile(t);
  const nodePath = join(f.dir, "test-node.cjs");
  const marker = join(f.dir, "started");
  await writeFile(nodePath, "#!" + process.execPath + "\n" + [
    'const fs = require("node:fs");',
    'const marker = ' + JSON.stringify(marker) + ';',
    'const child = require("node:child_process").spawn(' + JSON.stringify(f.options.nodePath) + ', process.argv.slice(2), {stdio:["ignore","pipe","ignore"]});',
    'process.on("SIGTERM", () => child.kill("SIGTERM"));',
    'child.on("close", () => process.exit(0));',
    'child.stdout.pipe(process.stdout);',
    'child.stdout.on("data", chunk => { if (chunk.includes("PeerID:")) {',
    '  if (!fs.existsSync(marker)) setTimeout(() => child.kill("SIGTERM"), 600);',
    '  fs.appendFileSync(marker,"+");',
    '}});',
  ].join("\n"), { mode: 0o700 });
  const run = await f.start({ ...f.options, nodePath });
  const client = new AgentMeshClient({ dataDir: run.dataDir });
  t.after(() => client.stop());
  for (let i = 0; i < 80 && await readFile(marker, "utf8") === "+"; i++) await sleep(100);
  assert.equal(await readFile(marker, "utf8"), "++");
  assert.equal((await client.meshInfo())?.peer_id, run.peerId);
  f.abort.abort();
  await run.stop();
  await assert.rejects(client.meshInfo());
});

test("interrupted first install can retry only with a matching owner marker and known contents", stock, async t => {
  const f = await profile(t);
  const hub = join(f.root, "hub");
  await mkdir(hub, { recursive: true, mode: 0o700 });
  const { dev, ino } = await stat(f.root, { bigint: true });
  const secret = "mesh_adm_" + "0".repeat(32);
  const marker = join(f.root, ".initializing-" + dev + "-" + ino + "-" + createHash("sha256").update(secret).digest("hex"));
  await mkdir(marker, { mode: 0o700 });
  const admin = join(hub, "admin-token");
  await writeFile(admin, "different", { mode: 0o600 });
  await assert.rejects(f.start(), MeshError);
  assert.equal(await readFile(admin, "utf8"), "different");
  await writeFile(admin, secret);
  const foreign = join(hub, "foreign");
  await writeFile(foreign, "untouched");
  await assert.rejects(f.start(), MeshError);
  assert.equal(await readFile(foreign, "utf8"), "untouched");
  await rm(foreign);
  await writeFile(join(f.root, "bootstrap-token"), "mesh-bt-" + "0".repeat(32), { mode: 0o600 });
  const first = await f.start();
  await assert.rejects(stat(marker), { code: "ENOENT" });
  await first.stop();
  assert.equal((await f.start()).peerId, first.peerId);
});

test("hub death during re-enrollment removes plaintext even when revocation fails", stock, async t => {
  const f = await profile(t);
  const first = await f.start();
  await first.stop();
  const onePath = join(f.dir, "test-hub.cjs");
  const nodePath = join(f.dir, "test-node.cjs");
  const marker = join(f.dir, "token-present");
  await writeFile(onePath, "#!" + process.execPath + "\n" + [
    'const child = require("node:child_process").spawn(' + JSON.stringify(f.options.onePath) + ', process.argv.slice(2), {stdio:"inherit"});',
    'process.on("SIGTERM", () => child.kill("SIGTERM"));',
    'child.on("close", () => process.exit(0));',
    'setInterval(() => { if (require("node:fs").existsSync(' + JSON.stringify(marker) + ')) child.kill("SIGTERM"); }, 50);',
  ].join("\n"), { mode: 0o700 });
  await writeFile(nodePath, "#!" + process.execPath + "\n" + [
    'const fs = require("node:fs");',
    'if (fs.existsSync(process.argv[process.argv.indexOf("--bootstrap-token-path") + 1])) fs.writeFileSync(' + JSON.stringify(marker) + ', "yes");',
    'setInterval(() => {}, 1000);',
  ].join("\n"), { mode: 0o700 });
  await assert.rejects(f.start({ ...f.options, onePath, nodePath }), MeshError);
  assert.equal(await readFile(marker, "utf8"), "yes");
  await assert.rejects(stat(join(f.root, "bootstrap-token")), { code: "ENOENT" });
  assert.equal((await f.start()).peerId, first.peerId);
});
