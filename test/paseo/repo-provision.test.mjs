import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import * as core from "@agentmesh/core";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);

function loadPluginModule(file) {
  const result = buildSync({
    entryPoints: ["packages/paseo-plugin/" + file],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  const modules = {
    "@agentmesh/core": core,
    "@getpaseo/plugin/server": { defineAgentTool: t => t },
  };
  const load = name => (Object.hasOwn(modules, name) ? modules[name] : require(name));
  new Function("module", "require", result.outputFiles[0].text)(mod, load);
  return mod.exports;
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...extraEnv,
    },
  }).trim();
}

async function createSampleGitRepo(dir, { originUrl } = {}) {
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  await writeFile(join(dir, "README.md"), "# AgentMesh Provision Test\n");
  await writeFile(join(dir, "app.txt"), "v1-committed\n");
  // Untracked secret file that MUST NEVER be bundled or transferred.
  await writeFile(join(dir, ".env"), "TOP_SECRET_VALUE=must-never-leak\n");
  git(dir, ["add", "README.md", "app.txt"]);
  git(dir, ["commit", "-m", "initial commit"]);
  if (originUrl) {
    git(dir, ["remote", "add", "origin", originUrl]);
  }
  const sha = git(dir, ["rev-parse", "HEAD"]);
  return { dir, sha };
}

