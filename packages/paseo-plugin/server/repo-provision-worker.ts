import * as cp from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { compileFunction } from "node:vm";
import type { PaseoApi, PaseoTerminalHandle, PaseoWorkspaceCreateOptions, PaseoWorkspaceHandle } from "@getpaseo/client";

export const REPO_WORKER_READY_MARKER = "AGENTMESH_REPO_READY";
export const REPO_WORKER_RESULT_PREFIX = "AGENTMESH_REPO_RESULT:";
export const REPO_WORKER_CFG_PREFIX = "CFG:";
export const REPO_WORKER_CFG_END = "CFG_END";

const CFG_CHUNK_SIZE = 240;
const WORKER_STARTUP_TIMEOUT_MS = 20_000;
const WORKER_RESULT_TIMEOUT_MS = 120_000;
const WORKER_POLL_MS = 60;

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
  isSymlink?: boolean;
  isDirty?: boolean;
  targetPath?: string;
  sizeBytes?: number;
  incremental?: boolean;
  alreadyUpToDate?: boolean;
  cachePath?: string;
}

/**
 * Single-source worker core executed identically in-process (coordinator local ops)
 * and via `node -e` inside an ephemeral remote terminal (remote peer ops).
 */
const REPO_WORKER_CORE_SOURCE = String.raw`
const { cp, crypto, fs, fsp, os, path, process } = deps;

const SHA_RE = /^[0-9a-f]{40}$/i;
const STAGING_REL_RE = /^repo-staging\/[a-f0-9]{16}\.bundle$/;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,96}$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/@^~-]{1,128}$/;
const CONTROLS_RE = /\p{Cc}/u;
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const SCP_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+)$/;
const MAX_DIR_SIZE_DEPTH = 16;
const MAX_DIR_SIZE_ENTRIES = 10000;

function gitEnv() {
  return Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" });
}

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    cp.execFile("git", args, { cwd, env: gitEnv(), timeout: 90000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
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

function assertContained(baseDir, fullPath, label, singleChild) {
  const base = path.resolve(baseDir);
  const target = path.resolve(fullPath);
  const rel = path.relative(base, target);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Invalid " + label + " path.");
  }
  if (singleChild && (rel.includes("/") || rel.includes("\\"))) {
    throw new Error("Invalid " + label + " segment.");
  }
  return target;
}

function stagingPath(rel) {
  if (typeof rel !== "string" || !STAGING_REL_RE.test(rel)) {
    throw new Error("Invalid staging path.");
  }
  const stagingRoot = path.join(v2Dir(), "inbox", "repo-staging");
  const full = path.join(v2Dir(), "inbox", ...rel.split("/"));
  return assertContained(stagingRoot, full, "staging", true);
}

function cachePathFor(repoKey) {
  if (typeof repoKey !== "string" || !SAFE_NAME_RE.test(repoKey) || repoKey === "." || repoKey === "..") {
    throw new Error("Invalid repoKey.");
  }
  const cacheRoot = path.join(v2Dir(), "repo-cache");
  return assertContained(cacheRoot, path.join(cacheRoot, repoKey + ".git"), "repoKey", true);
}

function expandRoot(raw) {
  if (raw === undefined || raw === null) {
    return process.platform === "win32" ? "C:\\repo" : path.join(os.homedir(), "repos");
  }
  if (typeof raw !== "string") throw new Error("Invalid reposRoot.");
  const t = raw.trim();
  if (!t || t.length > 512 || CONTROLS_RE.test(t) || t.startsWith("-") || TRAVERSAL_RE.test(t)) {
    throw new Error("Invalid reposRoot path.");
  }
  if (t === "~") return os.homedir();
  if (t.startsWith("~/") || t.startsWith("~\\")) return path.join(os.homedir(), t.slice(2));
  return path.resolve(t);
}

function registeredTargetPath(reposRoot, repoFolderName) {
  if (typeof repoFolderName !== "string" || !SAFE_NAME_RE.test(repoFolderName) || repoFolderName === "." || repoFolderName === "..") {
    throw new Error("Invalid repoFolderName.");
  }
  const rootDir = expandRoot(reposRoot);
  return { rootDir, targetPath: assertContained(rootDir, path.join(rootDir, repoFolderName), "repoFolderName", true) };
}

function assertSha(sha) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) throw new Error("Invalid target commit SHA.");
}

function assertBranch(name) {
  if (typeof name !== "string" || !SAFE_BRANCH_RE.test(name) || name.startsWith("-") || name.startsWith("/") || name.includes("..")) {
    throw new Error("Invalid branch name.");
  }
}

function assertRef(ref) {
  if (ref === undefined) return;
  if (typeof ref !== "string" || !SAFE_REF_RE.test(ref) || ref.startsWith("-") || ref.includes("..") || ref.includes("@{")) {
    throw new Error("Invalid git ref.");
  }
}

function sanitizeUrl(raw, allowFile) {
  if (!raw || typeof raw !== "string" || CONTROLS_RE.test(raw)) return {};
  const t = raw.trim();
  if (!t || t.length > 1024 || /\s/.test(t) || t.startsWith("-") || /^(?:ext|fd|git)::/i.test(t)) return {};
  if (!t.includes("://")) {
    const m = SCP_RE.exec(t);
    if (!m || m[2].startsWith("-") || TRAVERSAL_RE.test(m[3])) return {};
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
    if (!u.hostname) return {};
    u.password = ""; u.search = ""; u.hash = "";
    if (proto !== "ssh:") u.username = "";
    else if (u.username && !/^[A-Za-z0-9._-]+$/.test(u.username)) u.username = "";
    const cpth = u.pathname.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    return cpth ? { originUrl: u.toString(), originIdentity: u.hostname.toLowerCase() + "/" + cpth } : {};
  } catch { return {}; }
}

async function configureOrigin(dir, originUrl) {
  if (originUrl) {
    const has = await gitSafe(dir, ["remote", "get-url", "origin"]);
    if (has !== undefined) await git(dir, ["remote", "set-url", "origin", originUrl]);
    else await git(dir, ["remote", "add", "origin", originUrl]);
  } else {
    await gitSafe(dir, ["remote", "remove", "origin"]);
  }
}

async function listTips(dir) {
  const out = await gitSafe(dir, ["for-each-ref", "--sort=-committerdate", "--count=32", "--format=%(objectname)", "refs/heads", "refs/tags", "refs/agentmesh"]);
  if (!out) return [];
  return Array.from(new Set(out.split(/\r?\n/).map(s => s.trim()).filter(s => SHA_RE.test(s)))).slice(0, 32);
}

async function dirSize(dir, depth, state) {
  if (depth > MAX_DIR_SIZE_DEPTH || state.entries >= MAX_DIR_SIZE_ENTRIES) return 0;
  let total = 0;
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (state.entries >= MAX_DIR_SIZE_ENTRIES) break;
      state.entries += 1;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) total += await dirSize(full, depth + 1, state);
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
    } catch { approxBytes = await dirSize(full, 0, { entries: 0 }); }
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

async function handleInspectSource(op) {
  assertRef(op.ref);
  const sha = await gitSafe(op.rootPath, ["rev-parse", "--verify", (op.ref || "HEAD") + "^{commit}"]);
  if (!sha || !SHA_RE.test(sha)) return { ok: false, code: "REPO_SOURCE_NOT_FOUND", reason: "Requested git ref could not be resolved on source repository." };
  const roots = await gitSafe(op.rootPath, ["rev-list", "--max-parents=0", sha]);
  const rootSha = roots ? roots.split(/\r?\n/)[0].trim() : undefined;
  const rawOrigin = await gitSafe(op.rootPath, ["config", "--get", "remote.origin.url"]);
  return Object.assign({ ok: true, targetSha: sha }, rootSha && SHA_RE.test(rootSha) ? { rootCommitSha: rootSha } : {}, sanitizeUrl(rawOrigin, !!op.allowFileRemote));
}

async function handleQueryTargetTips(op) {
  if (!op.registerAsProject) {
    const cpth = cachePathFor(op.repoKey);
    if (!fs.existsSync(cpth)) return { ok: true, exists: false, tips: [] };
    return { ok: true, exists: true, isGit: true, tips: await listTips(cpth), cachePath: cpth };
  }
  const { targetPath } = registeredTargetPath(op.reposRoot, op.repoFolderName);
  let lst;
  try { lst = await fsp.lstat(targetPath); } catch {
    return { ok: true, exists: false, tips: [], targetPath };
  }
  if (lst.isSymbolicLink()) {
    return { ok: true, exists: true, isSymlink: true, isGit: false, tips: [], targetPath };
  }
  const inside = await gitSafe(targetPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") return { ok: true, exists: true, isGit: false, tips: [], targetPath };
  const dirtyOut = await gitSafe(targetPath, ["status", "--porcelain"]);
  const isDirty = dirtyOut === undefined || dirtyOut.length > 0;
  const rawOrigin = await gitSafe(targetPath, ["config", "--get", "remote.origin.url"]);
  const roots = await gitSafe(targetPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const rootSha = roots ? roots.split(/\r?\n/)[0].trim() : undefined;
  return Object.assign(
    { ok: true, exists: true, isGit: true, isDirty, tips: await listTips(targetPath), targetPath },
    rootSha && SHA_RE.test(rootSha) ? { rootCommitSha: rootSha } : {},
    sanitizeUrl(rawOrigin, !!op.allowFileRemote),
  );
}

async function handleCreateBundle(op) {
  assertSha(op.targetSha);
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

async function handleCleanupStaging(op) {
  const full = stagingPath(op.stagingRelPath);
  await fsp.unlink(full).catch(() => {});
  await fsp.rmdir(path.dirname(full)).catch(() => {});
  return { ok: true };
}

async function handlePrepareBareCache(op) {
  assertSha(op.targetSha);
  const cachePath = cachePathFor(op.repoKey);
  const cacheRoot = path.dirname(cachePath);
  const bundlePath = op.stagingRelPath ? stagingPath(op.stagingRelPath) : undefined;
  await fsp.mkdir(cacheRoot, { recursive: true });
  await pruneCache(cacheRoot, path.basename(cachePath), op.cacheMaxBytes);
  const createdFresh = !fs.existsSync(cachePath);
  try {
    if (op.mode === "bundle") {
      if (bundlePath) {
        if (createdFresh) await git(undefined, ["init", "--bare", cachePath]);
        await git(cachePath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
      } else if (createdFresh) {
        return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Missing repository bundle for bare cache initialization." };
      }
    } else if (op.cloneUrl) {
      if (createdFresh) await git(undefined, ["clone", "--bare", op.cloneUrl, cachePath]);
      else await git(cachePath, ["fetch", "--force", op.cloneUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
    }
    if ((await gitSafe(cachePath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
      if (op.mode === "clone" && op.cloneUrl) await gitSafe(cachePath, ["fetch", "--depth=1", op.cloneUrl, op.targetSha]);
      if ((await gitSafe(cachePath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
        if (createdFresh) await fsp.rm(cachePath, { recursive: true, force: true }).catch(() => {});
        return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in repository cache." };
      }
    }
    const approxBytes = await dirSize(cachePath, 0, { entries: 0 });
    await fsp.writeFile(
      path.join(cachePath, ".agentmesh-meta.json"),
      JSON.stringify({ repoKey: op.repoKey, repoName: op.repoName, lastUsedAt: Date.now(), approxBytes }),
    );
    return { ok: true, cachePath };
  } catch {
    if (createdFresh) await fsp.rm(cachePath, { recursive: true, force: true }).catch(() => {});
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to prepare target bare repository cache." };
  } finally {
    if (bundlePath) {
      await fsp.unlink(bundlePath).catch(() => {});
      await fsp.rmdir(path.dirname(bundlePath)).catch(() => {});
    }
  }
}

async function handleCheckoutManagedWorkspace(op) {
  assertSha(op.targetSha);
  assertBranch(op.branchName);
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
    await configureOrigin(op.workspaceDir, op.originUrl);
    return { ok: true };
  } catch {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to check out repository into managed directory." };
  }
}

async function verifyExistingRegisteredRepo(targetPath, op) {
  const inside = await gitSafe(targetPath, ["rev-parse", "--is-inside-work-tree"]);
  const dirty = await gitSafe(targetPath, ["status", "--porcelain"]);
  if (inside !== "true" || dirty === undefined || dirty.length > 0) {
    return { ok: false, reason: "Target reposRoot path exists as a non-git or dirty repository." };
  }
  const rawO = await gitSafe(targetPath, ["config", "--get", "remote.origin.url"]);
  const oInfo = sanitizeUrl(rawO, !!op.allowFileRemote);
  const roots = await gitSafe(targetPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const rootSha = roots ? roots.split(/\r?\n/)[0].trim() : undefined;
  const okMatch = (oInfo.originIdentity && op.sourceOriginIdentity)
    ? oInfo.originIdentity.toLowerCase() === op.sourceOriginIdentity.toLowerCase()
    : (rootSha && op.sourceRootCommitSha ? rootSha.toLowerCase() === op.sourceRootCommitSha.toLowerCase() : false);
  if (!okMatch) return { ok: false, reason: "Target reposRoot path belongs to a different repository." };
  return { ok: true };
}

async function handlePrepareRegisteredRepo(op) {
  assertSha(op.targetSha);
  const { rootDir, targetPath } = registeredTargetPath(op.reposRoot, op.repoFolderName);
  const bundlePath = op.stagingRelPath ? stagingPath(op.stagingRelPath) : undefined;
  let createdFresh = false;
  try {
    await fsp.mkdir(rootDir, { recursive: true });
    let existed = false;
    try {
      const lst = await fsp.lstat(targetPath);
      if (lst.isSymbolicLink()) return { ok: false, code: "REPO_PATH_CONFLICT", reason: "Target reposRoot path is a symbolic link and cannot be overwritten." };
      existed = true;
    } catch { existed = false; }
    createdFresh = !existed;
    if (existed) {
      const check = await verifyExistingRegisteredRepo(targetPath, op);
      if (!check.ok) return { ok: false, code: "REPO_PATH_CONFLICT", reason: check.reason };
    }
    if (createdFresh) {
      if (op.mode === "bundle") {
        if (!bundlePath) return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Missing repository bundle for registered repository initialization." };
        await git(undefined, ["init", targetPath]);
        await git(targetPath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
        await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
        await configureOrigin(targetPath, op.originUrl);
      } else {
        await git(undefined, ["clone", op.cloneUrl, targetPath]);
        if ((await gitSafe(targetPath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
          await gitSafe(targetPath, ["fetch", "--depth=1", op.cloneUrl, op.targetSha]);
        }
        await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
      }
    } else {
      if (op.mode === "bundle" && bundlePath) {
        await git(targetPath, ["fetch", "--force", bundlePath, "refs/*:refs/agentmesh/incoming/*"]);
      } else if (op.mode === "clone" && op.cloneUrl) {
        await git(targetPath, ["fetch", "--force", op.cloneUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
      }
      if ((await gitSafe(targetPath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
        if (op.mode === "clone" && op.cloneUrl) await gitSafe(targetPath, ["fetch", "--depth=1", op.cloneUrl, op.targetSha]);
        if ((await gitSafe(targetPath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
          return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in registered repository." };
        }
      }
      await git(targetPath, ["checkout", "-B", "agentmesh-provisioned", op.targetSha]);
    }
    if ((await gitSafe(targetPath, ["cat-file", "-e", op.targetSha + "^{commit}"])) === undefined) {
      if (createdFresh) await fsp.rm(targetPath, { recursive: true, force: true }).catch(() => {});
      return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Target commit unavailable in registered repository." };
    }
    return { ok: true, targetPath };
  } catch {
    if (createdFresh) await fsp.rm(targetPath, { recursive: true, force: true }).catch(() => {});
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Failed to provision repository into reposRoot." };
  } finally {
    if (bundlePath) {
      await fsp.unlink(bundlePath).catch(() => {});
      await fsp.rmdir(path.dirname(bundlePath)).catch(() => {});
    }
  }
}

async function runOp(op) {
  try {
    if (!op || typeof op !== "object") return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Invalid repository worker operation." };
    if (op.op === "inspect_source") return await handleInspectSource(op);
    if (op.op === "query_target_tips") return await handleQueryTargetTips(op);
    if (op.op === "create_bundle") return await handleCreateBundle(op);
    if (op.op === "cleanup_staging") return await handleCleanupStaging(op);
    if (op.op === "prepare_bare_cache") return await handlePrepareBareCache(op);
    if (op.op === "checkout_managed_workspace") return await handleCheckoutManagedWorkspace(op);
    if (op.op === "prepare_registered_repo") return await handlePrepareRegisteredRepo(op);
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Unknown repository worker operation." };
  } catch {
    return { ok: false, code: "REPO_PROVISION_FAILED", reason: "Invalid repository worker operation parameters." };
  }
}
`;

