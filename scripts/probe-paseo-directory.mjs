// Non-shipping architecture probe. No real daemon home, mesh, provider or project.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createPaseoClient } from "@getpaseo/client";

const exec = promisify(execFile);
const silent = () => {};
const logger = { debug: silent, info: silent, warn: silent, error: silent };

async function daemon(t) {
  const home = await mkdtemp(join(tmpdir(), "paseo-directory-"));
  const env = { PATH: process.env.PATH, HOME: home, PASEO_HOME: home, TMPDIR: home };
  const cli = async (...args) => (await exec("paseo", args, { cwd: home, env, timeout: 45_000 })).stdout.trim();
  let started = false;
  async function stop() {
    if (!started) return;
    await cli("daemon", "stop", "--home", home, "--timeout", "15", "--force");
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
  await writeFile(join(home, "config.json"), JSON.stringify({
    pluginsEnabled: false, daemon: { listen, relay: { enabled: false } },
  }), { mode: 0o600 });
  async function start() {
    started = true;
    await cli("daemon", "start", "--home", home, "--timeout", "30");
    const status = JSON.parse(await cli("daemon", "status", "--home", home, "--json"));
    assert.equal(status.daemonVersion, "0.21.3");
    assert.equal(status.listen, listen);
    assert.ok(!status.extraListeners?.length && !status.relay?.enabled);
  }
  await start();
  return { listen, start, stop, home };
}

async function withClient(origin, check) {
  const client = createPaseoClient({
    url: "ws://" + origin.listen + "/ws", connectTimeoutMs: 5000, reconnect: { enabled: false }, logger,
  });
  try {
    await client.connect();
    return await check(client);
  } finally { await client.close(); }
}

test("Paseo directory without Mesh, app or agent execution", { timeout: 180_000 }, async t => {
  const a = await daemon(t);
  const b = await daemon(t);
  const id = await withClient(b, async client => (await client.hosts.list()).self.serverId);
  assert.ok(id);
  async function waitForStatus(client, online) {
    await t.waitFor(async () => {
      const { hosts } = await client.hosts.list();
      assert.equal(hosts.length, 1);
      assert.equal(hosts[0].serverId, id);
      assert.ok(online ? hosts[0].status === "online" : ["offline", "error", "connecting"].includes(hosts[0].status));
    }, { timeout: 25_000, interval: 250 });
  }
  const path = await mkdtemp(join(b.home, "empty-project-"));
  const creation = { source: { kind: "directory", path }, idempotencyKey: randomUUID() };
  let workspaceId;
  async function checkRoute(client) {
    await waitForStatus(client, true);
    const routed = await client.hosts.client(id);
    try {
      const remote = await routed.hosts.list();
      assert.equal(remote.self.serverId, id);
      assert.equal(remote.hosts.length, 0);
      const workspace = await routed.workspaces.create(creation);
      assert.ok(workspace.id);
      workspaceId ??= workspace.id;
      assert.equal(workspace.id, workspaceId);
      const { entries } = await routed.workspaces.list();
      assert.deepEqual(entries.map(entry => entry.id), [workspaceId]);
      assert.equal((await client.workspaces.list()).entries.length, 0);
    } finally { await routed.dispose(); }
  }
  await withClient(a, async client => {
    assert.equal((await client.hosts.list()).hosts.length, 0);
    await client.hosts.add({ connection: b.listen, label: "fixture" });
    await checkRoute(client);
    t.diagnostic("A reached B by server ID. B did not acquire a reciprocal registration.");
  });
  await withClient(a, async client => {
    await checkRoute(client);
    t.diagnostic("Closing and reopening the SDK client retained the daemon registration.");
    await b.stop();
    await waitForStatus(client, false);
    t.diagnostic("The registered host remained visible while the target daemon was down.");
    await b.start();
    await checkRoute(client);
    t.diagnostic("A fresh read route reached the same server ID after restart.");
  });
  await a.stop();
  await a.start();
  await withClient(a, async client => {
    await checkRoute(client);
    // Control: the directory alone must not explain the repeated handle.
    const routed = await client.hosts.client(id);
    try {
      const second = await routed.workspaces.create({ ...creation, idempotencyKey: randomUUID() });
      assert.ok(second.id && second.id !== workspaceId);
      const { entries } = await routed.workspaces.list();
      assert.deepEqual(entries.map(entry => entry.id).sort(), [workspaceId, second.id].sort());
    } finally { await routed.dispose(); }
  });
  t.diagnostic("Four same-key requests created one workspace on B and none on A. A new key created another on B.");
  t.diagnostic("The origin restored the registration from its own home after restart.");
});
