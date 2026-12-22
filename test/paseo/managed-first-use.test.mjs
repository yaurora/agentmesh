import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import * as core from "@agentmesh/core";
import { startNode } from "../../packages/mesh-core/dist/test/seam.js";
import { serverHost } from "./host.mjs";

const release = "https://github.com/google/agentmesh/releases/download/v0.4.0/agentmesh_Darwin_arm64.tar.gz";

async function fixture(t, { settings, env = null, existing = false, savedPeer, acquire, start, pins, realAcquisition = false, corruptCache = false } = {}) {
  const home = await fs.mkdtemp(join(os.tmpdir(), "mesh-install-"));
  const data = join(home, "plugins", "agentmesh");
  if (typeof settings === "function") settings = settings(home);
  const cache = corruptCache === "versioned" ? "runtime-e0f599ce0a39cba810b71718ae722f9818c27676b193576e28f33bf1962656cf" : "runtime";
  if (corruptCache) {
    const dir = join(data, cache);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const tool of ["agentmesh-one", "agentmesh-node"]) {
      await fs.writeFile(join(dir, tool), "CANARY corrupt binary", { mode: 0o700 });
    }
  }
  const commands = [], downloads = [], starts = [], acquisitions = [], inspected = [];
  if (savedPeer) {
    const profile = join(data, "private");
    await fs.mkdir(profile, { recursive: true, mode: 0o700 });
    await fs.writeFile(join(profile, "profile.json"), JSON.stringify({ peerId: savedPeer }), { mode: 0o600 });
  }
  if (existing) await fs.mkdir(join(home, "Library", "Application Support", "agentmesh"), { recursive: true });
  const denied = () => { commands.push("blocked"); throw new Error("Unexpected process"); };
  t.mock.method(globalThis, "fetch", async url => {
    downloads.push(String(url));
    return new Response("CANARY invalid archive");
  });
  const modules = {
    "node:os": { ...os, homedir: () => home },
    "node:child_process": { spawn: denied, execFile: denied, exec: denied, spawnSync: denied, execFileSync: denied },
    "@agentmesh/core": { ...core, async startPrivateMesh(options) {
      starts.push(options);
      return start(options);
    } },
  };
  if (corruptCache) {
    const observe = fn => (path, ...args) => {
      if (["agentmesh-node", "agentmesh-one"].some(tool => path === join(data, cache, tool))) inspected.push(path);
      return fn(path, ...args);
    };
    modules["node:fs/promises"] = { ...fs, open: observe(fs.open), readFile: observe(fs.readFile), lstat: observe(fs.lstat) };
  }
  if (pins) {
    modules["./runtime-release"] = pins;
    for (const slot of ["old", "new"]) {
      const dir = join(data, "runtime-" + hash(slot));
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      for (const tool of Object.keys(pins.binaries))
        await fs.writeFile(join(dir, tool), slot + tool, { mode: 0o700 });
    }
  }
  if (!realAcquisition) modules["./managed-runtime"] = {
    async acquireRuntime(dir, signal) {
      acquisitions.push({ dir, signal });
      if (acquire) return acquire(dir, signal);
      return { nodePath: join(dir, "agentmesh-node"), onePath: join(dir, "agentmesh-one") };
    },
  };
  try {
    const host = await serverHost(t, env === "absent" ? join(home, "absent") : env, {
      home, platform: "darwin", arch: "arm64", settings: settings ?? (env === null ? { enableGoogleAgentMesh: true } : undefined), modules,
    });
    return { host, data, starts, acquisitions, downloads, commands, inspected };
  } finally {
    t.after(() => fs.rm(home, { recursive: true, force: true }));
  }
}

async function settled(t, host) {
  let status;
  await t.waitFor(async () => {
    status = await host.rpc("mesh.status");
    assert.notEqual(status.error?.code, "STARTING");
  }, { timeout: 4000 });
  return status;
}

