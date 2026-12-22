#!/usr/bin/env node
// Opt in on Apple Silicon: node scripts/managed-first-use.mjs /absolute/stock-binary-directory
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parse } from "yaml";
import { setTimeout as sleep } from "node:timers/promises";

const pins = {
  "agentmesh-node": "42e5d1ad3405865e7d87fd4a72fd9a50a5d34a0daadb8427bc200adfc209567c",
  "agentmesh-one": "20669a4f837e9555da3142d5252c8e5e48e6eba8033c6df9e4addb9e09d38e3d",
};
const result = { ok: false, scope: "stock-loopback", activations: 0 };
const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => abort.abort());
const check = condition => { if (!condition) throw new Error("Smoke invariant failed"); };
let root, phase = "platform";
process.umask(0o077);
try {
  const source = process.argv[2];
  check(process.platform === "darwin" && process.arch === "arm64" && isAbsolute(source));
  root = await mkdtemp("/tmp/am-use-");
  const home = join(root, ".paseo");
  Object.assign(process.env, { HOME: root, PASEO_HOME: home, TMPDIR: root });
  delete process.env.AGENTMESH_DATA_DIR;
  globalThis.fetch = async () => { throw new Error("Offline smoke"); };
  const { serverHost } = await import("../test/paseo/host.mjs");
  const { AgentMeshClient } = await import("@agentmesh/core");
  const data = join(home, "plugins", "agentmesh");
  const cache = join(data, "runtime");
  phase = "verified_cache";
  await mkdir(cache, { recursive: true, mode: 0o700 });
  for (const [name, digest] of Object.entries(pins)) {
    const bytes = await readFile(join(source, name));
    check(createHash("sha256").update(bytes).digest("hex") === digest);
    await writeFile(join(cache, name), bytes, { flag: "wx", mode: 0o700 });
  }

  async function activate() {
    phase = "startup";
    const cleanup = [];
    let client;
    try {
      const host = await serverHost({ after: fn => cleanup.push(fn) }, null, { home, settings: { enableGoogleAgentMesh: true } });
      const deadline = performance.now() + 60000;
      let status;
      do {
        await sleep(150, undefined, { signal: abort.signal });
        status = await host.rpc("mesh.status");
        if (!status.ready) check(status.error.code === "STARTING");
      } while (!status.ready && performance.now() < deadline);
      check(status.ready && status.runtime === "private" && status.localPeerId);
      const peers = await host.rpc("mesh.peers");
      check(peers.ready && peers.runtime === "private" && peers.peers.length === 0);
      phase = "doctor";
      const { checks } = await host.rpc("mesh.doctor");
      for (const name of ["Private network", "Node connection"]) check(checks.some(c => c.check === name && c.ok));
      phase = "attachment";
      const profile = join(data, "private");
      const config = parse(await readFile(join(profile, "agentmesh-node.yaml"), "utf8"));
      assert.deepEqual(config.services, []);
      client = new AgentMeshClient({ dataDir: join(profile, "node") });
      const mesh = await client.meshInfo();
      check(mesh?.peer_id === status.localPeerId && mesh.attached_routers.length === 1);
      result.activations++;
      return status.localPeerId;
    } finally {
      for (const close of cleanup) await close();
      if (client) {
        try { await assert.rejects(client.meshInfo(), { code: "UNREACHABLE" }); }
        finally { client.stop(); }
      }
    }
  }
  const first = await activate();
  const second = await activate();
  phase = "restart";
  check(first === second);
  result.samePeer = true;
  result.ok = true;
} catch {
  result.failedAt = phase;
} finally {
  try {
    if (root) await rm(root, { recursive: true, force: true });
    result.cleaned = true;
  } catch { result.cleaned = false; }
  result.ok &&= result.cleaned && !abort.signal.aborted;
  if (!result.ok) process.exitCode = 1;
  console.log(JSON.stringify(result));
}
