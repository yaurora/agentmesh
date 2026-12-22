import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import * as os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import * as core from "@agentmesh/core";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { freePort, serverHost } from "./host.mjs";

const mismatch = "CANARY --control-plane https://hub.local:8443 does not match the mesh this node's stored identity was enrolled with (https://192.168.4.12:8443)\n";

async function fixture(t, { explicit = false, invalid, offline = false, follower, log = follower ? "" : mismatch, repair } = {}) {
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
  if (follower) Object.assign(yaml, { labels: { host: "fixture" }, attenuation: { policies: ["fixture"] } });
  if (invalid === "version") yaml.version = "v1";
  if (invalid === "duplicate") yaml.services.push({ ...service });
  if (invalid === "name") service.name = "other";
  if (invalid === "URL") service.target_url += "/other";
  if (invalid === "token path") service.target_auth_path += ".other";
  const hubDir = join(home, "Library", "Application Support", "agentmesh-one");
  const label = "io.github.yaurora.agentmesh.node";
  const agents = join(home, "Library", "LaunchAgents");
  const plist = join(agents, label + ".plist");
  const executable = join(home, ".local", "bin", "agentmesh-node");
  const url = "https://hub.local:8443";
  const calls = [], acquisitions = [], forbidden = [];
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

    const probes = [], stops = [];
    if (follower) {
      if (follower.coLocated) await mkdir(hubDir, { mode: 0o700 });
      if (!follower.noPin) await writeFile(join(dir, "hub.crt"), "fixture pin", { mode: 0o600 });
      if (follower.plist) {
        await mkdir(agents, { recursive: true, mode: 0o700 });
        await writeFile(plist, "existing job", { mode: 0o600 });
      }
      if (follower.managedPlist) {
        await mkdir(agents, { recursive: true, mode: 0o700 });
        const job = {
          Label: label,
          KeepAlive: follower.keepAlive ?? true,
          ProgramArguments: [
            executable, "run", "--config", config,
            "--data-dir", follower.plistDataDir ?? legacy,
            "--ca-cert", join(legacy, "hub.crt"),
            "--control-plane", url,
          ],
        };
        await writeFile(plist, JSON.stringify(job), { mode: follower.plistMode ?? 0o600 });
      }
    }
    function launchctl(command, args, options, callback) {
      const uid = process.getuid();
      probes.push([command, args]);
      if (command !== "/bin/launchctl" || JSON.stringify(args) !== JSON.stringify(["print", "gui/" + uid + "/" + label])) {
        return deny("unexpected launchctl command")();
      }
      if (follower.job === "active") return callback(null, { stdout: "running", stderr: "" });
      const missing = follower.job !== "unknown";
      const stderr = missing ? 'Bad request.\nCould not find service "' + label + '" in domain for user gui: ' + uid : "Permission denied";
      callback(Object.assign(new Error("launchctl failed"), { code: missing ? 113 : 1, stderr }), "", stderr);
    }
    if (repair) {
      await mkdir(agents, { recursive: true, mode: 0o700 });
      await mkdir(hubDir, { mode: 0o700 });
      const ca = join(legacy, "hub.crt");
      for (const path of [ca, join(hubDir, "hub.crt"), join(hubDir, "agentmesh.db"), join(hubDir, "admin-token")]) {
        await writeFile(path, "CANARY", { mode: 0o600 });
      }
      await writeFile(plist, JSON.stringify({ Label: label, KeepAlive: true, ProgramArguments: [
        executable, "run", "--config", config, "--data-dir", legacy, "--ca-cert", ca, "--control-plane", url,
      ] }), { mode: 0o600 });
    }
    function plutil(command, args, options, callback) {
      if (command !== "/usr/bin/plutil" || !options.timeout || options.encoding !== "utf8" ||
          JSON.stringify(args) !== JSON.stringify(["-convert", "json", "-o", "-", "--", plist])) {
        return deny("unexpected plist command")();
      }
      readFile(plist, "utf8").then(stdout => callback(null, { stdout, stderr: "" }), callback);
    }

    const node = await startNode(t, "unix", "original-peer");
    await new Promise(resolve => node.server.close(resolve));
    const listen = async () => {
      const socket = join(dir, "agentmesh.sock");
      node.server.listen(socket);
      await once(node.server, "listening");
      await chmod(socket, 0o600);
    };
    const socket = join(dir, "agentmesh.sock");
    if (follower?.stale) {
      // Closing a Node server unlinks the original socket name. Keep a refused inode at the selected path.
      const original = join(dir, "old.sock");
      node.server.listen(original);
      await once(node.server, "listening");
      await rename(original, socket);
      await new Promise(resolve => node.server.close(resolve));
      await chmod(socket, 0o600);
      const probe = connect(socket);
      try { await assert.rejects(once(probe, "connect"), { code: "ECONNREFUSED" }); }
      finally { probe.destroy(); }
    }
    if (follower?.apiFailure) node.faults.set("/readyz", { status: 503, body: {} });
    if (!offline) await listen();
    t.mock.method(globalThis, "fetch", deny("download"));
    const settings = explicit ? { bridgePort, nodeDataDir: legacy, nodeConfigPath: config,
      nodePath: repair ? executable : join(home, "bin", "agentmesh-node") } : { bridgePort, enableGoogleAgentMesh: follower?.env ? undefined : true };
    host = await serverHost(t, follower?.env ? legacy : null, { home: paseo, platform: "darwin", arch: "arm64", settings,
      modules: {
        "node:os": { ...os, homedir: () => home },
        "./managed-runtime": { acquireRuntime: repair || follower ? async dir => {
          acquisitions.push(dir);
          await follower?.acquire?.();
          return { nodePath: join(dir, "agentmesh-node"), onePath: join(dir, "agentmesh-one") };
        } : deny("acquisition") },
        "@agentmesh/core": { ...core, startPrivateMesh: deny("private start"),
          ...(follower?.interfaces && {
            AgentMeshClient: class extends core.AgentMeshClient {
              constructor(config, options) {
                super(config, { ...options, networkInterfaces: follower.interfaces,
                  interfacePollIntervalMs: 20, interfaceChangeDebounceMs: 5 });
              }
            },
          }),
          restoreLegacyBridgeToken: async (...args) => {
            if (follower?.writeDenied) throw new core.MeshError("PERMISSIONS", "CANARY");
            return core.restoreLegacyBridgeToken(...args);
          },
          startLegacyNode: follower ? async options => {
            calls.push(options);
            await follower.pending;
            if (follower.unready) throw new core.MeshError("UNREADY", "CANARY https://hub.local " + home);
            if (follower.offline) throw new core.MeshError("UNREACHABLE", "CANARY https://hub.local " + home);
            if (follower.stale) await rm(socket);
            await listen();
            const done = Promise.withResolvers();
            async function finish(unexpected) {
              if (node.server.listening) await new Promise(resolve => node.server.close(resolve));
              done.resolve(unexpected);
            }
            follower.refuseRespawn = () => finish(true);
            return { peerId: "original-peer", done: done.promise, async stop() {
              stops.push(options);
              await finish(false);
            } };
          } : deny("legacy start"),
          repairLocalEnrollment: repair ? async options => {
            calls.push(options);
            return repair(options);
          } : deny("automatic repair") },
        "node:child_process": {
          spawn: deny("spawn"),
          execFile: repair || follower
            ? (command, args, options, callback) => {
              if (command === "/usr/bin/plutil") return plutil(command, args, options, callback);
              if (command === "/bin/launchctl" && follower) return launchctl(command, args, options, callback);
              return deny("execFile")();
            }
            : deny("execFile"),
        },
      } });
    t.after(async () => {
      assert.ok(db.equals(await readFile(join(dir, "agent.db"))), "external DB changed");
      if (follower?.restored) {
        const info = await stat(tokenPath);
        assert.equal(info.mode & 0o777, 0o600);
        assert.equal(info.nlink, 1);
        assert.ok(/^[a-f0-9]{64}$/.test(await readFile(tokenPath, "utf8")));
      } else if (invalid === "missing token") await assert.rejects(stat(tokenPath), { code: "ENOENT" });
      else assert.ok((await readFile(tokenPath, "utf8")) === tokenBytes, "bridge token changed");
      assert.deepEqual(forbidden, []);
      if (follower) {
        assert.equal(await readFile(config, "utf8"), stringify(yaml));
        assert.ok(!node.requests.includes("/mesh/service/authorize"));
        await assert.rejects(stat(join(plugin, "private")), { code: "ENOENT" });
      }
    });
    return { host, listen, node, home, calls, acquisitions, probes, stops, bridgePort, legacy, hubDir, plugin, url };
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
  const { checks } = await host.rpc("mesh.doctor");
  const a2a = checks.find(row => row.check.startsWith("a2a://"));
  assert.equal(a2a?.ok, false);
  assert.equal(a2a.optional, true);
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

const repairStatus = { action: "status" };
const confirmRepair = { action: "repair", confirm: true };
const repairRpc = (host, input = repairStatus) => host.rpc("mesh.repair-node", input);
const repaired = async () => ({ peerId: "original-peer" });

const restoreToken = { action: "restore-token", confirm: true };

test("upgrade restores the missing local bearer and discovers the original follower without a Settings RPC", async t => {
  for (const stale of [false, true]) {
    await t.test(stale ? "refused socket" : "absent socket", async t => {
      const follower = { stale, restored: true };
      const f = await fixture(t, { invalid: "missing token", offline: true, follower });
      await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready), { timeout: 5000 });
      const result = await agreement(f.host, ready);
      assert.equal(f.calls.length, 1);
      assert.equal(f.calls[0].dataDir, f.legacy);
      const token = await readFile(f.host.tokenFile, "utf8");
      assert.ok(!JSON.stringify(result).includes(token));
      assert.deepEqual(await repairRpc(f.host, restoreToken), { state: "unavailable" });
      assert.ok(token === await readFile(f.host.tokenFile, "utf8"));
    });
  }
});