function makeRealGitRemoteHost({ serverId, paseoHome, initialProjects = [], supportManagedDirectory = true }) {
  const projects = [...initialProjects];
  const workspaces = [];
  const agents = new Map();
  let seq = 0;
  let identityOverride = null;

  const api = {
    hosts: {
      list: async () => ({ self: { serverId: identityOverride ?? serverId, label: serverId }, hosts: [] }),
    },
    providers: {
      snapshot: async () => ({
        entries: [{
          provider: "codex",
          enabled: true,
          status: "ready",
          models: [{ id: "gpt-5", isDefault: true }],
          modes: [{ id: "edit" }],
        }],
      }),
    },
    projects: {
      list: async () => ({ projects }),
    },
    workspaces: {
      list: async () => ({
        entries: workspaces.filter(w => !w.archived).map(w => ({
          id: w.id,
          workspaceDirectory: w.directory,
          projectId: w.projectId,
          background: w.background,
        })),
      }),
      create: async input => {
        seq++;
        const id = `wks_${serverId}_${seq}`;
        const kind = input.source?.kind;
        if (kind === "managed_directory") {
          if (!supportManagedDirectory) {
            throw new Error("Projectless workspaces require a newer client (managed_directory unsupported).");
          }
          const wsDir = join(paseoHome, "workspaces", id);
          await mkdir(wsDir, { recursive: true });
          const rec = { id, directory: wsDir, projectId: null, kind, background: Boolean(input.background), archived: false };
          workspaces.push(rec);
          return {
            id,
            directory: wsDir,
            current: () => ({ id, workspaceDirectory: wsDir, projectId: null }),
            agents: {
              create: async opts => {
                const agId = `ag_${serverId}_${seq}`;
                agents.set(agId, { id: agId, workspaceId: id, cwd: wsDir, status: "running", labels: opts.labels ?? {} });
                return { id: agId };
              },
            },
            archive: async () => {
              rec.archived = true;
              await rm(wsDir, { recursive: true, force: true });
            },
          };
        }
        const cwd = input.source?.cwd ?? input.source?.path ?? join(paseoHome, "tmp", id);
        await mkdir(cwd, { recursive: true });
        let projectId = null;
        if (kind === "worktree" && !input.background) {
          // Real Paseo auto-registers non-managed worktree paths into projects.list().
          const existing = projects.find(p => p.projectRootPath === cwd);
          if (existing) {
            projectId = existing.projectId;
          } else {
            projectId = `prj_reg_${seq}`;
            projects.push({
              projectId,
              projectDisplayName: basename(cwd),
              projectRootPath: cwd,
              projectKind: "git",
            });
          }
        }
        const rec = { id, directory: cwd, projectId, kind, background: Boolean(input.background), archived: false };
        workspaces.push(rec);
        return {
          id,
          directory: cwd,
          current: () => ({ id, workspaceDirectory: cwd, projectId }),
          agents: {
            create: async opts => {
              const agId = `ag_${serverId}_${seq}`;
              agents.set(agId, { id: agId, workspaceId: id, cwd, status: "running", labels: opts.labels ?? {} });
              return { id: agId };
            },
          },
          archive: async () => { rec.archived = true; },
        };
      },
    },
    agents: {
      list: async () => ({
        entries: [...agents.values()].map(a => ({ agent: a })),
        pageInfo: { hasMore: false },
      }),
      ref: id => ({
        id,
        current: () => agents.get(id) ?? null,
        refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
      }),
    },
    terminals: {
      create: async opts => {
        const child = spawn(opts.command, opts.args, {
          env: { ...process.env, PASEO_HOME: paseoHome },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", chunk => { output += chunk; });
        child.stderr.on("data", chunk => { output += chunk; });
        return {
          id: `term_${child.pid}`,
          write: data => {
            if (!child.killed && child.stdin.writable) child.stdin.write(data);
            return data.length;
          },
          capture: async () => ({
            terminalId: `term_${child.pid}`,
            lines: output.split(/\r?\n/),
            totalLines: output.split(/\r?\n/).length,
            requestId: "req",
          }),
          kill: async () => {
            if (!child.killed) child.kill("SIGTERM");
          },
        };
      },
    },
    dispose: async () => {},
  };

  return {
    api,
    projects,
    workspaces,
    agents,
    setIdentityOverride: id => { identityOverride = id; },
  };
}

function createProvisionStack(t, { selfHome, selfProjects, remotes, allowFileRemote = false }) {
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = selfHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
  });

  const blocksMod = loadPluginModule("server/blocks.ts");
  const routingMod = loadPluginModule("server/routing.ts");
  const transferMod = loadPluginModule("server/transfer.ts");
  const dispatchMod = loadPluginModule("server/dispatch.ts");

  const rpcs = new Map();
  const serverCtx = {
    handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }),
    addHook: () => () => {},
  };
  const v2Dir = join(selfHome, "plugins", "agentmesh-v2");
  const blocks = blocksMod.registerBlocks(serverCtx, { storePath: join(v2Dir, "blocks.json") });
  const routing = routingMod.registerRouting(serverCtx, blocks, { storePath: join(v2Dir, "routing.json") });
  const transfer = transferMod.registerTransfer(serverCtx, blocks, {
    configPath: join(v2Dir, "transfer-config.json"),
    receiptsPath: join(v2Dir, "transfer-receipts.json"),
    inboxDir: join(v2Dir, "inbox"),
    directBindHost: "127.0.0.1",
    directCandidatesOverride: port => [{ ip: "127.0.0.1", port, kind: "direct" }],
    tunnelLauncherOverride: null,
    workerPollIntervalMs: 30,
  });
  const dispatcher = dispatchMod.registerDispatch(serverCtx, blocks, routing, {
    storePath: join(v2Dir, "receipts.json"),
    transfer,
    allowFileRemoteForTests: allowFileRemote,
    workerPollIntervalMs: 30,
  });
  t.after(() => transfer.dispose());

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP", os: "darwin", arch: "arm64" },
        hosts: Object.keys(remotes).map(id => ({
          serverId: id,
          label: id,
          status: "online",
          enabled: true,
        })),
      }),
      client: async id => {
        if (!remotes[id]) throw new Error("unknown host");
        return remotes[id].api;
      },
    },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "edit" }] }],
      }),
    },
    projects: { list: async () => ({ projects: selfProjects }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };

  const call = async (name, input) => {
    const rpc = rpcs.get(name);
    assert.ok(rpc, `missing rpc ${name}`);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo }));
  };

  return { blocks, routing, transfer, dispatcher, paseo, call };
}

