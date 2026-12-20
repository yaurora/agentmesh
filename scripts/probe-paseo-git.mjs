// Non-shipping loopback probe. Only disposable, locally generated Git objects.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { daemon, withClient } from "./paseo-probe-fixture.mjs";

const exec = promisify(execFile);
const options = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
  "-c", "credential.helper=", "-c", "commit.gpgSign=false"];
const gitEnv = home => ({ HOME: home, PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
  GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });

// Serialized into B's fixture plugin. Only locally bound constants are passed to Git.
function contribute(server, grant) {
  return server.addHook("workspace.create.before", async (event, context) => {
    const { request } = event;
    const allowed = equal(request.source, grant.source) && equal(request.metadata, grant.metadata)
      && grant.keys.includes(request.idempotencyKey) && !request.agent;
    const missing = !existsSync(grant.repo);
    const record = { event: Object.keys(event), context: Object.keys(context), request: Object.keys(request),
      source: Object.keys(request.source), metadata: Object.keys(request.metadata ?? {}),
      firstAgentContext: Object.keys(request.firstAgentContext ?? {}), allowed, missing };
    appendFileSync(grant.audit, JSON.stringify(record) + "\n");
    if (!allowed) throw new Error("FIXTURE_DENIED");
    if (!existsSync(grant.ready)) throw new Error("PREPARING");
    if (missing) await promisify(execFile)("git", grant.args, grant.options);
    return { ...request, source: { ...grant.source, cwd: grant.repo } };
  });
}

async function routed(t, a, b, check) {
  const id = await withClient(b, async c => (await c.hosts.list()).self.serverId);
  await withClient(a, async c => {
    await c.hosts.add({ connection: b.listen, label: "fixture" });
    await t.waitFor(async () => assert.ok((await c.hosts.list()).hosts.some(h =>
      h.serverId === id && h.status === "online")), { timeout: 20000 });
    const target = await c.hosts.client(id);
    try {
      assert.equal((await target.hosts.list()).self.serverId, id);
      await check(target.workspaces);
      assert.equal((await c.workspaces.list()).entries.length, 0);
    } finally { await target.dispose(); }
  });
}

test("Paseo 0.21.3 routed worktree creation without cwd or projectId", { timeout: 180000 }, async t => {
  const source = { kind: "worktree", action: "branch-off", baseBranch: "main" };
  const metadata = { repoId: randomUUID(), attempt: randomUUID() };
  const key = randomUUID();
  const input = { source, metadata, idempotencyKey: key };
  const fresh = { ...input, idempotencyKey: randomUUID() };
  const deniedKey = randomUUID();
  const a = await daemon(t);
  const absent = await daemon(t);
  await routed(t, a, absent, async workspaces => {
    await assert.rejects(workspaces.create(input));
    assert.equal((await workspaces.list()).entries.length, 0);
    t.diagnostic("Absent plugin + pathless source rejected with zero workspaces.");
  });
  await absent.stop();

  const b = await daemon(t, home => {
    const repo = join(home, "approved");
    const grant = { source, metadata, keys: [key, fresh.idempotencyKey, deniedKey],
      repo, audit: join(home, "observations"), ready: join(home, "ready"),
      args: [...options, "clone", "--no-local", "--", join(home, "seed.git"), repo],
      options: { cwd: home, env: gitEnv(home), timeout: 5000 } };
    return `
      import { existsSync, appendFileSync } from "node:fs";
      import { execFile } from "node:child_process";
      import { promisify, isDeepStrictEqual as equal } from "node:util";
      export default server => (${contribute.toString()})(server, ${JSON.stringify(grant)});
    `;
  });
  const git = async (...args) => (await exec("git", [...options, ...args], {
    cwd: b.home, env: gitEnv(b.home), timeout: 5000,
  })).stdout.trim();
  await git("init", "-b", "main", "seed");
  await writeFile(join(b.home, "seed", "proof"), "disposable\n");
  await git("-C", "seed", "add", "proof");
  await git("-C", "seed", "-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", "commit", "-m", "fixture");
  await git("clone", "--bare", "--no-local", "--", "seed", "seed.git");
  const head = await git("-C", "seed", "rev-parse", "HEAD");
  const observations = async () => (await readFile(join(b.home, "observations"), "utf8")).trim().split("\n").map(JSON.parse);
  await routed(t, a, b, async workspaces => {
    await assert.rejects(workspaces.create({ ...input, metadata: { ...metadata, repoId: randomUUID() },
      idempotencyKey: deniedKey }), /FIXTURE_DENIED/);
    await assert.rejects(access(join(b.home, "approved")), { code: "ENOENT" });
    assert.equal((await workspaces.list()).entries.length, 0);
    const [denied] = await observations();
    t.diagnostic("Denied before clone. Hook keys: " + JSON.stringify(denied));
    assert.ok(denied.missing && !denied.allowed);
    await assert.rejects(workspaces.create(input), /PREPARING/);
    assert.equal((await workspaces.list()).entries.length, 0);
    await assert.rejects(access(join(b.home, "approved")), { code: "ENOENT" });
    const preparing = await observations();
    assert.equal(preparing.length, 2);
    assert.ok(preparing[1].allowed && preparing[1].missing);
    await writeFile(join(b.home, "ready"), "ready", { flag: "wx", mode: 0o600 });
    await assert.rejects(workspaces.create(input), /PREPARING/);
    assert.deepEqual(await observations(), preparing);
    assert.equal((await workspaces.list()).entries.length, 0);
    await assert.rejects(access(join(b.home, "approved")), { code: "ENOENT" });
    t.diagnostic("Same key after readiness replayed PREPARING without rerunning the hook or cloning.");
    // Separate positive control after a definite refusal, never an automatic retry policy.
    const first = await workspaces.create(fresh);
    const resumed = await observations();
    assert.equal(resumed.length, 3);
    assert.ok(resumed[2].allowed && resumed[2].missing);
    t.diagnostic("A separately approved fresh key reached the hook with the same source and metadata.");
    const again = await workspaces.create(fresh);
    assert.ok(first.id && first.id === again.id);
    assert.deepEqual((await workspaces.list()).entries.map(w => w.id), [first.id]);
    const hooks = await observations();
    assert.deepEqual(hooks, resumed);
    const paths = (await git("-C", "approved", "worktree", "list", "--porcelain"))
      .split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
    assert.equal(paths.length, 2);
    assert.equal(paths[0], await realpath(join(b.home, "approved")));
    assert.ok(paths[1].startsWith(await realpath(b.home) + "/"));
    t.diagnostic("Routed response exposes the target checkout path: " +
      Boolean(first.directory && await realpath(first.directory) === paths[1]));
    assert.equal(await git("-C", paths[1], "rev-parse", "HEAD"), head);
    assert.equal(await readFile(join(paths[1], "proof"), "utf8"), "disposable\n");
    t.diagnostic("Successful replay returned the same workspace without rerunning the hook. One linked checkout.");
  });
});