test("failed local token creation blocks discovery until a checked retry succeeds", async t => {
  const follower = { stale: true, writeDenied: true };
  const f = await fixture(t, { invalid: "missing token", offline: true, follower });
  const blocked = await status(t, f.host);
  assert.equal(blocked.error.code, "BRIDGE_TOKEN_MISSING");
  assert.ok(!JSON.stringify(blocked).includes("CANARY"));
  await agreement(f.host, blocked);
  assert.deepEqual(await repairRpc(f.host), { state: "missing-token" });
  assert.match((await f.host.rpc("mesh.doctor")).checks[0].detail, /Restore bridge token/);
  for (const input of [{ action: "restore-token" }, { ...restoreToken, confirm: false },
    { ...restoreToken, tokenPath: "/canary" }, { ...restoreToken, token: "canary" }]) {
    await assert.rejects(repairRpc(f.host, input));
  }
  assert.deepEqual(await repairRpc(f.host, confirmRepair), { state: "unavailable" });
  await assert.rejects(stat(f.host.tokenFile), { code: "ENOENT" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.acquisitions.length, 0);
  follower.writeDenied = false;
  assert.deepEqual(await repairRpc(f.host, restoreToken), { state: "token-restored" });
  follower.restored = true;
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready), { timeout: 5000 });
  assert.equal(f.calls.length, 1);
});

