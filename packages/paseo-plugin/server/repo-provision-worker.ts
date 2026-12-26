import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { sanitizeGitRemoteUrl } from "@agentmesh/core";
import type { PaseoApi, PaseoTerminalHandle, PaseoWorkspaceHandle } from "@getpaseo/client";
import { agentMeshV2Dir } from "./blocks";

const execFileAsync = promisify(execFile);

export const REPO_WORKER_READY_MARKER = "AGENTMESH_REPO_READY";
export const REPO_WORKER_RESULT_PREFIX = "AGENTMESH_REPO_RESULT:";
export const REPO_WORKER_CFG_PREFIX = "CFG:";
export const REPO_WORKER_CFG_END = "CFG_END";

const CFG_CHUNK_SIZE = 240;
const GIT_TIMEOUT_MS = 90_000;
const WORKER_STARTUP_TIMEOUT_MS = 20_000;
const WORKER_RESULT_TIMEOUT_MS = 120_000;
const WORKER_POLL_MS = 60;
const SAFE_SHA_RE = /^[0-9a-f]{40}$/i;
const SAFE_STAGING_REL_RE = /^repo-staging\/[a-f0-9]{16}\.bundle$/;

export type RepoWorkerOp =
  | { op: "inspect_source"; rootPath: string; ref?: string; allowFileRemote?: boolean }
  | {
      op: "query_target_tips";
      repoKey: string;
      registerAsProject: boolean;
      reposRoot?: string;
      repoFolderName: string;
      allowFileRemote?: boolean;
    }
  | {
      op: "create_bundle";
      rootPath: string;
      targetSha: string;
      knownTips: string[];
      maxBundleBytes: number;
      stagingRelPath: string;
    }
  | { op: "cleanup_staging"; stagingRelPath: string }
  | {
      op: "prepare_bare_cache";
      mode: "bundle" | "clone";
      repoKey: string;
      repoName: string;
      targetSha: string;
      stagingRelPath?: string;
      cloneUrl?: string;
      cacheMaxBytes: number;
    }
  | {
      op: "checkout_managed_workspace";
      repoKey: string;
      workspaceDir: string;
      targetSha: string;
      branchName: string;
      originUrl?: string;
    }
  | {
      op: "prepare_registered_repo";
      mode: "bundle" | "clone";
      reposRoot?: string;
      repoFolderName: string;
      targetSha: string;
      sourceOriginIdentity?: string;
      sourceRootCommitSha?: string;
      stagingRelPath?: string;
      cloneUrl?: string;
      originUrl?: string;
      allowFileRemote?: boolean;
    };

export interface RepoWorkerResult {
  ok: boolean;
  code?: string;
  reason?: string;
  targetSha?: string;
  rootCommitSha?: string;
  originUrl?: string;
  originIdentity?: string;
  tips?: string[];
  exists?: boolean;
  isGit?: boolean;
  targetPath?: string;
  sizeBytes?: number;
  incremental?: boolean;
  alreadyUpToDate?: boolean;
  cachePath?: string;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
};

async function runGit(cwd: string | undefined, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: GIT_ENV,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  return String(stdout ?? "").trim();
}

async function runGitSafe(cwd: string | undefined, args: string[]): Promise<string | undefined> {
  try {
    return await runGit(cwd, args);
  } catch {
    return undefined;
  }
}

function resolveV2BaseDir(): string {
  return agentMeshV2Dir();
}

function expandReposRoot(reposRoot: string | undefined): string {
  if (!reposRoot) {
    return process.platform === "win32" ? "C:\\repo" : join(homedir(), "repos");
  }
  if (reposRoot === "~") return homedir();
  if (reposRoot.startsWith("~/") || reposRoot.startsWith("~\\")) {
    return join(homedir(), reposRoot.slice(2));
  }
  return resolve(reposRoot);
}

function stagingFullPath(stagingRelPath: string): string {
  if (!SAFE_STAGING_REL_RE.test(stagingRelPath)) {
    throw new Error("Invalid repository bundle staging path.");
  }
  const inbox = join(resolveV2BaseDir(), "inbox");
  return join(inbox, ...stagingRelPath.split("/"));
}

function cachePathFor(repoKey: string): string {
  return join(resolveV2BaseDir(), "repo-cache", `${repoKey}.git`);
}

async function listRepoTips(repoDir: string): Promise<string[]> {
  const out = await runGitSafe(repoDir, [
    "for-each-ref",
    "--sort=-committerdate",
    "--count=32",
    "--format=%(objectname)",
    "refs/heads",
    "refs/tags",
    "refs/agentmesh",
  ]);
  if (!out) return [];
  return [...new Set(out.split(/\r?\n/).map(s => s.trim()).filter(s => SAFE_SHA_RE.test(s)))].slice(0, 32);
}

