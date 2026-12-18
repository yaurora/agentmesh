// AGENTMESH_STOCK_BIN_DIR=/absolute/dir node --test test/legacy-repair.test.mjs
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import forge from "node-forge";
import * as core from "@agentmesh/core";

const bins = process.env.AGENTMESH_STOCK_BIN_DIR;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (path, bytes) => writeFile(path, bytes, { flag: "wx", mode: 0o600 });

function certificate() {
  const { pki, md } = forge;
  const pair = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = pair.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 3600000);
  cert.setSubject([{ name: "commonName", value: "localhost" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "basicConstraints", cA: true, critical: true },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames: [
      { type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }, { type: 7, ip: "192.168.71.9" },
    ] }]);
  cert.sign(pair.privateKey, md.sha256.create());
  return { ca: pki.certificateToPem(cert), key: pki.privateKeyToPem(pair.privateKey) };
}

async function api({ port, ca }, admin) {
  const res = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, ca, agent: false, signal: AbortSignal.timeout(3000),
      method: admin ? "POST" : "GET", path: admin ? "/admin/bootstrap-tokens" : "/keys",
      headers: admin ? { Authorization: "Bearer " + admin, "Content-Type": "application/json" } : {},
    }, resolve);
    req.on("error", reject);
    req.end(admin ? JSON.stringify({ role: "mesh:role:node", max_usages: 1, ttl_hours: 1 }) : undefined);
  });
  assert.equal(res.statusCode, admin ? 201 : 200);
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function keys(hub) {
  // Stock KeysResponse starts with repeated field 1 (32-byte Ed25519 keys), then field 2 (sign time).
  const body = await api(hub);
  const set = new Set();
  let i = 0;
  while (body[i] === 0x0a) {
    assert.equal(body[i + 1], 32);
    set.add(digest(body.subarray(i + 2, i + 34)));
    i += 34;
  }
  assert.ok(set.size && body[i] === 0x12);
  return set;
}