test("token repair never takes over a live or externally managed node", async t => {
  for (const follower of [{ live: true }, { plist: true }, { noPin: true }, { coLocated: true }]) {
    await t.test(Object.keys(follower)[0], async t => {
      const f = await fixture(t, { invalid: "missing token", offline: !follower.live, follower });
      assert.equal((await status(t, f.host)).error.code, "EXTERNAL_PROFILE_UNVERIFIED");
      assert.deepEqual(await repairRpc(f.host, restoreToken), { state: "unavailable" });
      assert.equal(f.calls.length, 0);
      assert.equal(f.acquisitions.length, 0);
    });
  }
});

test("repair revalidates the node binding after the owner sees the missing-token message", async t => {
  const follower = { writeDenied: true };
  const f = await fixture(t, { invalid: "missing token", offline: true, follower });
  assert.equal((await status(t, f.host)).error.code, "BRIDGE_TOKEN_MISSING");
  follower.writeDenied = false;
  await chmod(join(f.legacy, "agentmesh-node.yaml"), 0o644);
  assert.deepEqual(await repairRpc(f.host, restoreToken), { state: "unavailable" });
  assert.equal((await status(t, f.host)).error.code, "EXTERNAL_PROFILE_UNVERIFIED");
  assert.equal(f.calls.length, 0);
});