test("RP-3 & RP-7: provisionRepo bundle transfers committed history over E2EE into bare cache + managed_directory without polluting projects.list, strips origin creds, excludes .env, and honors guardrails", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentmesh-rp3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfHome = join(root, "self-home");
  const remoteHome = join(root, "win-home");
  const srcRepoDir = join(root, "src-repos", "demo-app");
  await mkdir(selfHome, { recursive: true });
  await mkdir(remoteHome, { recursive: true });

  const { sha } = await createSampleGitRepo(srcRepoDir, {
    originUrl: "https://alice:ghp_secretToken42@github.com/acme/demo-app.git",
  });

  const remoteWin = makeRealGitRemoteHost({ serverId: "srv_win", paseoHome: remoteHome, initialProjects: [] });
  const stack = createProvisionStack(t, {
    selfHome,
    selfProjects: [{ projectId: "prj_demo", projectDisplayName: "demo-app", projectRootPath: srcRepoDir, projectKind: "git" }],
    remotes: { srv_win: remoteWin },
  });

  await stack.call("mesh.routing-policy", { action: "setHost", serverId: "srv_win", patch: { os: "win32" } });

  // RP-7: blocks.json blocks provisioning BEFORE any transfer happens.
  await stack.call("mesh.project-block", { serverId: "srv_win", project: "demo-app", blocked: true });
  const blocked = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "demo-app",
    prompt: "Should be blocked",
    provisionRepo: "bundle",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, "PROJECT_BLOCKED");
  assert.equal((await stack.transfer.list()).receipts.length, 0, "blocked dispatch must perform zero bundle transfers");
  await stack.call("mesh.project-block", { serverId: "srv_win", project: "demo-app", blocked: false });

  // RP-3: Dispatch to srv_win (which has 0 projects) via auto + requiredOs win32 + provisionRepo bundle.
  const dispatched = await stack.call("mesh.dispatch", {
    targetServerId: "auto",
    project: "demo-app",
    prompt: "Run unit tests on Windows",
    idempotencyKey: "k-rp3-1",
    routing: { requiredOs: "win32" },
    provisionRepo: "bundle",
  });
  assert.equal(dispatched.ok, true, `expected ok dispatch, got ${JSON.stringify(dispatched)}`);
  assert.equal(dispatched.receipt.targetServerId, "srv_win");
  assert.equal(dispatched.routeSummary?.provisioned, true);
  assert.equal(dispatched.routeSummary?.provisionStrategy, "bundle");
  assert.equal(dispatched.routeSummary?.registeredAsProject, false);

  // Zero projects.list() pollution on target host.
  assert.equal(remoteWin.projects.length, 0);

  // Managed directory workspace contains exact commit, NO .env, and credential-stripped origin URL.
  const managedWs = remoteWin.workspaces.find(w => w.kind === "managed_directory" && !w.archived);
  assert.ok(managedWs, "expected managed_directory workspace on target");
  assert.equal(git(managedWs.directory, ["rev-parse", "HEAD"]), sha);
  assert.equal(await readFile(join(managedWs.directory, "app.txt"), "utf8"), "v1-committed\n");
  assert.equal(existsSync(join(managedWs.directory, ".env")), false, "untracked .env must never be bundled");
  const remoteOrigin = git(managedWs.directory, ["remote", "get-url", "origin"]);
  assert.equal(remoteOrigin, "https://github.com/acme/demo-app.git");
  assert.equal(remoteOrigin.includes("secretToken"), false);

  // Bare cache exists under remote's agentmesh-v2/repo-cache/ and staging bundles were cleaned up.
  const cacheDir = join(remoteHome, "plugins", "agentmesh-v2", "repo-cache");
  assert.equal(existsSync(cacheDir), true);
  assert.equal(existsSync(join(selfHome, "plugins", "agentmesh-v2", "inbox", "repo-staging")), false);

  // Idempotent retry reuses confirmed receipt without triggering a second transfer.
  const transfersAfterFirst = (await stack.transfer.list()).receipts.length;
  assert.equal(transfersAfterFirst, 1);
  const replayed = await stack.call("mesh.dispatch", {
    targetServerId: "auto",
    project: "demo-app",
    prompt: "Run unit tests on Windows",
    idempotencyKey: "k-rp3-1",
    routing: { requiredOs: "win32" },
    provisionRepo: "bundle",
  });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.reused, true);
  assert.equal((await stack.transfer.list()).receipts.length, 1);
});

