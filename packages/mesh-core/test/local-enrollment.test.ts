import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import forge from "node-forge";
import { MeshError, repairLocalEnrollment } from "../src/index.js";

const binaries = process.env.AGENTMESH_STOCK_BIN_DIR;
test("stock local TLS re-enrollment keeps the peer after offline rotation and an address change", {
  skip: !binaries || process.platform === "win32", timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "am-repair-"));
  const hubDir = join(root, "hub"), dataDir = join(root, "node");
  const nodePath = join(binaries!, "agentmesh-node");
  const options = { cwd: root, env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" } };
  const children: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const stop of children.reverse()) await stop();
    await rm(root, { recursive: true, force: true });
  });
  async function launch(path: string, args: string[], pattern: RegExp) {
    const child = spawn(path, args, { ...options, stdio: ["ignore", "pipe", "ignore"] });
    const done = once(child, "close");
    const stop = async () => { child.kill("SIGTERM"); await done; };
    children.push(stop);
    let banner = "";
    child.stdout.on("data", chunk => { banner += chunk; });
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      const match = pattern.exec(banner);
      if (match) return { value: match[1]!, stop };
      await sleep(100);
    }
    throw new Error("Fixture did not start: " + pattern.source);
  }
  await mkdir(hubDir, { mode: 0o700 });
  await mkdir(dataDir, { mode: 0o700 });
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 3600_000);
  cert.setSubject([{ name: "commonName", value: "localhost" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "basicConstraints", cA: true }, { name: "subjectAltName", altNames: [
    { type: 7, ip: "127.0.0.1" }, { type: 7, ip: "192.168.12.34" }, { type: 2, value: "localhost" },
  ] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const ca = forge.pki.certificateToPem(cert);
  const crt = join(hubDir, "hub.crt");
  await writeFile(crt, ca, { mode: 0o600 });
  await writeFile(join(dataDir, "hub.crt"), ca, { mode: 0o600 });
  await writeFile(join(hubDir, "hub.key"), forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
  const start = (port: string) => launch(join(binaries!, "agentmesh-one"), ["--data-dir", hubDir,
    "--tls-cert", crt, "--tls-key", join(hubDir, "hub.key"), "--no-join-token", "--enroll-qr=false",
    "--bind-address", "127.0.0.1", "--port", port, "--control-plane-key-rotation-interval", "7s",
    "--control-plane-key-grace-period", "1s"], /API URL:\s+https:\/\/127\.0\.0\.1:(\d+)/);
  const hub = await start("0");
  const controlPlaneUrl = "https://127.0.0.1:" + hub.value;
  const admin = (await readFile(join(hubDir, "admin-token"), "utf8")).trim();
  function call(path: string, body?: object) {
    return new Promise<Buffer>((resolve, reject) => {
      const req = request(controlPlaneUrl + path, { ca, agent: false, method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(3000) }, res => {
        const data: Buffer[] = [];
        res.on("data", chunk => data.push(chunk));
        res.on("end", () => res.statusCode! < 300 ? resolve(Buffer.concat(data)) : reject(new Error("Fixture request failed")));
      });
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const token = JSON.parse((await call("/admin/bootstrap-tokens", { role: "mesh:role:node", max_usages: 1 })).toString()).token;
  await writeFile(join(root, "token"), token, { mode: 0o600 });
  const initial = await launch(nodePath, ["run", "--data-dir", dataDir, "--control-plane", controlPlaneUrl,
    "--ca-cert", crt, "--bootstrap-token-path", join(root, "token"), "--bind-addr", "", "--operator-socket-path", "",
    "--socket-path", "agentmesh.sock", "--listen", "/ip4/127.0.0.1/tcp/0", "--allow-loopback"], /PeerID:\s+(\w+)/);
  await initial.stop();
  const state = (action: string, name: string) => promisify(execFile)(nodePath,
    ["state", action, join(root, name), "--data-dir", dataDir, ...(action === "import" ? ["--yes"] : [])],
    { ...options, timeout: 8000 }).catch(() => { throw new Error("Fixture state failure"); });
  await state("export", "old");
  const prior = join(root, "old", "credential.json");
  const credential = JSON.parse(await readFile(prior, "utf8"));
  const oldKey = Buffer.from(credential.trusted_keys[0].public_key, "base64");
  credential.control_plane_url = "https://192.168.12.34:" + hub.value;
  await writeFile(prior, JSON.stringify(credential));
  await state("import", "old");
  const input = { nodePath, dataDir, hubDir, controlPlaneUrl: "https://LocalHost:" + hub.value, signal: t.signal };
  const db = join(dataDir, "agent.db");
  const before = await readFile(db);
  const rejected = (error: unknown) => error instanceof MeshError && !error.message.includes(root) &&
    !error.message.includes(token) && !error.message.includes("127.0.0.1");
  await assert.rejects(repairLocalEnrollment({ ...input, signal: AbortSignal.abort() }), rejected);
  await assert.rejects(repairLocalEnrollment({ ...input, controlPlaneUrl: "http://127.0.0.1:" + hub.value }), rejected);
  await writeFile(join(dataDir, "hub.crt"), ca + ca);
  await assert.rejects(repairLocalEnrollment(input), rejected);
  await writeFile(join(dataDir, "hub.crt"), ca);
  // Simulate replacement during a staged export. The verified snapshot must be invalidated.
  const swapped = join(root, "swapped");
  await writeFile(swapped, before, { mode: 0o600 });
  const shim = join(root, "replace-during-export");
  await writeFile(shim, '#!/bin/sh\n/bin/mv "' + swapped + '" "' + db + '" || exit 1\nexec "' + nodePath + '" "$@"\n', { mode: 0o700 });
  await assert.rejects(repairLocalEnrollment({ ...input, nodePath: shim }), rejected);
  assert.ok(before.equals(await readFile(db)));
  assert.equal(JSON.parse((await call("/admin/bootstrap-tokens")).toString()).tokens
    .filter((row: { role: string }) => row.role === "mesh:role:node").length, 1);
  await chmod(db, 0o644);
  await assert.rejects(repairLocalEnrollment(input), MeshError);
  await chmod(db, 0o600);
  assert.ok(before.equals(await readFile(db)));
  for (let i = 0; i < 70 && (await call("/keys")).includes(oldKey); i++) await sleep(200);
  assert.ok(!(await call("/keys")).includes(oldKey));
  await hub.stop();
  await start(hub.value);
  const { DatabaseSync } = await import("node:sqlite");
  function grants() {
    const db = new DatabaseSync(join(hubDir, "agentmesh.db"), { readOnly: true });
    try {
      return JSON.stringify({
        nodes: db.prepare(`SELECT peer_id, role, enrollment_type, owner_id, labels_json, banned, autonomous_recovery,
          ephemeral FROM nodes ORDER BY peer_id`).all(),

      });
    } finally { db.close(); }
  }
  const originalGrants = grants();
  const originalPolicy = await call("/admin/policy");
  const result = await repairLocalEnrollment(input);
  assert.ok(originalGrants === grants(), "membership and privileges must be unchanged");
  assert.ok(originalPolicy.equals(await call("/admin/policy")), "policy must be unchanged");
  assert.ok((await readFile(join(hubDir, "admin-token"), "utf8")).trim() === admin);
  assert.equal(result.peerId, initial.value);
  await state("export", "current");
  assert.ok((await readFile(join(root, "old", "identity.key"))).equals(await readFile(join(root, "current", "identity.key"))));
  const next = JSON.parse(await readFile(join(root, "current", "credential.json"), "utf8"));
  assert.equal(next.control_plane_url, input.controlPlaneUrl);
  assert.ok(next.trusted_keys.some((row: { public_key: string }) => !Buffer.from(row.public_key, "base64").equals(oldKey)));
  const tokens = JSON.parse((await call("/admin/bootstrap-tokens")).toString()).tokens;
  assert.ok(tokens.some((row: { role: string; revoke_time: string }) => row.role === "mesh:role:node" && row.revoke_time));
});