test("healthy and unverified profiles cannot launch an enrollment repair", async t => {
  for (const options of [{}, { invalid: "URL", offline: true }]) {
    await t.test(options.invalid ? "wrong binding" : "healthy", async t => {
      const f = await fixture(t, { ...options, repair: repaired });
      const state = await status(t, f.host);
      if (options.invalid) assert.equal(state.error.code, "EXTERNAL_PROFILE_UNVERIFIED");
      else assert.deepEqual(state, ready);
      for (const input of [repairStatus, confirmRepair]) {
        assert.deepEqual(await repairRpc(f.host, input), { state: "unavailable" });
      }
      assert.deepEqual(f.acquisitions, []);
      assert.deepEqual(f.calls, []);
    });
  }
});

test("one confirmed repair uses only server pins and waits for the original peer and a router", async t => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, { offline: true, explicit: true, repair: () => gate.promise });
  const { host, node } = f;
  assert.equal((await status(t, host)).error.code, "NODE_ADDRESS_MISMATCH");
  assert.deepEqual(await repairRpc(host), { state: "available" });
  for (const input of [{ action: "repair" }, { ...confirmRepair, confirm: false },
    { ...confirmRepair, controlPlaneUrl: "https://untrusted.invalid" }, { ...confirmRepair, dataDir: f.home }]) {
    await assert.rejects(repairRpc(host, input), { name: "ZodError" });
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.acquisitions, []);
  const first = repairRpc(host, confirmRepair);
  let duplicate;
  try {
    await t.waitFor(() => assert.equal(f.calls.length, 1));
    assert.deepEqual(await repairRpc(host), { state: "repairing" });
    duplicate = repairRpc(host, confirmRepair);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.acquisitions, [join(f.plugin, "runtime")]);
    const { signal, ...paths } = f.calls[0];
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.deepEqual(paths, { dataDir: f.legacy, hubDir: f.hubDir, controlPlaneUrl: f.url,
      nodePath: join(f.plugin, "runtime", "agentmesh-node") });
  } finally { gate.resolve(await repaired()); }
  for (const response of await Promise.all([first, duplicate])) {
    assert.ok(["repairing", "waiting"].includes(response.state));
  }
  assert.equal(f.acquisitions.length, 1);
  await t.waitFor(async () => assert.deepEqual(await repairRpc(host), { state: "waiting" }));
  node.faults.set("/debug/mesh-info", { status: 200, body: { peer_id: "original-peer", attached_routers: [] } });
  await f.listen();
  await t.waitFor(async () => assert.deepEqual(await host.rpc("mesh.status"), ready), { timeout: 9000 });
  assert.deepEqual(await repairRpc(host), { state: "waiting" });
  node.faults.set("/debug/mesh-info", { status: 200,
    body: { peer_id: "original-peer", attached_routers: ["router"] } });
  await t.waitFor(async () => assert.deepEqual(await repairRpc(host), { state: "connected" }));
  assert.equal(f.calls.length, 1);
});

test("a different live peer with an attached router cannot confirm repair", async t => {
  const { host, listen, node } = await fixture(t, { offline: true, repair: repaired });
  assert.equal((await status(t, host)).error.code, "NODE_ADDRESS_MISMATCH");
  await repairRpc(host, confirmRepair);
  await t.waitFor(async () => assert.deepEqual(await repairRpc(host), { state: "waiting" }));
  node.faults.set("/mesh/identity", { status: 200, body: { peer_id: "other-peer" } });
  node.faults.set("/debug/mesh-info", { status: 200, body: { peer_id: "other-peer", attached_routers: ["router"] } });
  await listen();
  await t.waitFor(async () => assert.equal((await host.rpc("mesh.status")).localPeerId, "other-peer"), { timeout: 9000 });
  assert.notEqual((await repairRpc(host)).state, "connected");
});