test("RP-5 (bundle cap) & REPO_SOURCE_NOT_FOUND & PROJECTLESS_UNSUPPORTED fail closed cleanly", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentmesh-rp5-cap-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfHome = join(root, "self-home");
  const remoteHome = join(root, "win-home");
  const bigRepoDir = join(root, "src-repos", "big-app");
  const nonGitDir = join(root, "src-repos", "notes");
  await mkdir(selfHome, { recursive: true });
  await mkdir(remoteHome, { recursive: true });
  await mkdir(nonGitDir, { recursive: true });

  await createSampleGitRepo(bigRepoDir);
  // Commit 1.2 MiB of incompressible random bytes so git bundle exceeds 1 MiB cap.
  await writeFile(join(bigRepoDir, "blob.bin"), randomBytes(1_250_000));
  git(bigRepoDir, ["add", "blob.bin"]);
  git(bigRepoDir, ["commit", "-m", "add large binary"]);

  const remoteWin = makeRealGitRemoteHost({ serverId: "srv_win", paseoHome: remoteHome, initialProjects: [] });
  const remoteOld = makeRealGitRemoteHost({ serverId: "srv_old", paseoHome: join(root, "old-home"), initialProjects: [], supportManagedDirectory: false });
  await mkdir(join(root, "old-home"), { recursive: true });

  const stack = createProvisionStack(t, {
    selfHome,
    selfProjects: [
      { projectId: "prj_big", projectDisplayName: "big-app", projectRootPath: bigRepoDir, projectKind: "git" },
      { projectId: "prj_notes", projectDisplayName: "notes", projectRootPath: nonGitDir, projectKind: "non_git" },
    ],
    remotes: { srv_win: remoteWin, srv_old: remoteOld },
  });

  // Non-git source fails closed with REPO_SOURCE_NOT_FOUND.
  const nonGit = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "notes",
    prompt: "Cannot bundle non-git",
    provisionRepo: "bundle",
  });
  assert.equal(nonGit.ok, false);
  assert.equal(nonGit.errorCode, "REPO_SOURCE_NOT_FOUND");

  // Bundle exceeding maxBundleBytes fails closed with REPO_BUNDLE_TOO_LARGE and zero transfers.
  const tooBig = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "big-app",
    prompt: "Too large",
    provisionRepo: "bundle",
    provisionOptions: { maxBundleBytes: 1024 * 1024 },
  });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.errorCode, "REPO_BUNDLE_TOO_LARGE");
  assert.equal((await stack.transfer.list()).receipts.length, 0);

  // Older Paseo host lacking managed_directory fails closed with PROJECTLESS_UNSUPPORTED on registerAsProject: false.
  const smallRepoDir = join(root, "src-repos", "tiny-app");
  await createSampleGitRepo(smallRepoDir);
  const stackOld = createProvisionStack(t, {
    selfHome,
    selfProjects: [{ projectId: "prj_tiny", projectDisplayName: "tiny-app", projectRootPath: smallRepoDir, projectKind: "git" }],
    remotes: { srv_old: remoteOld },
  });
  const oldFail = await stackOld.call("mesh.dispatch", {
    targetServerId: "srv_old",
    project: "tiny-app",
    prompt: "Needs managed_directory",
    provisionRepo: "bundle",
  });
  assert.equal(oldFail.ok, false);
  assert.equal(oldFail.errorCode, "PROJECTLESS_UNSUPPORTED");
});