test("opting into Google AgentMesh on a clean Mac starts the private runtime and disposes it", async t => {
  const node = await startNode(t, "unix", "private-peer");
  for (const services of Object.values(node.catalog)) services.length = 0;
  const gate = Promise.withResolvers();
  let stopped = 0;
  const f = await fixture(t, { async start() {
    await gate.promise;
    return { dataDir: node.dataDir, configPath: join(node.dataDir, "private.yaml"),
      peerId: "private-peer", async stop() { stopped++; } };
  } });
  try {
    await t.waitFor(() => assert.equal(f.starts.length, 1));
    assert.equal((await f.host.rpc("mesh.status")).error.code, "STARTING");
  } finally { gate.resolve(); }
  const [options] = f.starts;
  assert.equal(f.acquisitions.length, 1);
  assert.equal(f.acquisitions[0].dir, join(f.data, "runtime"));
  assert.equal(options.root, join(f.data, "private"));
  assert.equal(options.nodePath, join(f.data, "runtime", "agentmesh-node"));
  assert.equal(options.onePath, join(f.data, "runtime", "agentmesh-one"));
  assert.equal(options.signal.aborted, false);
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"),
    { ready: true, runtime: "private", localPeerId: "private-peer" }));
  assert.deepEqual(await f.host.rpc("mesh.peers"), {
    ready: true, runtime: "private", localPeerId: "private-peer", peers: [],
  });
  const { checks } = await f.host.rpc("mesh.doctor");
  for (const name of ["Private network", "Node connection"]) assert.ok(checks.some(c => c.check === name && c.ok));
  assert.ok(!checks.some(c => /agentmesh-node\.yaml|^(mcp|a2a):/.test(c.check)));
  await f.host.dispose();
  assert.equal(stopped, 1);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(node.requests.filter(path => path.startsWith("/mesh/service/") && path !== "/mesh/service/discover"), []);
  assert.equal(options.signal.aborted, true);
  assert.deepEqual(f.downloads, []);
});

test("defaults retain the saved private identity when an empty platform directory appears later", async t => {
  const node = await startNode(t, "unix", "saved-peer");
  const f = await fixture(t, { savedPeer: "saved-peer", existing: true, async start({ root }) {
    const { peerId } = JSON.parse(await fs.readFile(join(root, "profile.json"), "utf8"));
    return { dataDir: node.dataDir, configPath: join(root, "agentmesh-node.yaml"), peerId, async stop() {} };
  } });
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"),
    { ready: true, runtime: "private", localPeerId: "saved-peer" }));
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0].root, join(f.data, "private"));
});

const hash = text => createHash("sha256").update(text).digest("hex");
const releasePins = name => ({ archiveHash: hash(name), binaries: {
  "agentmesh-node": hash(name + "agentmesh-node"), "agentmesh-one": hash(name + "agentmesh-one"),
} });

test("MS01: offline runtime upgrade and rollback verify the selected cache and preserve identity", async t => {
  const node = await startNode(t, "unix", "saved-peer");
  const pins = releasePins("old");
  const f = await fixture(t, { savedPeer: "saved-peer", pins, realAcquisition: true,
    async start({ root }) {
      const { peerId } = JSON.parse(await fs.readFile(join(root, "profile.json"), "utf8"));
      return { dataDir: node.dataDir, configPath: join(root, "agentmesh-node.yaml"), peerId, async stop() {} };
    },
  });
  for (const [index, version] of ["old", "new", "old"].entries()) {
    Object.assign(pins, releasePins(version));
    if (index) await f.host.update({ enableGoogleAgentMesh: true, nodeTransport: "auto" });
    await t.waitFor(() => assert.equal(f.starts.length, index + 1));
    await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"),
      { ready: true, runtime: "private", localPeerId: "saved-peer" }));
    const start = f.starts[index];
    assert.equal(start.root, join(f.data, "private"));
    assert.equal(start.nodePath, join(f.data, "runtime-" + hash(version), "agentmesh-node"));
    assert.equal(start.onePath, join(f.data, "runtime-" + hash(version), "agentmesh-one"));
    if (index) assert.equal(f.starts[index - 1].signal.aborted, true);
  }
  assert.deepEqual(f.downloads, []);
  assert.deepEqual(f.commands, []);
});

test("disposing during private acquisition aborts startup before launching a node", async t => {
  const f = await fixture(t, { acquire: (_, signal) => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("Abort missing")), 3000);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }) });
  await t.waitFor(() => assert.equal(f.acquisitions.length, 1));
  await f.host.dispose();
  assert.equal(f.acquisitions[0].signal.aborted, true);
  assert.deepEqual(f.starts, []);
});