test("repair errors never expose the hub URL, local paths or credentials", async t => {
  const { host } = await fixture(t, { offline: true, repair: async ({ hubDir, controlPlaneUrl }) => {
    throw new Error("CANARY admin-token " + hubDir + controlPlaneUrl);
  } });
  assert.equal((await status(t, host)).error.code, "NODE_ADDRESS_MISMATCH");
  const response = await repairRpc(host, confirmRepair);
  assert.ok(["repairing", "failed"].includes(response.state));
  await t.waitFor(async () => assert.deepEqual(await repairRpc(host), { state: "failed" }));
});

test("active legacy follower refreshes discovery on interface roam without restarting", async t => {
  let address = "192.0.2.1";
  const follower = { interfaces: () => ({ en0: [{ family: "IPv4", internal: false, address }] }) };
  const f = await fixture(t, { offline: true, follower });
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready));
  const [session] = f.calls;
  const peers = async () => (await f.host.rpc("mesh.peers", { type: "mcp" })).peers.map(p => p.peerId);
  assert.ok((await peers()).includes("builder"));
  f.node.catalog.mcp = [{ peer_id: "after-roam", srv_name: "paseo" }];
  address = "198.51.100.2";
  await t.waitFor(async () => assert.deepEqual(await peers(), ["after-roam"]), { timeout: 3000 });
  assert.deepEqual(await f.host.rpc("mesh.status"), ready);
  assert.equal(f.calls.length, 1);
  assert.equal(f.acquisitions.length, 1);
  assert.equal(session.signal.aborted, false);
  assert.deepEqual(f.stops, []);
});

test("lost job restores the enrolled follower on a refused socket and stops only its session", async t => {
  const f = await fixture(t, { offline: true, follower: { stale: true } });
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready));
  assert.ok(f.probes.length >= 2);
  assert.deepEqual(f.acquisitions, [join(f.plugin, "runtime")]);
  assert.equal(f.calls.length, 1);
  const [start] = f.calls;
  assert.equal(start.dataDir, f.legacy);
  assert.equal(start.nodePath, join(f.plugin, "runtime", "agentmesh-node"));
  assert.equal(start.config.tokenPath, f.host.tokenFile);
  assert.equal(start.config.bridgePort, f.bridgePort);
  assert.ok(start.signal instanceof AbortSignal && !start.signal.aborted);
  await agreement(f.host, ready);
  await f.host.dispose();
  assert.equal(f.stops.length, 1);
  assert.equal(f.stops[0], start);
});

for (const [name, options] of [
  ["healthy socket", { offline: false }],
  ["API failure on live socket", { offline: false, follower: { apiFailure: true } }],
  ["explicit settings", { explicit: true }],
  ["environment override", { follower: { env: true } }],
  ["existing plist", { follower: { plist: true } }],
  ["co-located hub", { follower: { coLocated: true, stale: true } }],
  ["active job", { follower: { job: "active" } }],
  ["unknown job status", { follower: { job: "unknown" } }],
  ["missing certificate", { follower: { noPin: true } }],
  ["address mismatch", { log: mismatch }],
]) {
  test("lost job cannot take over " + name, async t => {
    const f = await fixture(t, { offline: true, follower: {}, ...options });
    const state = await status(t, f.host);
    assert.equal(state.ready, name === "healthy socket");
    if (options.log) assert.equal(state.error.code, "NODE_ADDRESS_MISMATCH");
    if (options.follower?.job) await t.waitFor(() => assert.ok(f.probes.length));
    await f.host.dispose();
    assert.deepEqual(f.acquisitions, []);
    assert.deepEqual(f.calls, []);
  });
}

test("lost job is rechecked after acquisition before the follower can start", async t => {
  const follower = { acquire() { follower.job = "active"; } };
  const f = await fixture(t, { offline: true, follower });
  await t.waitFor(() => assert.ok(f.probes.length >= 2));
  await f.host.dispose();
  assert.equal(f.acquisitions.length, 1);
  assert.deepEqual(f.calls, []);
});

