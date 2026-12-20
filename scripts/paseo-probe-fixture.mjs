// Non-shipping architecture probe. No real daemon home, mesh, provider or project.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPaseoClient } from "@getpaseo/client";

const exec = promisify(execFile);
const silent = () => {};
const logger = { debug: silent, info: silent, warn: silent, error: silent };

export async function daemon(t, guard = false) {
  const home = await mkdtemp(join(tmpdir(), "paseo-directory-"));
  const env = { PATH: process.env.PATH, HOME: home, PASEO_HOME: home, TMPDIR: home };
  const cli = async (...args) => (await exec("paseo", args, { cwd: home, env, timeout: 45_000 })).stdout.trim();
  let started = false;
  let pid;
  async function stop() {
    if (!started) return;
    await cli("daemon", "stop", "--home", home, "--timeout", "15", "--force");
    if (pid) await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }));
    started = false;
  }
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  assert.equal(await cli("--version"), "0.21.3");
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const listen = "127.0.0.1:" + server.address().port;
  await new Promise(resolve => server.close(resolve));
  const plugins = {};
  if (guard) {
    const path = await mkdtemp(join(home, "guard-"));
    plugins.guard = { source: "directory", path, required: true };
    await writeFile(join(path, "paseo-plugin.json"), JSON.stringify({
      id: "guard", name: "Directory probe", description: "Disposable hook fixture",
      requirements: { paseo: ">=0.21.3" },
    }));
    await writeFile(join(path, "index.server.ts"), guard(home));
  }
  await writeFile(join(home, "config.json"), JSON.stringify({
    agents: { providers: { probe: { extends: "acp", label: "No model", command: ["/usr/bin/false"] } } },
    pluginsEnabled: Boolean(guard), plugins, daemon: { listen, relay: { enabled: false } },
  }), { mode: 0o600 });
  async function start() {
    started = true;
    await cli("daemon", "start", "--home", home, "--timeout", "30");
    const status = JSON.parse(await cli("daemon", "status", "--home", home, "--json"));
    pid = status.pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.equal(status.daemonVersion, "0.21.3");
    assert.equal(status.listen, listen);
    assert.ok(!status.extraListeners?.length && !status.relay?.enabled);
  }
  await start();
  return { listen, start, stop, home };
}

export async function withClient(origin, check) {
  const client = createPaseoClient({
    url: "ws://" + origin.listen + "/ws", connectTimeoutMs: 5000, reconnect: { enabled: false }, logger,
  });
  try {
    await client.connect();
    return await check(client);
  } finally { await client.close(); }
}
