import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import * as core from "@agentmesh/core";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { freePort, serverHost } from "./host.mjs";

const mismatch = "CANARY --control-plane https://hub.local:8443 does not match the mesh this node's stored identity was enrolled with (https://192.168.4.12:8443)\n";

async function fixture(t, { explicit = false, invalid, offline = false, log = mismatch } = {}) {
  // Keep the actual Unix socket path below Darwin's 104-byte limit.
  const home = await mkdtemp("/tmp/mesh-legacy-");
  const paseo = join(home, ".paseo");
  const plugin = join(paseo, "plugins", "agentmesh");
  const legacy = join(home, "Library", "Application Support", "agentmesh-paseo");
  const dir = invalid === "symlink" ? join(home, "elsewhere") : legacy;
  const tokenPath = join(plugin, "bridge.token");
  const token = randomBytes(32).toString("hex");
  const db = randomBytes(128);
  const bridgePort = await freePort();
  const config = join(legacy, "agentmesh-node.yaml");
  const service = { type: "mcp", name: "paseo", target_url: "http://127.0.0.1:" + bridgePort + "/mcp",
    target_auth_path: tokenPath };
  const yaml = { version: "v1alpha1", services: [service] };
  if (invalid === "version") yaml.version = "v1";
  if (invalid === "duplicate") yaml.services.push({ ...service });
  if (invalid === "name") service.name = "other";
  if (invalid === "URL") service.target_url += "/other";
  if (invalid === "token path") service.target_auth_path += ".other";
  const forbidden = [];
  const deny = action => () => { forbidden.push(action); throw new Error("Unexpected " + action); };
  let host;
  try {
    await mkdir(plugin, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (dir !== legacy) {
      await mkdir(join(home, "Library", "Application Support"), { recursive: true });
      await symlink(dir, legacy);
    }
    const tokenBytes = invalid === "token format" ? "A".repeat(64) : token;
    if (invalid !== "missing token") await writeFile(tokenPath, tokenBytes, { mode: 0o600 });
    await writeFile(join(dir, "agent.db"), db, { mode: 0o600 });
    await writeFile(config, stringify(yaml), { mode: 0o600 });
    await writeFile(join(dir, "service.log"), log, { mode: 0o600 });
    if (invalid === "token mode") await chmod(tokenPath, 0o644);
    if (invalid === "database mode") await chmod(join(dir, "agent.db"), 0o644);
    if (invalid === "config mode") await chmod(config, 0o644);
    if (invalid === "directory mode") await chmod(dir, 0o755);

    const node = await startNode(t, "unix", "original-peer");
    await new Promise(resolve => node.server.close(resolve));
    const listen = async () => {
      const socket = join(dir, "agentmesh.sock");
      node.server.listen(socket);
      await once(node.server, "listening");
      await chmod(socket, 0o600);
    };
    if (!offline) await listen();
    t.mock.method(globalThis, "fetch", deny("download"));
    const settings = explicit ? { bridgePort, nodeDataDir: legacy, nodeConfigPath: config,
      nodePath: join(home, "bin", "agentmesh-node") } : { bridgePort };
    host = await serverHost(t, null, { home: paseo, platform: "darwin", arch: "arm64", settings,
      modules: {
        "node:os": { ...os, homedir: () => home },
        "./managed-runtime": { acquireRuntime: deny("acquisition") },
        "@agentmesh/core": { ...core, startPrivateMesh: deny("private start") },
        "node:child_process": { spawn: deny("spawn"), execFile: deny("execFile") },
      } });
    t.after(async () => {
      assert.ok(db.equals(await readFile(join(dir, "agent.db"))), "external DB changed");
      if (invalid === "missing token") await assert.rejects(stat(tokenPath), { code: "ENOENT" });
      else assert.ok((await readFile(tokenPath, "utf8")) === tokenBytes, "bridge token changed");
      assert.deepEqual(forbidden, []);
    });
    return { host, listen, node, home };
  } finally {
    t.after(() => rm(home, { recursive: true, force: true }));
  }
}

async function status(t, host) {
  let value;
  await t.waitFor(async () => {
    value = await host.rpc("mesh.status");
    assert.notEqual(value.error?.code, "STARTING");
  }, { timeout: 3000 });
  return value;
}

async function agreement(host, state) {
  const peers = await host.rpc("mesh.peers");
  const tool = (await host.open()).tools.find(tool => tool.name === "mesh_discover_peers");
  const result = await host.execute(tool, {});
  assert.equal(result.isError, !state.ready);
  assert.deepEqual(result.structuredContent, peers);
  if (state.ready) assert.equal(peers.localPeerId, state.localPeerId);
  else assert.deepEqual(peers, { ...state, peers: [] });
  return result;
}

const ready = { ready: true, localPeerId: "original-peer" };
test("defaults reuse the existing bound Paseo socket despite an old address failure", async t => {
  const { host } = await fixture(t);
  assert.deepEqual(await status(t, host), ready);
  await agreement(host, ready);
});

for (const invalid of ["URL", "token path", "name", "duplicate", "version", "symlink", "directory mode",
  "config mode", "database mode", "missing token", "token mode", "token format"]) {
  test("unverified legacy profile fails closed: " + invalid, async t => {
    const { host, node } = await fixture(t, { invalid });
    const state = await status(t, host);
    assert.equal(state.ready, false);
    assert.equal(state.error.code, "EXTERNAL_PROFILE_UNVERIFIED");
    assert.deepEqual(node.requests, []);
  });
}

for (const explicit of [false, true]) {
  test((explicit ? "explicit" : "detected") + " legacy address mismatch is redacted and clears on automatic recovery", async t => {
    const { host, listen, home } = await fixture(t, { explicit, offline: true,
      log: "old log entry\n".repeat(10000) + mismatch });
    const state = await status(t, host);
    assert.equal(state.ready, false);
    assert.equal(state.error.code, "NODE_ADDRESS_MISMATCH");
    const result = await agreement(host, state);
    const { checks } = await host.rpc("mesh.doctor");
    const connection = checks.find(c => c.check === "Node connection");
    assert.equal(connection?.ok, false);
    for (const detail of [state.error.message, connection.detail]) {
      for (const word of [/address/i, /network/i, /identity/i]) assert.match(detail, word);
      assert.doesNotMatch(detail, /--control-plane|run (?:the |a )?command|agentmesh-node (?:run|join)/i);
      assert.ok(detail.length < 1024);
    }
    const wire = JSON.stringify({ state, result, checks });
    assert.ok(!wire.includes(home) && !/CANARY|192\.168\.|hub\.local|https?:\/\//i.test(wire), "private details exposed");
    await listen();
    await t.waitFor(async () => assert.deepEqual(await host.rpc("mesh.status"), ready), { timeout: 9000 });
    await agreement(host, ready);
    const after = await host.rpc("mesh.doctor");
    assert.ok(after.checks.some(c => c.check === "Node connection" && c.ok));
    assert.doesNotMatch(JSON.stringify(after), /NODE_ADDRESS_MISMATCH/);
  });
}

test("a later unrelated failure supersedes an old mismatch in the service log", async t => {
  const { host } = await fixture(t, { explicit: true, offline: true, log: mismatch + "Error: address already in use\n" });
  assert.equal((await status(t, host)).error.code, "UNREACHABLE");
});
