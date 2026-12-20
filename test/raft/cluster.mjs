import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const domains = ["macbook", "windows", "nas"];

async function certificates(options) {
  const file = name => join(options.cwd, name);
  const openssl = (...args) => exec("openssl", args, options);
  await writeFile(file("extensions.cnf"), [
    "[ca]", "basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign,cRLSign",
    "[member]", "subjectAltName=IP:127.0.0.1", "extendedKeyUsage=serverAuth,clientAuth",
    "[client]", "extendedKeyUsage=clientAuth",
  ].join("\n"));
  for (const [serial, name] of ["ca", "member", "client"].entries()) {
    await openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=raft-" + name,
      "-keyout", name + ".key", "-out", name + ".csr");
    const signer = name === "ca" ? ["-signkey", "ca.key"] : ["-CA", "ca.crt", "-CAkey", "ca.key"];
    await openssl("x509", "-req", "-in", name + ".csr", ...signer, "-days", "1",
      "-set_serial", String(serial + 1), "-extfile", "extensions.cnf", "-extensions", name, "-out", name + ".crt");
  }
  return { ca: await readFile(file("ca.crt")), cert: await readFile(file("client.crt")), key: await readFile(file("client.key")) };
}

async function endpoints() {
  const sockets = [];
  try {
    for (let i = 0; i < domains.length * 2; i++) {
      const server = createServer();
      sockets.push(server);
      await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    }
    return sockets.map(server => "https://127.0.0.1:" + server.address().port);
  } finally {
    await Promise.all(sockets.map(server => new Promise(resolve => server.close(resolve))));
  }
}

// A linearizable read proves quorum, unlike TCP readiness or a local status response.
function header(endpoint, tls, serializable) {
  return new Promise((resolve, reject) => {
    const req = request(endpoint + "/v3/kv/range", {
      ...tls, agent: false, method: "POST", signal: AbortSignal.timeout(1000),
      headers: { "content-type": "application/json" },
    }, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error("etcd HTTP " + res.statusCode);
          resolve(JSON.parse(data).header);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ key: "cHJvYmU=", serializable }));
  });
}

export async function startCluster() {
  const bin = process.env.ETCD_BIN;
  assert.ok(bin, "Set ETCD_BIN to the etcd 3.7.5 executable");
  const root = await mkdtemp(join(tmpdir(), "raft-"));
  const options = { cwd: root, env: { HOME: root, PATH: process.env.PATH, TMPDIR: root } };
  const children = new Map();
  let closed = false;
  async function terminate(index) {
    const entry = children.get(index);
    if (!entry) return;
    const { child, exited } = entry;
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await exited; } finally { clearTimeout(force); }
    children.delete(index);
  }
  async function close() {
    closed = true;
    await Promise.all([...children.keys()].map(terminate));
    await rm(root, { recursive: true, force: true });
  }

  try {
    assert.match((await exec(bin, ["--version"], { ...options, timeout: 5000 })).stdout, /^etcd Version: 3\.7\.5$/m);
    const tls = await certificates({ ...options, timeout: 10_000 });
    const urls = await endpoints();
    const voters = domains.map((domain, i) => ({ domain, endpoint: urls[i] }));
    const peers = urls.slice(domains.length);
    const initial = domains.map((name, i) => name + "=" + peers[i]).join(",");
    const token = randomUUID();
    let clusterId;

    function launch(index) {
      assert.ok(!closed && voters[index] && !children.has(index));
      const { domain, endpoint } = voters[index];
      const child = spawn(bin, [
        "--name", domain, "--data-dir", join(root, domain),
        "--initial-cluster", initial, "--initial-cluster-token", token,
        "--listen-client-urls", endpoint, "--advertise-client-urls", endpoint,
        "--listen-peer-urls", peers[index], "--initial-advertise-peer-urls", peers[index],
        "--cert-file", "member.crt", "--key-file", "member.key", "--trusted-ca-file", "ca.crt", "--client-cert-auth",
        "--peer-cert-file", "member.crt", "--peer-key-file", "member.key", "--peer-trusted-ca-file", "ca.crt",
        "--peer-client-cert-auth", "--log-level", "error",
      ], { ...options, stdio: ["ignore", "ignore", "pipe"] });
      let error = "";
      child.stderr.on("data", chunk => { error = (error + chunk).slice(-1500); });
      child.once("error", err => { error = err.message; });
      const exited = new Promise(resolve => child.once("close", resolve));
      children.set(index, { child, exited, error: () => error });
    }

    async function ready() {
      const deadline = performance.now() + 25_000;
      for (;;) {
        for (const [i, entry] of children) {
          if (!entry.child.pid || entry.child.exitCode !== null || entry.child.signalCode)
            throw new Error(domains[i] + " exited: " + entry.error());
        }
        let headers;
        try {
          headers = await Promise.all([...children.keys()].map(async i =>
            [i, await header(voters[i].endpoint, tls, children.size < 2)]));
        } catch (error) {
          if (performance.now() >= deadline) throw error;
          await delay(100);
          continue;
        }
        for (const [i, h] of headers) {
          for (const id of [h.cluster_id, h.member_id]) assert.match(id, /^[1-9]\d*$/);
          clusterId ??= h.cluster_id;
          voters[i].memberId ??= h.member_id;
          assert.equal(h.cluster_id, clusterId);
          assert.equal(h.member_id, voters[i].memberId);
        }
        return;
      }
    }
    domains.forEach((_, i) => launch(i));
    await ready();
    assert.equal(new Set(voters.map(v => v.memberId)).size, 3);
    return {
      clusterId, voters, tls, close,
      async stop(index) {
        await terminate(index);
        if (children.size >= 2) await ready();
      },
      async restart(index) {
        await terminate(index);
        launch(index);
        await ready();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