async function inspectGitOrigin(
  repoDir: string,
  allowFileRemote: boolean,
): Promise<{ originUrl?: string; originIdentity?: string }> {
  const raw = await runGitSafe(repoDir, ["config", "--get", "remote.origin.url"]);
  if (!raw) return {};
  const sanitized = sanitizeGitRemoteUrl(raw, { allowFile: allowFileRemote });
  if (!sanitized.ok) return {};
  return { originUrl: sanitized.url, originIdentity: sanitized.canonicalIdentity };
}

async function dirSizeApprox(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) total += await dirSizeApprox(full);
      else if (entry.isFile()) total += (await stat(full)).size;
    }
  } catch {
    // Best-effort approximation.
  }
  return total;
}

async function pruneRepoCacheLru(cacheRoot: string, activeEntry: string, maxBytes: number): Promise<void> {
  if (!existsSync(cacheRoot)) return;
  const entries = await readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  const items: Array<{ name: string; full: string; lastUsedAt: number; approxBytes: number }> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
    const full = join(cacheRoot, entry.name);
    let lastUsedAt = 0;
    let approxBytes = 0;
    try {
      const meta = JSON.parse(await readFile(join(full, ".agentmesh-meta.json"), "utf8")) as {
        lastUsedAt?: number;
        approxBytes?: number;
      };
      lastUsedAt = typeof meta.lastUsedAt === "number" ? meta.lastUsedAt : 0;
      approxBytes = typeof meta.approxBytes === "number" ? meta.approxBytes : 0;
    } catch {
      approxBytes = await dirSizeApprox(full);
    }
    totalBytes += approxBytes;
    if (entry.name !== activeEntry) items.push({ name: entry.name, full, lastUsedAt, approxBytes });
  }
  items.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  for (const item of items) {
    if (totalBytes <= maxBytes) break;
    await rm(item.full, { recursive: true, force: true }).catch(() => {});
    totalBytes = Math.max(0, totalBytes - item.approxBytes);
  }
}

async function handleInspectSource(op: Extract<RepoWorkerOp, { op: "inspect_source" }>): Promise<RepoWorkerResult> {
  const refSpec = `${op.ref ?? "HEAD"}^{commit}`;
  const targetSha = await runGitSafe(op.rootPath, ["rev-parse", "--verify", refSpec]);
  if (!targetSha || !SAFE_SHA_RE.test(targetSha)) {
    return { ok: false, code: "REPO_SOURCE_NOT_FOUND", reason: "Requested git ref could not be resolved on source repository." };
  }
  const roots = await runGitSafe(op.rootPath, ["rev-list", "--max-parents=0", targetSha]);
  const rootCommitSha = roots?.split(/\r?\n/)[0]?.trim();
  const origin = await inspectGitOrigin(op.rootPath, op.allowFileRemote === true);
  return {
    ok: true,
    targetSha,
    ...(rootCommitSha && SAFE_SHA_RE.test(rootCommitSha) ? { rootCommitSha } : {}),
    ...origin,
  };
}