test("explicit settings abort a pending private start and retire its late result", async t => {
  const external = await startNode(t, "unix", "explicit-peer");
  const stale = await startNode(t, "unix", "stale-peer");
  const gate = Promise.withResolvers();
  let stopped = 0;
  const f = await fixture(t, { async start() {
    await gate.promise;
    return { dataDir: stale.dataDir, configPath: join(stale.dataDir, "private.yaml"),
      peerId: "stale-peer", async stop() { stopped++; } };
  } });
  let update;
  try {
    await t.waitFor(() => assert.equal(f.starts.length, 1));
    update = f.host.update({ nodeDataDir: external.dataDir });
    assert.equal(f.starts[0].signal.aborted, true);
  } finally { gate.resolve(); }
  await update;
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"),
    { ready: true, localPeerId: "explicit-peer" }));
  assert.equal(stopped, 1);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(stale.requests, []);
});

test("Run checks retries a failed private download without bypassing the digest check", async t => {
  const f = await fixture(t, { realAcquisition: true });
  assert.equal((await settled(t, f.host)).error.code, "INSTALL_FAILED");
  assert.deepEqual(f.downloads, [release]);
  const { checks } = await f.host.rpc("mesh.doctor");
  assert.equal(checks.find(c => c.check === "Private network")?.ok, false);
  await t.waitFor(() => assert.deepEqual(f.downloads, [release, release]));
  assert.equal((await settled(t, f.host)).error.code, "INSTALL_FAILED");
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.starts, []);
});

test("archive digest mismatch fails before extraction or spawn and returns safe status", async t => {
  const f = await fixture(t, { realAcquisition: true });
  const status = await settled(t, f.host);
  assert.equal(status.ready, false);
  assert.deepEqual(f.downloads, [release]);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.starts, []);
  assert.doesNotMatch(JSON.stringify(status), /CANARY|https?:|mesh-install-|token|BEGIN PRIVATE KEY/i);
});

for (const corruptCache of [true, "versioned"]) test("a corrupt runtime cache is rejected without executing or downloading replacements · " + corruptCache, async t => {
  const f = await fixture(t, { realAcquisition: true, corruptCache });
  const status = await settled(t, f.host);
  assert.equal(status.ready, false);
  assert.ok(f.inspected.length > 0);
  assert.doesNotMatch(JSON.stringify(status), /CANARY|mesh-install-/);
  assert.deepEqual(f.downloads, []);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.starts, []);
});

test("external MCP-only node uses the environment captured at registration and reports A2A separately", async t => {
  const node = await startNode(t, "unix", "external-peer");
  const nodeConfigPath = join(node.dataDir, "node.yaml");
  const f = await fixture(t, { env: node.dataDir, settings: { nodeConfigPath } });
  await t.waitFor(async () => assert.deepEqual(await f.host.rpc("mesh.status"),
    { ready: true, localPeerId: "external-peer" }));
  const doc = parse((await f.host.rpc("mesh.generate-node-config")).yaml);
  doc.services = doc.services.filter(s => s.type === "mcp");
  await fs.writeFile(nodeConfigPath, stringify(doc));
  const { checks } = await f.host.rpc("mesh.doctor");
  assert.ok(checks.some(c => c.check.startsWith("mcp://") && c.ok));
  const a2a = checks.find(c => c.check.startsWith("a2a://"));
  assert.equal(a2a?.ok, false);
  assert.match(a2a.detail, /unavailable/i);
  assert.match(a2a.detail, /MCP/i);
  assert.deepEqual(f.acquisitions, []);
});

for (const [name, options] of Object.entries({
  nodePath: { settings: home => ({ nodePath: join(home, "agentmesh-node") }) },
  nodeConfigPath: { settings: home => ({ nodeConfigPath: join(home, "node.yaml") }) },
  nodeDataDir: { settings: home => ({ nodeDataDir: join(home, "absent") }) },
  transport: { settings: { nodeTransport: "unix" } },
  AGENTMESH_DATA_DIR: { env: "absent" },
  "existing platform directory": { existing: true },
})) {
  test(name + " keeps failed external discovery external without downloading or spawning", async t => {
    const f = await fixture(t, options);
    const status = await settled(t, f.host);
    assert.equal(status.ready, false);
    assert.equal(status.runtime, undefined);
    assert.equal(status.error.code, "UNREACHABLE");
    assert.deepEqual(f.acquisitions, []);
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.starts, []);
  });
}