test("RP-4: second dispatch after new commit transfers an incremental bundle (bundle-incremental) reusing target bare cache", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentmesh-rp4-inc-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfHome = join(root, "self-home");
  const remoteHome = join(root, "win-home");
  const srcRepoDir = join(root, "src-repos", "inc-app");
  await mkdir(selfHome, { recursive: true });
  await mkdir(remoteHome, { recursive: true });

  await createSampleGitRepo(srcRepoDir, { originUrl: "https://github.com/acme/inc-app.git" });
  // Add a 200 KiB incompressible blob in commit 1 so a full bundle is >200 KiB while an incremental delta is <2 KiB.
  await writeFile(join(srcRepoDir, "base.bin"), randomBytes(200_000));
  git(srcRepoDir, ["add", "base.bin"]);
  git(srcRepoDir, ["commit", "-m", "add base binary"]);
  const sha1 = git(srcRepoDir, ["rev-parse", "HEAD"]);

  const remoteWin = makeRealGitRemoteHost({ serverId: "srv_win", paseoHome: remoteHome, initialProjects: [] });
  const stack = createProvisionStack(t, {
    selfHome,
    selfProjects: [{ projectId: "prj_inc", projectDisplayName: "inc-app", projectRootPath: srcRepoDir, projectKind: "git" }],
    remotes: { srv_win: remoteWin },
  });

  // First dispatch transfers full bundle.
  const first = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "inc-app",
    prompt: "First pass",
    idempotencyKey: "k-inc-1",
    provisionRepo: "bundle",
  });
  assert.equal(first.ok, true);
  assert.equal(first.routeSummary?.provisionStrategy, "bundle");
  const firstTransferBytes = (await stack.transfer.list()).receipts[0]?.bytesTransferred ?? 0;
  assert.ok(firstTransferBytes > 150_000, `expected >150KB initial bundle, got ${firstTransferBytes}`);

  // Make a tiny second commit on source and dispatch again.
  await writeFile(join(srcRepoDir, "app.txt"), "v2-incremental\n");
  git(srcRepoDir, ["add", "app.txt"]);
  git(srcRepoDir, ["commit", "-m", "tiny update"]);
  const sha2 = git(srcRepoDir, ["rev-parse", "HEAD"]);
  assert.notEqual(sha1, sha2);

  const second = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "inc-app",
    prompt: "Second pass",
    idempotencyKey: "k-inc-2",
    provisionRepo: "bundle",
  });
  assert.equal(second.ok, true, `expected ok incremental dispatch, got ${JSON.stringify(second)}`);
  assert.equal(second.routeSummary?.provisionStrategy, "bundle-incremental");

  const receipts = (await stack.transfer.list()).receipts;
  assert.equal(receipts.length, 2);
  const newestBytes = receipts[0]?.bytesTransferred ?? Infinity;
  assert.ok(newestBytes < 20_000, `expected tiny incremental bundle (<20KB), got ${newestBytes}`);

  const latestWs = remoteWin.workspaces.filter(w => w.kind === "managed_directory").at(-1);
  assert.equal(git(latestWs.directory, ["rev-parse", "HEAD"]), sha2);
  assert.equal(await readFile(join(latestWs.directory, "app.txt"), "utf8"), "v2-incremental\n");
  assert.equal(remoteWin.projects.length, 0);
});