const REMOTE_REPO_WORKER_HARNESS = String.raw`
const READY = "AGENTMESH_REPO_READY";
const RES = "AGENTMESH_REPO_RESULT:";
function done(obj) {
  try { process.stdout.write(RES + JSON.stringify(obj) + "\n"); } catch {}
  setTimeout(() => process.exit(obj.ok ? 0 : 1), 20);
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

const REMOTE_REPO_WORKER_SCRIPT =
  `const cp = require("node:child_process");\n` +
  `const crypto = require("node:crypto");\n` +
  `const fs = require("node:fs");\n` +
  `const fsp = require("node:fs/promises");\n` +
  `const os = require("node:os");\n` +
  `const path = require("node:path");\n` +
  `const deps = { cp, crypto, fs, fsp, os, path, process };\n` +
  `const { runOp } = (function(deps) { "use strict";\n${REPO_WORKER_CORE_SOURCE}\nreturn { runOp }; })(deps);\n` +
  REMOTE_REPO_WORKER_HARNESS;

const localWorkerRuntime = (
  compileFunction(`"use strict";\n${REPO_WORKER_CORE_SOURCE}\nreturn { runOp };`, ["deps"]) as (
    deps: {
      cp: typeof cp;
      crypto: typeof crypto;
      fs: typeof fs;
      fsp: typeof fsp;
      os: typeof os;
      path: typeof path;
      process: typeof process;
    },
  ) => { runOp: (op: RepoWorkerOp) => Promise<RepoWorkerResult> }
)({ cp, crypto, fs, fsp, os, path, process });

export function runLocalRepoWorkerOp(op: RepoWorkerOp): Promise<RepoWorkerResult> {
  return localWorkerRuntime.runOp(op);
}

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

type ResolvedWorkerWorkspace = {
  workspaceId: string;
  cwd: string;
  createdWorkspace?: PaseoWorkspaceHandle;
};

async function tryReuseExistingWorkspace(
  target: PaseoApi,
  preferredPath: string | undefined,
): Promise<ResolvedWorkerWorkspace | undefined> {
  if (typeof target.workspaces?.list !== "function") return undefined;
  try {
    const listed = await target.workspaces.list({});
    const entries = Array.isArray(listed?.entries) ? listed.entries : [];
    const usable = entries.find(w => w && w.archivingAt == null && w.background !== true && w.id);
    if (!usable) return undefined;
    return { workspaceId: usable.id, cwd: preferredPath ?? usable.workspaceDirectory ?? "." };
  } catch {
    return undefined;
  }
}

async function resolveProjectSeedPath(
  target: PaseoApi,
  preferredPath: string | undefined,
): Promise<string | undefined> {
  if (preferredPath) return preferredPath;
  try {
    const listed = await target.projects?.list?.();
    return listed?.projects?.[0]?.projectRootPath;
  } catch {
    return undefined;
  }
}

async function createDirectoryWorkerWorkspace(
  target: PaseoApi,
  dir: string,
  title: string,
): Promise<ResolvedWorkerWorkspace> {
  const created = await target.workspaces.create({
    source: { kind: "directory", path: dir },
    background: true,
    title,
  });
  return {
    workspaceId: created.id,
    cwd: created.current?.()?.workspaceDirectory ?? dir,
    createdWorkspace: created,
  };
}

async function tryCreateManagedWorkerWorkspace(
  target: PaseoApi,
  title: string,
): Promise<ResolvedWorkerWorkspace | undefined> {
  try {
    const created = await target.workspaces.create({
      source: { kind: "managed_directory" } as unknown as PaseoWorkspaceCreateOptions["source"],
      background: true,
      title,
    });
    return {
      workspaceId: created.id,
      cwd: created.current?.()?.workspaceDirectory ?? ".",
      createdWorkspace: created,
    };
  } catch {
    return undefined;
  }
}

async function detectTargetTempDir(target: PaseoApi): Promise<string> {
  try {
    const listed = await target.hosts?.list?.();
    const selfOs = (listed?.self as { os?: unknown } | undefined)?.os;
    if (typeof selfOs === "string" && /win/i.test(selfOs)) return "C:\\Windows\\Temp";
  } catch {
    // Fall back to POSIX temp.
  }
  return "/tmp";
}

export async function resolveRemoteWorkerWorkspace(
  target: PaseoApi,
  options: { title: string; preferredPath?: string; onMissingCreate?: () => never },
): Promise<ResolvedWorkerWorkspace> {
  const reused = await tryReuseExistingWorkspace(target, options.preferredPath);
  if (reused) return reused;
  if (typeof target.workspaces?.create !== "function" && options.onMissingCreate) {
    options.onMissingCreate();
  }
  const projectDir = await resolveProjectSeedPath(target, options.preferredPath);
  if (projectDir) return createDirectoryWorkerWorkspace(target, projectDir, options.title);
  const managed = await tryCreateManagedWorkerWorkspace(target, options.title);
  if (managed) return managed;
  const fallbackDir = await detectTargetTempDir(target);
  return createDirectoryWorkerWorkspace(target, fallbackDir, options.title);
}

async function resolveWorkerWorkspace(target: PaseoApi): Promise<ResolvedWorkerWorkspace> {
  return resolveRemoteWorkerWorkspace(target, { title: "agentmesh-repo-worker" });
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