async function handleQueryTargetTips(op: Extract<RepoWorkerOp, { op: "query_target_tips" }>): Promise<RepoWorkerResult> {
  if (!op.registerAsProject) {
    const cachePath = cachePathFor(op.repoKey);
    if (!existsSync(cachePath)) return { ok: true, exists: false, tips: [] };
    return { ok: true, exists: true, isGit: true, tips: await listRepoTips(cachePath), cachePath };
  }
  const targetPath = join(expandReposRoot(op.reposRoot), op.repoFolderName);
  if (!existsSync(targetPath)) return { ok: true, exists: false, tips: [], targetPath };
  const inside = await runGitSafe(targetPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") return { ok: true, exists: true, isGit: false, tips: [], targetPath };
  const origin = await inspectGitOrigin(targetPath, op.allowFileRemote === true);
  const roots = await runGitSafe(targetPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const rootCommitSha = roots?.split(/\r?\n/)[0]?.trim();
  const tips = await listRepoTips(targetPath);
  return {
    ok: true,
    exists: true,
    isGit: true,
    tips,
    targetPath,
    ...(rootCommitSha && SAFE_SHA_RE.test(rootCommitSha) ? { rootCommitSha } : {}),
    ...origin,
  };
}

async function findAncestorTips(rootPath: string, targetSha: string, knownTips: readonly string[]): Promise<string[]> {
  const bases: string[] = [];
  for (const tip of knownTips) {
    if (!SAFE_SHA_RE.test(tip) || tip === targetSha) continue;
    const isAnc = await runGitSafe(rootPath, ["merge-base", "--is-ancestor", tip, targetSha]);
    if (isAnc !== undefined) bases.push(tip);
    if (bases.length >= 16) break;
  }
  return bases;
}

async function handleCreateBundle(op: Extract<RepoWorkerOp, { op: "create_bundle" }>): Promise<RepoWorkerResult> {
  if (op.knownTips.includes(op.targetSha)) {
    return { ok: true, sizeBytes: 0, incremental: true, alreadyUpToDate: true };
  }
  const outPath = stagingFullPath(op.stagingRelPath);
  await mkdir(dirname(outPath), { recursive: true });
  const tempRef = `refs/agentmesh-bundle/${randomBytes(6).toString("hex")}`;
  const bases = await findAncestorTips(op.rootPath, op.targetSha, op.knownTips);
  const incremental = bases.length > 0;
  try {
    await runGit(op.rootPath, ["update-ref", tempRef, op.targetSha]);
    const revArgs = incremental ? [...bases.map(b => `^${b}`), tempRef] : [tempRef];
    await runGit(op.rootPath, ["bundle", "create", outPath, ...revArgs]);
    const info = await stat(outPath);
    if (info.size > op.maxBundleBytes) {
      await unlink(outPath).catch(() => {});
      await rmdir(dirname(outPath)).catch(() => {});
      return { ok: false, code: "REPO_BUNDLE_TOO_LARGE", reason: "Repository bundle exceeds maxBundleBytes limit.", sizeBytes: info.size };
    }
    return { ok: true, sizeBytes: info.size, incremental };
  } catch {
    await unlink(outPath).catch(() => {});
    await rmdir(dirname(outPath)).catch(() => {});
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to create git bundle on source host." };
  } finally {
    await runGitSafe(op.rootPath, ["update-ref", "-d", tempRef]);
  }
}

async function handleCleanupStaging(op: Extract<RepoWorkerOp, { op: "cleanup_staging" }>): Promise<RepoWorkerResult> {
  const full = stagingFullPath(op.stagingRelPath);
  await unlink(full).catch(() => {});
  await rmdir(dirname(full)).catch(() => {});
  return { ok: true };
}

async function handlePrepareBareCache(op: Extract<RepoWorkerOp, { op: "prepare_bare_cache" }>): Promise<RepoWorkerResult> {
  const cacheRoot = join(resolveV2BaseDir(), "repo-cache");
  await mkdir(cacheRoot, { recursive: true });
  await pruneRepoCacheLru(cacheRoot, `${op.repoKey}.git`, op.cacheMaxBytes);
  const cachePath = cachePathFor(op.repoKey);
  const bundlePath = op.stagingRelPath ? stagingFullPath(op.stagingRelPath) : undefined;
  try {
    if (op.mode === "bundle") {
      if (bundlePath) {
        if (!existsSync(cachePath)) {
          await runGit(undefined, ["init", "--bare", cachePath]);
        }
        await runGit(cachePath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
      }
    } else if (op.cloneUrl) {
      if (!existsSync(cachePath)) {
        await runGit(undefined, ["clone", "--bare", op.cloneUrl, cachePath]);
      } else {
        await runGit(cachePath, ["fetch", "--force", op.cloneUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
      }
    }
    const verified = await runGitSafe(cachePath, ["cat-file", "-e", `${op.targetSha}^{commit}`]);
    if (verified === undefined) {
      if (op.mode === "clone" && op.cloneUrl) {
        await runGitSafe(cachePath, ["fetch", "--depth=1", op.cloneUrl, op.targetSha]);
      }
      if ((await runGitSafe(cachePath, ["cat-file", "-e", `${op.targetSha}^{commit}`])) === undefined) {
        return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in repository cache." };
      }
    }
    const approxBytes = await dirSizeApprox(cachePath);
    await writeFile(
      join(cachePath, ".agentmesh-meta.json"),
      JSON.stringify({ repoKey: op.repoKey, repoName: op.repoName, lastUsedAt: Date.now(), approxBytes }),
    );
    return { ok: true, cachePath };
  } catch {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to prepare target bare repository cache." };
  } finally {
    if (bundlePath) {
      await unlink(bundlePath).catch(() => {});
      await rmdir(dirname(bundlePath)).catch(() => {});
    }
  }
}

async function handleCheckoutManagedWorkspace(
  op: Extract<RepoWorkerOp, { op: "checkout_managed_workspace" }>,
): Promise<RepoWorkerResult> {
  const cachePath = cachePathFor(op.repoKey);
  if (!existsSync(cachePath)) {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Bare repository cache missing for checkout." };
  }
  try {
    await mkdir(op.workspaceDir, { recursive: true });
    const existingFiles = await readdir(op.workspaceDir);
    if (existingFiles.length === 0) {
      await runGit(undefined, ["clone", "--local", "--no-checkout", cachePath, op.workspaceDir]);
    } else {
      await runGit(op.workspaceDir, ["init"]);
      await runGit(op.workspaceDir, ["fetch", "--no-tags", cachePath, op.targetSha]);
    }
    await runGit(op.workspaceDir, ["checkout", "-B", op.branchName, op.targetSha]);
    if (op.originUrl) {
      const hasOrigin = await runGitSafe(op.workspaceDir, ["remote", "get-url", "origin"]);
      if (hasOrigin !== undefined) await runGit(op.workspaceDir, ["remote", "set-url", "origin", op.originUrl]);
      else await runGit(op.workspaceDir, ["remote", "add", "origin", op.originUrl]);
    } else {
      await runGitSafe(op.workspaceDir, ["remote", "remove", "origin"]);
    }
    return { ok: true };
  } catch {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to check out repository into managed directory." };
  }
}

function repoIdentityMatches(
  existingOriginId: string | undefined,
  existingRootSha: string | undefined,
  sourceOriginId: string | undefined,
  sourceRootSha: string | undefined,
): boolean {
  if (existingOriginId && sourceOriginId) {
    return existingOriginId.toLowerCase() === sourceOriginId.toLowerCase();
  }
  if (existingRootSha && sourceRootSha) {
    return existingRootSha.toLowerCase() === sourceRootSha.toLowerCase();
  }
  return false;
}

async function configureRegisteredOrigin(targetPath: string, originUrl: string | undefined): Promise<void> {
  if (originUrl) {
    const existing = await runGitSafe(targetPath, ["remote", "get-url", "origin"]);
    if (existing !== undefined) await runGit(targetPath, ["remote", "set-url", "origin", originUrl]);
    else await runGit(targetPath, ["remote", "add", "origin", originUrl]);
  } else {
    await runGitSafe(targetPath, ["remote", "remove", "origin"]);
  }
}

async function verifyExistingRegisteredTarget(
  targetPath: string,
  op: Extract<RepoWorkerOp, { op: "prepare_registered_repo" }>,
): Promise<boolean> {
  try {
    if ((await lstat(targetPath)).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const inside = await runGitSafe(targetPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") return false;
  const dirty = await runGitSafe(targetPath, ["status", "--porcelain"]);
  if (dirty === undefined || dirty.length > 0) return false;
  const existingOrigin = await inspectGitOrigin(targetPath, op.allowFileRemote === true);
  const existingRoots = await runGitSafe(targetPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const existingRootSha = existingRoots?.split(/\r?\n/)[0]?.trim();
  return repoIdentityMatches(existingOrigin.originIdentity, existingRootSha, op.sourceOriginIdentity, op.sourceRootCommitSha);
}

async function handlePrepareRegisteredRepo(
  op: Extract<RepoWorkerOp, { op: "prepare_registered_repo" }>,
): Promise<RepoWorkerResult> {
  const rootDir = expandReposRoot(op.reposRoot);
  await mkdir(rootDir, { recursive: true });
  const targetPath = join(rootDir, op.repoFolderName);
  const bundlePath = op.stagingRelPath ? stagingFullPath(op.stagingRelPath) : undefined;
  try {
    let existed = false;
    try {
      const lst = await lstat(targetPath);
      if (lst.isSymbolicLink()) {
        return { ok: false, code: "REPO_PATH_CONFLICT", reason: "Target reposRoot path is a symbolic link and cannot be overwritten." };
      }
      existed = true;
    } catch {
      existed = false;
    }
    if (existed && !(await verifyExistingRegisteredTarget(targetPath, op))) {
      return { ok: false, code: "REPO_PATH_CONFLICT", reason: "Target reposRoot path exists as a different or dirty repository." };
    }
    if (!existed) {
      if (op.mode === "bundle") {
        await runGit(undefined, ["init", targetPath]);
        await runGit(targetPath, ["fetch", "--force", bundlePath!, "refs/*:refs/agentmesh/incoming/*"]);
        await runGit(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
        await configureRegisteredOrigin(targetPath, op.originUrl);
      } else {
        await runGit(undefined, ["clone", op.cloneUrl!, targetPath]);
        await runGit(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
      }
    } else if (op.mode === "bundle" && bundlePath) {
      await runGit(targetPath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
      await runGit(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
    } else if (op.mode === "clone" && op.cloneUrl) {
      await runGit(targetPath, ["fetch", "--force", op.cloneUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
      await runGit(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
    }
    if ((await runGitSafe(targetPath, ["cat-file", "-e", `${op.targetSha}^{commit}`])) === undefined) {
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in registered repository." };
    }
    return { ok: true, targetPath };
  } catch {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to provision repository into reposRoot." };
  } finally {
    if (bundlePath) {
      await unlink(bundlePath).catch(() => {});
      await rmdir(dirname(bundlePath)).catch(() => {});
    }
  }
}

export async function runLocalRepoWorkerOp(op: RepoWorkerOp): Promise<RepoWorkerResult> {
  switch (op.op) {
    case "inspect_source": return handleInspectSource(op);
    case "query_target_tips": return handleQueryTargetTips(op);
    case "create_bundle": return handleCreateBundle(op);
    case "cleanup_staging": return handleCleanupStaging(op);
    case "prepare_bare_cache": return handlePrepareBareCache(op);
    case "checkout_managed_workspace": return handleCheckoutManagedWorkspace(op);
    case "prepare_registered_repo": return handlePrepareRegisteredRepo(op);
  }
}

const REMOTE_REPO_WORKER_SCRIPT = String.raw`
const cp = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const READY = "AGENTMESH_REPO_READY";
const RES = "AGENTMESH_REPO_RESULT:";
const SHA_RE = /^[0-9a-f]{40}$/i;
const SCP_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+)$/;
const GIT_ENV = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" });

function done(obj) {
  try { process.stdout.write(RES + JSON.stringify(obj) + "\n"); } catch {}
  setTimeout(() => process.exit(obj.ok ? 0 : 1), 20);
}

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    cp.execFile("git", args, { cwd, env: GIT_ENV, timeout: 90000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || "").trim());
    });
  });
}

async function gitSafe(cwd, args) {
  try { return await git(cwd, args); } catch { return undefined; }
}

function v2Dir() {
  return path.join(process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), "plugins", "agentmesh-v2");
}

function stagingPath(rel) {
  if (!/^repo-staging\/[a-f0-9]{16}\.bundle$/.test(String(rel || ""))) throw new Error("Invalid staging path.");
  return path.join(v2Dir(), "inbox", ...rel.split("/"));
}

function cachePathFor(repoKey) {
  return path.join(v2Dir(), "repo-cache", repoKey + ".git");
}

function expandRoot(raw) {
  if (!raw) return process.platform === "win32" ? "C:\\repo" : path.join(os.homedir(), "repos");
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

function sanitizeUrl(raw, allowFile) {
  if (!raw || typeof raw !== "string" || /\p{Cc}/u.test(raw)) return {};
  const t = raw.trim();
  if (!t || t.length > 1024 || /\s/.test(t) || t.startsWith("-") || /^(?:ext|fd|git)::/i.test(t)) return {};
  if (!t.includes("://")) {
    const m = SCP_RE.exec(t);
    if (!m || m[2].startsWith("-") || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(m[3])) return {};
    const cpth = m[3].replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    return cpth ? { originUrl: m[1] + "@" + m[2] + ":" + m[3], originIdentity: m[2].toLowerCase() + "/" + cpth } : {};
  }
  try {
    const u = new URL(t);
    const proto = u.protocol.toLowerCase();
    if (proto === "file:") {
      if (!allowFile) return {};
      return { originUrl: "file://" + u.pathname, originIdentity: "file/" + u.pathname.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "") };
    }
    if (proto !== "https:" && proto !== "http:" && proto !== "ssh:") return {};
    u.password = ""; u.search = ""; u.hash = "";
    if (proto !== "ssh:") u.username = "";
    else if (u.username && !/^[A-Za-z0-9._-]+$/.test(u.username)) u.username = "";
    const cpth = u.pathname.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    return cpth ? { originUrl: u.toString(), originIdentity: u.hostname.toLowerCase() + "/" + cpth } : {};
  } catch { return {}; }
}

async function listTips(dir) {
  const out = await gitSafe(dir, ["for-each-ref", "--sort=-committerdate", "--count=32", "--format=%(objectname)", "refs/heads", "refs/tags", "refs/agentmesh"]);
  if (!out) return [];
  return Array.from(new Set(out.split(/\r?\n/).map(s => s.trim()).filter(s => SHA_RE.test(s)))).slice(0, 32);
}

async function dirSize(dir) {
  let total = 0;
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) total += await dirSize(full);
      else if (e.isFile()) total += (await fsp.stat(full)).size;
    }
  } catch {}
  return total;
}

async function pruneCache(root, active, maxBytes) {
  if (!fs.existsSync(root)) return;
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const items = [];
  let total = 0;
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.endsWith(".git")) continue;
    const full = path.join(root, e.name);
    let lastUsedAt = 0, approxBytes = 0;
    try {
      const m = JSON.parse(await fsp.readFile(path.join(full, ".agentmesh-meta.json"), "utf8"));
      lastUsedAt = typeof m.lastUsedAt === "number" ? m.lastUsedAt : 0;
      approxBytes = typeof m.approxBytes === "number" ? m.approxBytes : 0;
    } catch { approxBytes = await dirSize(full); }
    total += approxBytes;
    if (e.name !== active) items.push({ full, lastUsedAt, approxBytes });
  }
  items.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  for (const it of items) {
    if (total <= maxBytes) break;
    await fsp.rm(it.full, { recursive: true, force: true }).catch(() => {});
    total = Math.max(0, total - it.approxBytes);
  }
}

async function runOp(op) {
  if (op.op === "inspect_source") {
    const sha = await gitSafe(op.rootPath, ["rev-parse", "--verify", (op.ref || "HEAD") + "^{commit}"]);
    if (!sha || !SHA_RE.test(sha)) return { ok: false, code: "REPO_SOURCE_NOT_FOUND", reason: "Requested git ref not found." };
    const roots = await gitSafe(op.rootPath, ["rev-list", "--max-parents=0", sha]);
    const rootSha = roots ? roots.split(/\r?\n/)[0].trim() : undefined;
    const rawOrigin = await gitSafe(op.rootPath, ["config", "--get", "remote.origin.url"]);
    return Object.assign({ ok: true, targetSha: sha }, rootSha && SHA_RE.test(rootSha) ? { rootCommitSha: rootSha } : {}, sanitizeUrl(rawOrigin, !!op.allowFileRemote));
  }
  if (op.op === "query_target_tips") {
    if (!op.registerAsProject) {
      const cpth = cachePathFor(op.repoKey);
      if (!fs.existsSync(cpth)) return { ok: true, exists: false, tips: [] };
      return { ok: true, exists: true, isGit: true, tips: await listTips(cpth), cachePath: cpth };
    }
    const targetPath = path.join(expandRoot(op.reposRoot), op.repoFolderName);
    if (!fs.existsSync(targetPath)) return { ok: true, exists: false, tips: [], targetPath };
    const inside = await gitSafe(targetPath, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") return { ok: true, exists: true, isGit: false, tips: [], targetPath };
    const rawOrigin = await gitSafe(targetPath, ["config", "--get", "remote.origin.url"]);
    const roots = await gitSafe(targetPath, ["rev-list", "--max-parents=0", "HEAD"]);
    const rootSha = roots ? roots.split(/\r?\n/)[0].trim() : undefined;
    return Object.assign({ ok: true, exists: true, isGit: true, tips: await listTips(targetPath), targetPath }, rootSha && SHA_RE.test(rootSha) ? { rootCommitSha: rootSha } : {}, sanitizeUrl(rawOrigin, !!op.allowFileRemote));
  }
  if (op.op === "create_bundle") {
    if ((op.knownTips || []).includes(op.targetSha)) return { ok: true, sizeBytes: 0, incremental: true, alreadyUpToDate: true };
    const outPath = stagingPath(op.stagingRelPath);
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    const tempRef = "refs/agentmesh-bundle/" + crypto.randomBytes(6).toString("hex");
    const bases = [];
    for (const tip of (op.knownTips || [])) {
      if (!SHA_RE.test(tip) || tip === op.targetSha) continue;
      if ((await gitSafe(op.rootPath, ["merge-base", "--is-ancestor", tip, op.targetSha])) !== undefined) bases.push(tip);
      if (bases.length >= 16) break;
    }
    try {
      await git(op.rootPath, ["update-ref", tempRef, op.targetSha]);
      const revArgs = bases.length ? bases.map(b => "^" + b).concat([tempRef]) : [tempRef];
      await git(op.rootPath, ["bundle", "create", outPath].concat(revArgs));
      const st = await fsp.stat(outPath);
      if (st.size > op.maxBundleBytes) {
        await fsp.unlink(outPath).catch(() => {});
        await fsp.rmdir(path.dirname(outPath)).catch(() => {});
        return { ok: false, code: "REPO_BUNDLE_TOO_LARGE", reason: "Repository bundle exceeds maxBundleBytes limit.", sizeBytes: st.size };
      }
      return { ok: true, sizeBytes: st.size, incremental: bases.length > 0 };
    } catch {
      await fsp.unlink(outPath).catch(() => {});
      await fsp.rmdir(path.dirname(outPath)).catch(() => {});
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to create git bundle on source host." };
    } finally {
      await gitSafe(op.rootPath, ["update-ref", "-d", tempRef]);
    }
  }
  if (op.op === "cleanup_staging") {
    const full = stagingPath(op.stagingRelPath);
    await fsp.unlink(full).catch(() => {});
    await fsp.rmdir(path.dirname(full)).catch(() => {});
    return { ok: true };
  }
  if (op.op === "prepare_bare_cache") {
    const cacheRoot = path.join(v2Dir(), "repo-cache");
    await fsp.mkdir(cacheRoot, { recursive: true });
    await pruneCache(cacheRoot, op.repoKey + ".git", op.cacheMaxBytes);
    const cachePath = cachePathFor(op.repoKey);
    const bundlePath = op.stagingRelPath ? stagingPath(op.stagingRelPath) : undefined;
    try {
      if (op.mode === "bundle") {
        if (bundlePath) {
          if (!fs.existsSync(cachePath)) await git(undefined, ["init", "--bare", cachePath]);
          await git(cachePath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
        }
      } else if (op.cloneUrl) {
        if (!fs.existsSync(cachePath)) await git(undefined, ["clone", "--bare", op.cloneUrl, cachePath]);
        else await git(cachePath, ["fetch", "--force", op.cloneUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
      }
      if ((await gitSafe(cachePath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
        if (op.mode === "clone" && op.cloneUrl) await gitSafe(cachePath, ["fetch", "--depth=1", op.cloneUrl, op.targetSha]);
        if ((await gitSafe(cachePath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
          return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in repository cache." };
        }
      }
      const approxBytes = await dirSize(cachePath);
      await fsp.writeFile(path.join(cachePath, ".agentmesh-meta.json"), JSON.stringify({ repoKey: op.repoKey, repoName: op.repoName, lastUsedAt: Date.now(), approxBytes }));
      return { ok: true, cachePath };
    } catch {
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to prepare target bare repository cache." };
    } finally {
      if (bundlePath) {
        await fsp.unlink(bundlePath).catch(() => {});
        await fsp.rmdir(path.dirname(bundlePath)).catch(() => {});
      }
    }
  }
  if (op.op === "checkout_managed_workspace") {
    const cachePath = cachePathFor(op.repoKey);
    if (!fs.existsSync(cachePath)) return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Bare repository cache missing for checkout." };
    try {
      await fsp.mkdir(op.workspaceDir, { recursive: true });
      const files = await fsp.readdir(op.workspaceDir);
      if (files.length === 0) await git(undefined, ["clone", "--local", "--no-checkout", cachePath, op.workspaceDir]);
      else {
        await git(op.workspaceDir, ["init"]);
        await git(op.workspaceDir, ["fetch", "--no-tags", cachePath, op.targetSha]);
      }
      await git(op.workspaceDir, ["checkout", "-B", op.branchName, op.targetSha]);
      if (op.originUrl) {
        const has = await gitSafe(op.workspaceDir, ["remote", "get-url", "origin"]);
        if (has !== undefined) await git(op.workspaceDir, ["remote", "set-url", "origin", op.originUrl]);
        else await git(op.workspaceDir, ["remote", "add", "origin", op.originUrl]);
      } else {
        await gitSafe(op.workspaceDir, ["remote", "remove", "origin"]);
      }
      return { ok: true };
    } catch {
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to check out repository into managed directory." };
    }
  }
  if (op.op === "prepare_registered_repo") {
    const rootDir = expandRoot(op.reposRoot);
    await fsp.mkdir(rootDir, { recursive: true });
    const targetPath = path.join(rootDir, op.repoFolderName);
    const bundlePath = op.stagingRelPath ? stagingPath(op.stagingRelPath) : undefined;
    try {
      let existed = false;
      try {
        const lst = await fsp.lstat(targetPath);
        if (lst.isSymbolicLink()) return { ok: false, code: "REPO_PATH_CONFLICT", reason: "Target reposRoot path is a symbolic link." };
        existed = true;
      } catch { existed = false; }
      if (existed) {
        const inside = await gitSafe(targetPath, ["rev-parse", "--is-inside-work-tree"]);
        const dirty = await gitSafe(targetPath, ["status", "--porcelain"]);
        if (inside !== "true" || dirty === undefined || dirty.length > 0) {
          return { ok: false, code: "REPO_PATH_CONFLICT", reason: "Target reposRoot path exists as a non-git or dirty repository." };
        }
        const rawO = await gitSafe(targetPath, ["config", "--get", "remote.origin.url"]);
        const oInfo = sanitizeUrl(rawO, !!op.allowFileRemote);
        const roots = await gitSafe(targetPath, ["rev-list", "--max-parents=0", "HEAD"]);
        const rootSha = roots ? roots.split(/\r?\n/)[0].trim() : undefined;
        const okMatch = (oInfo.originIdentity && op.sourceOriginIdentity)
          ? oInfo.originIdentity.toLowerCase() === op.sourceOriginIdentity.toLowerCase()
          : (rootSha && op.sourceRootCommitSha ? rootSha.toLowerCase() === op.sourceRootCommitSha.toLowerCase() : false);
        if (!okMatch) return { ok: false, code: "REPO_PATH_CONFLICT", reason: "Target reposRoot path belongs to a different repository." };
      }
      if (!existed) {
        if (op.mode === "bundle") {
          await git(undefined, ["init", targetPath]);
          await git(targetPath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
          await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
          if (op.originUrl) await git(targetPath, ["remote", "add", "origin", op.originUrl]);
        } else {
          await git(undefined, ["clone", op.cloneUrl, targetPath]);
          await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
        }
      } else if (op.mode === "bundle" && bundlePath) {
        await git(targetPath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
        await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
      } else if (op.mode === "clone" && op.cloneUrl) {
        await git(targetPath, ["fetch", "--force", op.cloneUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
        await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
      }
      if ((await gitSafe(targetPath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
        return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in registered repository." };
      }
      return { ok: true, targetPath };
    } catch {
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to provision repository into reposRoot." };
    } finally {
      if (bundlePath) {
        await fsp.unlink(bundlePath).catch(() => {});
        await fsp.rmdir(path.dirname(bundlePath)).catch(() => {});
      }
    }
  }
  return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Unknown repository worker operation." };
}

let chunks = [];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", data => {
  buf += data;
  const lines = buf.split(/\r?\n/);
  buf = lines.pop() || "";
  for (const line of lines) {
    if (line.startsWith("CFG:")) chunks.push(line.slice(4));
    else if (line === "CFG_END") {
      try {
        const op = JSON.parse(Buffer.from(chunks.join(""), "base64").toString("utf8"));
        void runOp(op).then(done, () => done({ ok: false, code: "REPO_PROVISION_FAILED", reason: "Repository worker failed." }));
      } catch {
        done({ ok: false, code: "REPO_PROVISION_FAILED", reason: "Malformed worker config." });
      }
    }
  }
});
process.stdout.write(READY + "\n");
`;

function sleep(ms: number): Promise<void> {
  return new Promise(done => {
    const t = setTimeout(done, ms);
    t.unref?.();
  });
}

function parseWorkerResultLine(output: string): RepoWorkerResult | undefined {
  const idx = output.indexOf(REPO_WORKER_RESULT_PREFIX);
  if (idx < 0) return undefined;
  const rest = output.slice(idx + REPO_WORKER_RESULT_PREFIX.length);
  const nl = rest.search(/[\r\n]/);
  const raw = (nl >= 0 ? rest.slice(0, nl) : rest).trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as RepoWorkerResult;
    return parsed && typeof parsed.ok === "boolean" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function resolveWorkerWorkspace(target: PaseoApi): Promise<{
  workspaceId: string;
  cwd: string;
  createdWorkspace?: PaseoWorkspaceHandle;
}> {
  if (typeof target.workspaces?.list === "function") {
    try {
      const listed = await target.workspaces.list({});
      const entries = Array.isArray(listed?.entries) ? listed.entries : [];
      const usable = entries.find(w => w && w.archivingAt == null && w.background !== true && w.id);
      if (usable) return { workspaceId: usable.id, cwd: usable.workspaceDirectory ?? "." };
    } catch {
      // Fall through.
    }
  }
  const created = await target.workspaces.create({
    source: { kind: "directory", path: "/tmp" },
    background: true,
    title: "agentmesh-repo-worker",
  });
  return {
    workspaceId: created.id,
    cwd: created.current?.()?.workspaceDirectory ?? "/tmp",
    createdWorkspace: created,
  };
}

async function waitForMarkerOrResult(
  terminal: PaseoTerminalHandle,
  marker: string | null,
  pollMs: number,
  timeoutMs: number,
): Promise<{ ready?: boolean; result?: RepoWorkerResult }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const cap = await terminal.capture({ stripAnsi: true });
      const text = Array.isArray(cap?.lines) ? cap.lines.join("\n") : "";
      const res = parseWorkerResultLine(text);
      if (res) return { result: res };
      if (marker && text.includes(marker)) return { ready: true };
    } catch {
      // Retry while terminal spins up.
    }
    await sleep(pollMs);
  }
  return {};
}

export async function runRemoteRepoWorkerOp(
  target: PaseoApi,
  op: RepoWorkerOp,
  options?: { pollIntervalMs?: number; timeoutMs?: number },
): Promise<RepoWorkerResult> {
  if (typeof target.terminals?.create !== "function") {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Remote host does not expose terminal execution for repo provisioning." };
  }
  const pollMs = options?.pollIntervalMs ?? WORKER_POLL_MS;
  const timeoutMs = options?.timeoutMs ?? WORKER_RESULT_TIMEOUT_MS;
  let createdWorkspace: PaseoWorkspaceHandle | undefined;
  let terminal: PaseoTerminalHandle | undefined;
  try {
    const ws = await resolveWorkerWorkspace(target);
    createdWorkspace = ws.createdWorkspace;
    terminal = await target.terminals.create({
      workspaceId: ws.workspaceId,
      cwd: ws.cwd,
      command: "node",
      args: ["-e", REMOTE_REPO_WORKER_SCRIPT],
    });
    const init = await waitForMarkerOrResult(terminal, REPO_WORKER_READY_MARKER, pollMs, WORKER_STARTUP_TIMEOUT_MS);
    if (init.result) return init.result;
    if (!init.ready) {
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Timed out starting remote repository worker." };
    }
    const b64 = Buffer.from(JSON.stringify(op), "utf8").toString("base64");
    for (let i = 0; i < b64.length; i += CFG_CHUNK_SIZE) {
      terminal.write(`${REPO_WORKER_CFG_PREFIX}${b64.slice(i, i + CFG_CHUNK_SIZE)}\n`);
    }
    terminal.write(`${REPO_WORKER_CFG_END}\n`);
    const final = await waitForMarkerOrResult(terminal, null, pollMs, timeoutMs);
    return final.result ?? { ok: false, code: "REPO_PROVISION_FAILED", reason: "Timed out waiting for remote repository operation." };
  } catch {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Remote repository operation failed." };
  } finally {
    if (terminal) await Promise.resolve(terminal.kill()).catch(() => {});
    if (createdWorkspace) await Promise.resolve(createdWorkspace.archive()).catch(() => {});
  }
}

export async function runRepoWorkerOp(
  target: PaseoApi,
  isSelf: boolean,
  op: RepoWorkerOp,
  options?: { pollIntervalMs?: number; timeoutMs?: number },
): Promise<RepoWorkerResult> {
  return isSelf ? runLocalRepoWorkerOp(op) : runRemoteRepoWorkerOp(target, op, options);
}