test("RP-5 (clone & auto fallback): provisionRepo auto falls back from oversized bundle to clone, and clone fails closed without origin", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentmesh-rp5-auto-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfHome = join(root, "self-home");
  const remoteHome = join(root, "win-home");
  const bareOriginDir = join(root, "origin-bare", "auto-app.git");
  const srcRepoDir = join(root, "src-repos", "auto-app");
  const noOriginDir = join(root, "src-repos", "local-only");
  await mkdir(selfHome, { recursive: true });
  await mkdir(remoteHome, { recursive: true });
  await mkdir(bareOriginDir, { recursive: true });
  git(bareOriginDir, ["init", "--bare"]);

  await createSampleGitRepo(srcRepoDir, { originUrl: `file://${bareOriginDir}` });
  await writeFile(join(srcRepoDir, "large.bin"), randomBytes(1_250_000));
  git(srcRepoDir, ["add", "large.bin"]);
  git(srcRepoDir, ["commit", "-m", "large asset"]);
  git(srcRepoDir, ["push", "-u", "origin", "main"]);
  const sha = git(srcRepoDir, ["rev-parse", "HEAD"]);

  await createSampleGitRepo(noOriginDir);

  const remoteWin = makeRealGitRemoteHost({ serverId: "srv_win", paseoHome: remoteHome, initialProjects: [] });
  const stack = createProvisionStack(t, {
    selfHome,
    selfProjects: [
      { projectId: "prj_auto", projectDisplayName: "auto-app", projectRootPath: srcRepoDir, projectKind: "git" },
      { projectId: "prj_local", projectDisplayName: "local-only", projectRootPath: noOriginDir, projectKind: "git" },
    ],
    remotes: { srv_win: remoteWin },
    allowFileRemote: true,
  });

  // In "auto" mode with bundle > 1 MiB cap and valid remote origin, falls back to "clone" with zero bundle transfer!
  const fallback = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "auto-app",
    prompt: "Run via auto clone fallback",
    idempotencyKey: "k-auto-1",
    provisionRepo: "auto",
    provisionOptions: { maxBundleBytes: 1024 * 1024 },
  });
  assert.equal(fallback.ok, true, `expected auto fallback ok, got ${JSON.stringify(fallback)}`);
  assert.equal(fallback.routeSummary?.provisioned, true);
  assert.equal(fallback.routeSummary?.provisionStrategy, "clone");
  assert.equal(fallback.routeSummary?.registeredAsProject, false);
  assert.equal((await stack.transfer.list()).receipts.length, 0, "clone fallback must not transfer a bundle");
  const ws = remoteWin.workspaces.find(w => w.kind === "managed_directory");
  assert.equal(git(ws.directory, ["rev-parse", "HEAD"]), sha);

  // Explicit "clone" mode on a repo without origin fails closed with REPO_PROVISION_FAILED.
  const noOrig = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "local-only",
    prompt: "No origin",
    provisionRepo: "clone",
  });
  assert.equal(noOrig.ok, false);
  assert.equal(noOrig.errorCode, "REPO_PROVISION_FAILED");
});

