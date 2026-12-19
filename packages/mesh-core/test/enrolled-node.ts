import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import forge from "node-forge";

export function hubCertificate(extraIps: string[] = [], extraDns: string[] = []) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 3600_000);
  cert.setSubject([{ name: "commonName", value: "localhost" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "basicConstraints", cA: true }, { name: "subjectAltName", altNames: [
    { type: 7, ip: "127.0.0.1" }, { type: 7, ip: "192.168.12.34" }, { type: 2, value: "localhost" },
    ...extraIps.map(ip => ({ type: 7 as const, ip })),
    ...extraDns.map(value => ({ type: 2 as const, value })),
  ] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const ca = forge.pki.certificateToPem(cert);
  return { cert: ca, key: forge.pki.privateKeyToPem(keys.privateKey) };
}

const binaries = process.env.AGENTMESH_STOCK_BIN_DIR;
export async function enrolledNode(t: TestContext, rotate = false, extraIps: string[] = [], extraDns: string[] = []) {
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
  const { cert: ca, key } = hubCertificate(extraIps, extraDns);
  const crt = join(hubDir, "hub.crt");
  await writeFile(crt, ca, { mode: 0o600 });
  await writeFile(join(dataDir, "hub.crt"), ca, { mode: 0o600 });
  await writeFile(join(hubDir, "hub.key"), key, { mode: 0o600 });
  const start = (port: string, bind = "127.0.0.1") => launch(join(binaries!, "agentmesh-one"), ["--data-dir", hubDir,
    "--tls-cert", crt, "--tls-key", join(hubDir, "hub.key"), "--no-join-token", "--enroll-qr=false",
    "--bind-address", bind, "--port", port, "--control-plane-key-rotation-interval", rotate ? "7s" : "1h",
    "--control-plane-key-grace-period", "1s"], /API URL:\s+https:\/\/[^:]+:(\d+)/);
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
  return { root, nodePath, dataDir, hubDir, ca, call, token, admin, hub, start, initial, state };
}