test("a verified hub and unready follower show a distinct retryable failure", async t => {
  const follower = { unready: true };
  const f = await fixture(t, { offline: true, follower });
  await t.waitFor(async () => {
    const result = await f.host.rpc("mesh.status");
    assert.equal(result.error?.code, "LEGACY_NODE_NOT_READY");
    assert.doesNotMatch(JSON.stringify(result), /CANARY|https?:|network returns/);
    await agreement(f.host, result);
  }, { timeout: 2000 });
  follower.unready = false;
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready), { timeout: 6000 });
  assert.equal(f.calls.length, 2);
});

test("lost job with offline hub keeps the original binding and retries without private fallback", async t => {
  const follower = { offline: true };
  const f = await fixture(t, { offline: true, follower });
  let state;
  await t.waitFor(async () => {
    state = await f.host.rpc("mesh.status");
    assert.match(state.error?.message, /hub|router/i);
  });
  assert.equal(state.ready, false);
  assert.notEqual(state.error.code, "UNREACHABLE");
  assert.ok(f.calls.length);
  assert.doesNotMatch(JSON.stringify(state), /CANARY|https?:|\/tmp|run agentmesh|setup|configure/i);
  await agreement(f.host, state);
  follower.offline = false;
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready), { timeout: 15000 });
  assert.ok(f.calls.length >= 2);
  assert.ok(f.calls.every(call => call.dataDir === f.legacy && call.config.tokenPath === f.host.tokenFile));
});

test("lost job supervisor refusing respawn leaves the profile unverified without restarting", async t => {
  const follower = {};
  const f = await fixture(t, { offline: true, follower });
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready));
  await follower.refuseRespawn();
  await t.waitFor(async () => {
    const state = await f.host.rpc("mesh.status");
    assert.equal(state.ready, false);
    assert.equal(state.error?.code, "EXTERNAL_PROFILE_UNVERIFIED");
  });
  await f.host.rpc("mesh.doctor");
  const refusedDoctor = await f.host.rpc("mesh.doctor");
  assert.equal(refusedDoctor.checks[0].check, "Node connection");
  assert.equal(refusedDoctor.checks.find(c => c.check === "Managed follower")?.ok, false);
  assert.equal((await f.host.rpc("mesh.peers")).error?.code, "EXTERNAL_PROFILE_UNVERIFIED");
  assert.equal(f.calls.length, 1);
  assert.equal(f.acquisitions.length, 1);
});

test("verified dedicated LaunchAgent on a co-located hub restores missing bridge.token without takeover", async t => {
  const follower = { coLocated: true, managedPlist: true, restored: true };
  const f = await fixture(t, { invalid: "missing token", offline: true, follower });
  await t.waitFor(async () => assert.equal((await f.host.rpc("mesh.status")).error?.code, "UNREACHABLE"), { timeout: 5000 });
  const token = await readFile(join(f.plugin, "bridge.token"), "utf8");
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.acquisitions.length, 0);
  await f.listen();
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready), { timeout: 9000 });
  assert.ok(!JSON.stringify(await agreement(f.host, ready)).includes(token));
  assert.equal(f.calls.length, 0);
  assert.equal(f.acquisitions.length, 0);
});

test("verified dedicated LaunchAgent write failure reports BRIDGE_TOKEN_MISSING and allows checked retry", async t => {
  const follower = { coLocated: true, managedPlist: true, writeDenied: true };
  const f = await fixture(t, { invalid: "missing token", offline: true, follower });
  const blocked = await status(t, f.host);
  assert.equal(blocked.error.code, "BRIDGE_TOKEN_MISSING");
  assert.deepEqual(await repairRpc(f.host), { state: "missing-token" });
  const doc = await f.host.rpc("mesh.doctor");
  assert.equal(doc.checks[0].check, "Node connection");
  assert.match(doc.checks[0].detail, /Restore bridge token/);
  assert.equal(doc.checks.find(c => c.check === "Bridge token")?.ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.acquisitions.length, 0);
  follower.writeDenied = false;
  assert.deepEqual(await repairRpc(f.host, restoreToken), { state: "token-restored" });
  follower.restored = true;
  await f.listen();
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"), ready), { timeout: 9000 });
  assert.equal(f.calls.length, 0);
  assert.equal(f.acquisitions.length, 0);
});