test("RP-6: opt-in registerAsProject (request & host policy) lands in reposRoot/<name>, registers worktree project, and guards REPO_PATH_CONFLICT", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentmesh-rp6-reg-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfHome = join(root, "self-home");
  const remoteHome = join(root, "win-home");
  const customReposRoot = join(root, "win-repos-root");
  const srcRepoDir = join(root, "src-repos", "perm-app");
  const conflictRepoDir = join(root, "src-repos", "conflict-app");
  await mkdir(selfHome, { recursive: true });
  await mkdir(remoteHome, { recursive: true });
  await mkdir(customReposRoot, { recursive: true });

  const { sha } = await createSampleGitRepo(srcRepoDir, { originUrl: "https://github.com/acme/perm-app.git" });
  await createSampleGitRepo(conflictRepoDir, { originUrl: "https://github.com/acme/conflict-app.git" });

  // Pre-create an unrelated non-git directory at customReposRoot/conflict-app.
  const occupiedPath = join(customReposRoot, "conflict-app");
  await mkdir(occupiedPath, { recursive: true });
  await writeFile(join(occupiedPath, "keep.txt"), "do-not-overwrite\n");

  const remoteWin = makeRealGitRemoteHost({ serverId: "srv_win", paseoHome: remoteHome, initialProjects: [] });
  const stack = createProvisionStack(t, {
    selfHome,
    selfProjects: [
      { projectId: "prj_perm", projectDisplayName: "perm-app", projectRootPath: srcRepoDir, projectKind: "git" },
      { projectId: "prj_conf", projectDisplayName: "conflict-app", projectRootPath: conflictRepoDir, projectKind: "git" },
    ],
    remotes: { srv_win: remoteWin },
  });

  // Configure host policy reposRoot + registerProvisionedRepos: true.
  await stack.call("mesh.routing-policy", {
    action: "setHost",
    serverId: "srv_win",
    patch: { reposRoot: customReposRoot, registerProvisionedRepos: true },
  });

  // Conflicting unrelated folder fails closed with REPO_PATH_CONFLICT before any bundle transfer and leaves keep.txt intact!
  const conflictRes = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "conflict-app",
    prompt: "Must not clobber",
    provisionRepo: "bundle",
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.errorCode, "REPO_PATH_CONFLICT");
  assert.equal(await readFile(join(occupiedPath, "keep.txt"), "utf8"), "do-not-overwrite\n");
  assert.equal((await stack.transfer.list()).receipts.length, 0);

  // Clean registerAsProject (inherited from host policy) lands in customReposRoot/perm-app and registers in projects.list().
  const registered = await stack.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "perm-app",
    prompt: "Provision permanently",
    idempotencyKey: "k-reg-1",
    provisionRepo: "bundle",
  });
  assert.equal(registered.ok, true, `expected registered ok, got ${JSON.stringify(registered)}`);
  assert.equal(registered.routeSummary?.provisioned, true);
  assert.equal(registered.routeSummary?.registeredAsProject, true);

  const landedPath = join(customReposRoot, "perm-app");
  assert.equal(existsSync(landedPath), true);
  assert.equal(git(landedPath, ["rev-parse", "HEAD"]), sha);
  assert.equal(git(landedPath, ["remote", "get-url", "origin"]), "https://github.com/acme/perm-app.git");
  assert.equal(remoteWin.projects.some(p => p.projectRootPath === landedPath), true, "Paseo must register worktree path as permanent project");

  // Explicit request registerAsProject: false overrides host policy registerProvisionedRepos: true.
  const overrideRepoDir = join(root, "src-repos", "ephemeral-override");
  await createSampleGitRepo(overrideRepoDir, { originUrl: "https://github.com/acme/ephemeral-override.git" });
  const stackOverride = createProvisionStack(t, {
    selfHome,
    selfProjects: [{ projectId: "prj_ov", projectDisplayName: "ephemeral-override", projectRootPath: overrideRepoDir, projectKind: "git" }],
    remotes: { srv_win: remoteWin },
  });
  const projCountBefore = remoteWin.projects.length;
  const ovRes = await stackOverride.call("mesh.dispatch", {
    targetServerId: "srv_win",
    project: "ephemeral-override",
    prompt: "Override host policy to managed_directory",
    idempotencyKey: "k-ov-1",
    provisionRepo: "bundle",
    provisionOptions: { registerAsProject: false },
  });
  assert.equal(ovRes.ok, true);
  assert.equal(ovRes.routeSummary?.registeredAsProject, false);
  assert.equal(remoteWin.projects.length, projCountBefore, "explicit registerAsProject: false must not pollute projects.list()");
});