test("stock TLS repair preserves the enrolled peer after URL drift and loss of signing-key overlap",
  { skip: !bins, timeout: 90000 }, async t => {
  let phase = "binary verification", root;
  const owned = new Set();
  async function stop(child) {
    if (!owned.has(child)) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await child.done; } finally { clearTimeout(timer); }
  }
  function launch(bin, args, cwd) {
    const child = spawn(bin, args, { cwd, env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"] });
    owned.add(child);
    child.done = new Promise(resolve => child.once("close", code => { owned.delete(child); resolve(code); }));
    child.on("error", () => {});
    let tail = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => {
      tail = (tail + bytes).slice(-8192);
      child.port ??= Number(tail.match(/API URL:\s+https:\/\/127\.0\.0\.1:(\d+)\s/)?.[1]) || undefined;
      if (tail.includes("does not match the mesh this node's stored identity was enrolled with")) child.mismatch = true;
    });
    return child;
  }
  async function hub(dir, tls) {
    await mkdir(dir, { mode: 0o700 });
    const crt = join(dir, "hub.crt"), key = join(dir, "hub.key"), policy = join(dir, "policy.json");
    await save(crt, tls.ca);
    await save(key, tls.key);
    await save(policy, JSON.stringify({ roles: ["node", "router"].map(role => ({
      name: "mesh:role:" + role, allowed_services: ["system://mesh.catalog"], allowed_publish: [],
    })) }));
    const child = launch(join(bins, "agentmesh-one"), ["--data-dir", dir, "--bind-address", "127.0.0.1",
      "--port", "0", "--no-join-token", "--enroll-qr=false", "--policy-file", policy,
      "--tls-cert", crt, "--tls-key", key, "--control-plane-key-rotation-interval", "10s",
      "--control-plane-key-grace-period", "3s", "--router-control-plane-sync-interval", "1s"], dir);
    await t.waitFor(() => assert.ok(child.port && owned.has(child)), { timeout: 10000 });
    return { port: child.port, ca: tls.ca };
  }
  try {
    assert.ok(isAbsolute(bins));
    const nodePath = join(bins, "agentmesh-node");
    assert.equal(digest(await readFile(nodePath)), "42e5d1ad3405865e7d87fd4a72fd9a50a5d34a0daadb8427bc200adfc209567c");
    assert.equal(digest(await readFile(join(bins, "agentmesh-one"))), "20669a4f837e9555da3142d5252c8e5e48e6eba8033c6df9e4addb9e09d38e3d");
    root = await mkdtemp("/tmp/am-r-");
    const dataDir = join(root, "agentmesh-paseo"), hubDir = join(root, "agentmesh-one");
    await mkdir(dataDir, { mode: 0o700 });
    phase = "isolated TLS hubs";
    const wrong = await hub(join(root, "other"), certificate());
    const original = await hub(hubDir, certificate());
    const ca = join(dataDir, "hub.crt"), bootstrap = join(dataDir, "bootstrap-token");
    await save(ca, original.ca);
    const controlPlaneUrl = "https://127.0.0.1:" + original.port;
    const run = (url, extra = []) => launch(nodePath, ["run", "--data-dir", dataDir,
      "--control-plane", url, "--ca-cert", ca, "--allow-loopback", "--listen", "/ip4/127.0.0.1/tcp/0",
      "--bind-addr", "", "--operator-socket-path", "", "--socket-path", "agentmesh.sock",
      "--announce-private=false", ...extra], dataDir);
    const client = new core.AgentMeshClient({ dataDir });
    t.after(() => client.stop());
    async function ready(child) {
      await t.waitFor(async () => {
        await client.refresh();
        assert.ok(owned.has(child) && client.status().ready);
        const info = await client.meshInfo();
        assert.ok(info.peer_id === client.status().localPeerId && info.attached_routers.length === 1);
      }, { timeout: 12000, interval: 150 });
      return client.status().localPeerId;
    }

    phase = "single-use enrollment";
    const initial = await keys(original);
    const admin = (await readFile(join(hubDir, "admin-token"), "utf8")).trim();
    const { token } = JSON.parse(await api(original, admin));
    assert.match(token, /^mesh-bt-[a-f0-9]{32}$/);
    await save(bootstrap, token);
    const first = run("https://localhost:" + original.port, ["--bootstrap-token-path", bootstrap]);
    const peerId = await ready(first);
    await rm(bootstrap);
    await stop(first);
    phase = "stage retired LAN address";
    const stateDir = await mkdtemp(join(root, "state-"));
    try {
      async function state(action) {
        const { stdout } = await promisify(execFile)(nodePath, ["state", action, stateDir,
          "--data-dir", dataDir, ...(action === "import" ? ["--yes"] : [])], {
          cwd: root, env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" }, timeout: 8000,
        });
        assert.ok(stdout.startsWith((action === "export" ? "Exported " : "Imported ") + peerId + " "));
      }
      await state("export");
      const path = join(stateDir, "credential.json");
      const credential = JSON.parse(await readFile(path, "utf8"));
      assert.ok(credential.control_plane_url === "https://localhost:" + original.port);
      credential.control_plane_url = "https://192.168.71.9:" + original.port;
      await writeFile(path, JSON.stringify(credential), { mode: 0o600 });
      await state("import");
    } finally { await rm(stateDir, { recursive: true, force: true }); }
    phase = "offline key rotation";
    const enrolled = await keys(original);
    assert.ok([...initial].every(k => enrolled.has(k)));
    await t.waitFor(async () => {
      const current = await keys(original);
      assert.ok([...enrolled].every(k => !current.has(k)));
    }, { timeout: 25000, interval: 300 });

    phase = "stock address mismatch";
    const failed = run(controlPlaneUrl);
    await t.waitFor(() => assert.ok(!owned.has(failed)), { timeout: 5000 });
    assert.ok(await failed.done && failed.mismatch);
    const options = { dataDir, hubDir, nodePath, controlPlaneUrl, signal: t.signal };
    const database = join(dataDir, "agent.db");
    phase = "wrong authority must not change enrollment";
    const before = digest(await readFile(database));
    await assert.rejects(core.repairLocalEnrollment({ ...options, controlPlaneUrl: "https://127.0.0.1:" + wrong.port }),
      error => error instanceof core.MeshError);
    assert.equal(digest(await readFile(database)), before);
    phase = "local enrollment repair";
    const repaired = await core.repairLocalEnrollment(options);
    assert.equal(repaired.peerId, peerId);
    phase = "unassisted restart";
    assert.equal(await ready(run(controlPlaneUrl)), peerId);
  } catch {
    assert.fail("Stock loopback repair failed at " + phase);
  } finally {
    await Promise.all([...owned].map(stop));
    if (root) await rm(root, { recursive: true, force: true });
  }
});