test("verified dedicated LaunchAgent refuses token restoration while the node socket is active", async t => {
  const f = await fixture(t, { invalid: "missing token", offline: false, follower: { coLocated: true, managedPlist: true } });
  assert.equal((await status(t, f.host)).error.code, "EXTERNAL_PROFILE_UNVERIFIED");
  const doc = await f.host.rpc("mesh.doctor");
  const wire = JSON.stringify(doc);
  assert.ok(!wire.includes(f.home) && !/CANARY|127\.0\.0\.1|hub\.local|https?:\/\//i.test(wire));
  assert.equal(doc.checks[0].check, "Node connection");
  const eligibility = doc.checks.find(c => c.check === "Token recovery eligibility");
  assert.equal(eligibility?.ok, false);
  assert.match(eligibility.detail, /active/i);
  assert.equal(f.calls.length, 0);
  assert.equal(f.acquisitions.length, 0);
});

for (const [name, overrides] of [
  ["KeepAlive false", { keepAlive: false }],
  ["wrong data-dir", { plistDataDir: "/tmp/other-agentmesh-dir" }],
  ["group-readable mode", { plistMode: 0o644 }],
]) {
  test("tampered dedicated LaunchAgent fails closed and surfaces diagnostic: " + name, async t => {
    const f = await fixture(t, { invalid: "missing token", offline: true,
      follower: { coLocated: true, managedPlist: true, ...overrides } });
    assert.equal((await status(t, f.host)).error.code, "EXTERNAL_PROFILE_UNVERIFIED");
    const doc = await f.host.rpc("mesh.doctor");
    const wire = JSON.stringify(doc);
    assert.ok(!wire.includes(f.home) && !/CANARY|127\.0\.0\.1|hub\.local|https?:\/\//i.test(wire));
    assert.equal(doc.checks[0].check, "Node connection");
    const eligibility = doc.checks.find(c => c.check === "Token recovery eligibility");
    assert.equal(eligibility?.ok, false);
    assert.match(eligibility.detail, /LaunchAgent/i);
    assert.equal(f.calls.length, 0);
    assert.equal(f.acquisitions.length, 0);
  });
}

for (const [invalid, expectedCheck, extra] of [
  ["directory mode", "Profile directory", {}],
  ["database mode", "Node identity database", {}],
  ["URL", "Node config binding", {}],
  ["token format", "Bridge token", {}],
  ["missing token", "Token recovery eligibility", { offline: true, follower: { coLocated: true } }],
]) {
  test("mesh.doctor reports exact unverified profile check without leaks: " + invalid, async t => {
    const f = await fixture(t, { invalid, ...extra });
    assert.equal((await status(t, f.host)).error.code, "EXTERNAL_PROFILE_UNVERIFIED");
    const doc = await f.host.rpc("mesh.doctor");
    const wire = JSON.stringify(doc);
    assert.ok(!wire.includes(f.home) && !/CANARY|127\.0\.0\.1|hub\.local|https?:\/\//i.test(wire), wire);
    assert.equal(doc.checks[0].check, "Node connection");
    assert.equal(doc.checks.find(c => c.check === expectedCheck)?.ok, false);
  });
}

test("lost job startup cannot supersede a later explicit node selection", async t => {
  const external = await startNode(t, "unix", "selected-peer");
  const gate = Promise.withResolvers();
  const f = await fixture(t, { offline: true, follower: { pending: gate.promise } });
  let update;
  try {
    await t.waitFor(() => assert.equal(f.calls.length, 1));
    update = f.host.update({ nodeDataDir: external.dataDir });
    await t.waitFor(() => assert.equal(f.calls[0].signal.aborted, true));
  } finally { gate.resolve(); }
  await update;
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"),
    { ready: true, localPeerId: "selected-peer" }));
  assert.equal(f.stops.length, 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.node.requests, []);
});