test("RP-8 failover: class_a failover with provisionRepo bundle fails over onto a backup worker that lacks the repository", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentmesh-rp8-fo-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfHome = join(root, "self-home");
  const macAHome = join(root, "maca-home");
  const macBHome = join(root, "macb-home");
  const srcRepoDir = join(root, "src-repos", "fo-app");
  const macARepoDir = join(root, "maca-repos", "fo-app");
  await mkdir(selfHome, { recursive: true });
  await mkdir(macAHome, { recursive: true });
  await mkdir(macBHome, { recursive: true });

  const { sha } = await createSampleGitRepo(srcRepoDir, { originUrl: "https://github.com/acme/fo-app.git" });
  git(root, ["clone", srcRepoDir, macARepoDir]);

  let now = 1_700_000_000_000;
  let macAOnline = true;
  const remoteA = makeRealGitRemoteHost({
    serverId: "srv_maca",
    paseoHome: macAHome,
    initialProjects: [{ projectId: "prj_fo_a", projectDisplayName: "fo-app", projectRootPath: macARepoDir, projectKind: "git" }],
  });
  const remoteB = makeRealGitRemoteHost({
    serverId: "srv_macb",
    paseoHome: macBHome,
    initialProjects: [],
  });

  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = selfHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
  });

  const blocksMod = loadPluginModule("server/blocks.ts");
  const routingMod = loadPluginModule("server/routing.ts");
  const transferMod = loadPluginModule("server/transfer.ts");
  const dispatchMod = loadPluginModule("server/dispatch.ts");
  const failoverMod = loadPluginModule("server/failover.ts");

  const rpcs = new Map();
  const serverCtx = { handle: (contract, fn) => rpcs.set(contract.name, { contract, fn }), addHook: () => () => {} };
  const v2Dir = join(selfHome, "plugins", "agentmesh-v2");
  const blocks = blocksMod.registerBlocks(serverCtx, { storePath: join(v2Dir, "blocks.json") });
  const routing = routingMod.registerRouting(serverCtx, blocks, { storePath: join(v2Dir, "routing.json") });
  const transfer = transferMod.registerTransfer(serverCtx, blocks, {
    configPath: join(v2Dir, "transfer-config.json"),
    receiptsPath: join(v2Dir, "transfer-receipts.json"),
    inboxDir: join(v2Dir, "inbox"),
    directBindHost: "127.0.0.1",
    directCandidatesOverride: port => [{ ip: "127.0.0.1", port, kind: "direct" }],
    tunnelLauncherOverride: null,
    workerPollIntervalMs: 30,
  });
  const dispatcher = dispatchMod.registerDispatch(serverCtx, blocks, routing, {
    storePath: join(v2Dir, "receipts.json"),
    now: () => now,
    transfer,
    workerPollIntervalMs: 30,
  });
  const failover = failoverMod.registerFailover(serverCtx, dispatcher, {
    storePath: join(v2Dir, "failover.json"),
    now: () => now,
    autoStartWatchdog: false,
  });
  t.after(() => { failover.dispose(); transfer.dispose(); });

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv_mbp", label: "MBP", os: "darwin", arch: "arm64" },
        hosts: [
          { serverId: "srv_maca", label: "mac-a", status: macAOnline ? "online" : "offline", enabled: true },
          { serverId: "srv_macb", label: "mac-b", status: "online", enabled: true },
        ],
      }),
      client: async id => {
        if (id === "srv_maca") {
          if (!macAOnline) throw new Error("offline");
          return remoteA.api;
        }
        if (id === "srv_macb") return remoteB.api;
        throw new Error("unknown");
      },
    },
    providers: { snapshot: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [{ projectId: "prj_fo", projectDisplayName: "fo-app", projectRootPath: srcRepoDir, projectKind: "git" }] }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
  const call = async (name, input) => {
    const rpc = rpcs.get(name);
    return rpc.contract.output.parse(await rpc.fn(rpc.contract.input.parse(input), { paseo }));
  };

  // Epoch 1 prefers srv_maca (already has fo-app, zero transfer!).
  const sub = await call("mesh.failover-dispatch", {
    taskId: "fo-rp8",
    project: "fo-app",
    prompt: "Run checks",
    routing: { allowSelfDispatch: false },
    provisionRepo: "bundle",
    policy: { effectClass: "class_a", leaseTtlMs: 30_000, gracePeriodMs: 10_000, maxAttempts: 3 },
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.task.currentAttempt?.serverId, "srv_maca");
  assert.equal((await transfer.list()).receipts.length, 0);

  // Take srv_maca offline past lease + grace -> fails over to srv_macb and provisions fo-app via E2EE bundle!
  macAOnline = false;
  now += 45_000;
  await failover.tick(paseo);

  const after = await call("mesh.failover-status", { taskId: "fo-rp8" });
  assert.equal(after.ok, true);
  assert.equal(after.task.state, "leased");
  assert.equal(after.task.epoch, 2);
  assert.equal(after.task.currentAttempt?.serverId, "srv_macb");
  assert.equal((await transfer.list()).receipts.length, 1);
  const bWs = remoteB.workspaces.find(w => w.kind === "managed_directory");
  assert.ok(bWs);
  assert.equal(git(bWs.directory, ["rev-parse", "HEAD"]), sha);
  assert.equal(remoteB.projects.length, 0);
});
