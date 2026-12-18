import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { containsSecret, plainText, sensitiveFile } from "../tasks/brief.js";
import { MeshError } from "../client/errors.js";
import { createGitBundle, verifyBundlePack, type GitBundlePayload } from "../tasks/transfer.js";
import { DEFAULT_MAX_ANCHOR_TRANSFER_BYTES } from "./git-mirror.js";
import { commitSchema, taskRecordSchema } from "./ledger.js";

const exec = promisify(execFile);
function forbidden(): never {
  throw new MeshError("FORBIDDEN", "Worktree or changed path violates the leased write scope.", 403);
}
function invalid(): never { throw new MeshError("INVALID_RESPONSE", "Git milestone verification failed.", 400); }

async function gitBytes(cwd: string, args: string[], input?: string, maxBuffer = DEFAULT_MAX_ANCHOR_TRANSFER_BYTES) {
  const disabled = process.platform === "win32" ? "NUL" : "/dev/null";
  try {
    const pending = exec("git", [
      "-c", "core.hooksPath=" + disabled, "-c", "commit.gpgSign=false", "-c", "core.fsmonitor=false",
      "-c", "core.sshCommand=false", "-c", "credential.helper=", ...args,
    ], {
      cwd, timeout: 20_000, maxBuffer, encoding: "buffer",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: disabled, GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "AgentMesh Worker",
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "worker@agentmesh.invalid",
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "AgentMesh Worker",
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "worker@agentmesh.invalid",
      },
    });
    if (input !== undefined) pending.child.stdin?.on("error", () => {}).end(input);
    return (await pending).stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") oversize();
    invalid();
  }
}

async function git(cwd: string, args: string[]) {
  const bytes = await gitBytes(cwd, args);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch { invalid(); }
}

function scopeValidator(writeScope: readonly string[]) {
  const scopes = taskRecordSchema.shape.writeScope.parse(writeScope).map(s => s.normalize("NFC").toLowerCase());
  if (!scopes.length) forbidden();
  return (path: string, requireScope = true) => {
    const lower = path.normalize("NFC").toLowerCase();
    if (!lower || /[\\\x00-\x1f\x7f]/.test(path) ||
        lower.split("/").some(p => ["", ".", "..", ".git"].includes(p) || p.endsWith(".") || p.endsWith(" ")) ||
        (requireScope && !scopes.some(scope => lower === scope || lower.startsWith(scope + "/")))) forbidden();
  };
}

// Check every exported commit, including edits reverted before the final tree.
// The approved base can contain unrelated paths but no credential material.
export async function checkMilestoneContent(cwd: string, base: string, head: string,
  scopes: readonly string[], includeBase: boolean) {
  const requireInScope = scopeValidator(scopes);
  const changes = [head, "^" + base];
  const paths = async (range: string[], requireScope: boolean) => {
    const output = await git(cwd, ["log", "--root", "--format=", "-m", "--raw", "--no-renames", "--no-ext-diff",
      "-z", ...range, "--"]);
    const entries = output.split("\0");
    for (let i = 0; i < entries.length - 1; i += 2) {
      const header = entries[i]!, path = entries[i + 1];
      if (!path || !/^:[0-7]{6} (?:100644|100755|000000) /.test(header) || !plainText(path) ||
          path.split("/").some(sensitiveFile)) forbidden();
      requireInScope(path, requireScope);
    }
  };
  await paths(changes, true);
  if (includeBase) await paths([base], false);
  const objects = await git(cwd, ["rev-list", "--objects", "--no-object-names", ...(includeBase ? [head] : changes), "--"]);
  if (!objects) forbidden();
  if (objects.length > 1024 * 1024) oversize();
  const info = await gitBytes(cwd, ["cat-file", "--batch-check=%(objectsize)"], objects);
  const sizes = info.toString("ascii").trim().split("\n");
  const size = sizes.reduce((sum, value) => sum + Number(value), 0);
  if (!Number.isSafeInteger(size)) forbidden();
  if (size > DEFAULT_MAX_ANCHOR_TRANSFER_BYTES) oversize();
  // Same size headers as --batch-check plus one trailing newline per object.
  const framedSize = size + info.length + sizes.length;
  const content = await gitBytes(cwd, ["cat-file", "--batch=%(objectsize)"], objects, framedSize);
  if (content.length !== framedSize) forbidden();
  if (containsSecret(content.toString("utf8"))) forbidden();
}

async function status(cwd: string) {
  return git(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
}

export async function worktreeHead(cwd: string) {
  return commitSchema.parse((await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim());
}

export async function cleanHead(cwd: string) {
  return await status(cwd) ? null : worktreeHead(cwd);
}

export async function checkWriteScope(cwd: string, baseSha: string, writeScope: readonly string[]): Promise<void> {
  try {
    const root = await realpath(cwd);
    const top = (await git(root, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
    if (await realpath(top) !== root) forbidden();
    const requireInScope = scopeValidator(writeScope);
    const diff = await git(root, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", commitSchema.parse(baseSha) + "..HEAD", "--"]);
    const dirty = (await status(root)).split("\0").filter(Boolean).map(entry => entry.slice(3));
    for (const path of new Set([...diff.split("\0").filter(Boolean), ...dirty])) {
      requireInScope(path);
      let current = root;
      for (const segment of path.split("/")) {
        current = join(current, segment);
        const info = await lstat(current).catch(error => { if (error.code !== "ENOENT") throw error; });
        if (!info) break; // A tracked deletion still had to pass scope validation.
        if (info.isSymbolicLink()) {
          const target = relative(root, await realpath(current));
          if (isAbsolute(target)) forbidden();
          requireInScope(target.split(sep).join("/"));
        }
      }
    }
  } catch { forbidden(); }
}

export async function snapshotWorktreeIfDirty(cwd: string, message: string, writeScope: readonly string[], baseSha: string) {
  await checkWriteScope(cwd, baseSha, writeScope);
  if (await status(cwd)) {
    await git(cwd, ["add", "-A"]);
    await checkWriteScope(cwd, baseSha, writeScope);
    await git(cwd, ["commit", "-m", message]);
    await checkWriteScope(cwd, baseSha, writeScope);
  }
  const head = await cleanHead(cwd);
  if (!head) forbidden();
  return head;
}

async function verifyHistory(cwd: string, base: string, head: string) {
  for (const sha of [base, head]) {
    if (!commitSchema.safeParse(sha).success || (await git(cwd, ["rev-parse", "--verify", sha + "^{commit}"])).trim() !== sha) invalid();
  }
  await git(cwd, ["merge-base", "--is-ancestor", base, head]);
}

function oversize(): never {
  throw new MeshError("INVALID_RESPONSE", "milestone_oversize: bundle exceeds configured transfer limit.", 413);
}

export async function createMilestoneBundle(cwd: string, baseCommit: string, headSha: string,
  options: { includeBase: boolean; maxBytes?: number }): Promise<GitBundlePayload> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ANCHOR_TRANSFER_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_ANCHOR_TRANSFER_BYTES ||
      typeof options.includeBase !== "boolean") invalid();
  await verifyHistory(cwd, baseCommit, headSha);
  if (!options.includeBase) {
    if (headSha === baseCommit) invalid();
    try {
      return await createGitBundle(cwd, baseCommit, headSha, { maxBytes });
    } catch (error) {
      if (error instanceof MeshError && error.status === 413) oversize();
      invalid();
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "mesh-milestone-"));
  const path = join(dir, "snapshot.bundle");
  const ref = "refs/agentmesh-tmp/" + randomUUID();
  try {
    await git(cwd, ["update-ref", ref, headSha]);
    try {
      await git(cwd, ["bundle", "create", path, ref]);
    } finally {
      await git(cwd, ["update-ref", "-d", ref, headSha]);
    }
    if ((await lstat(path)).size > maxBytes) oversize();
    const bytes = await readFile(path);
    return { base: baseCommit, head: headSha, size: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), bytes };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function restoreMilestoneBundle(repoCwd: string, bundleBytes: Buffer, baseCommit: string, expectedHeadSha: string, refName: string) {
  if (!/^refs\/agentmesh\/resume\/[\w-]+\/[\w-]+$/.test(refName) || !commitSchema.safeParse(baseCommit).success ||
      !commitSchema.safeParse(expectedHeadSha).success || !Buffer.isBuffer(bundleBytes) ||
      bundleBytes.length > DEFAULT_MAX_ANCHOR_TRANSFER_BYTES) invalid();
  await unbundleMilestone(repoCwd, bundleBytes, baseCommit, expectedHeadSha);
  await git(repoCwd, ["update-ref", refName, expectedHeadSha]);
  if ((await git(repoCwd, ["rev-parse", "--verify", refName + "^{commit}"])).trim() !== expectedHeadSha) invalid();
  return expectedHeadSha;
}

// Internal import into a quarantined repository. The caller decides when it is safe to publish a ref.
export async function unbundleMilestone(repoCwd: string, bundleBytes: Buffer, baseCommit: string, expectedHeadSha: string) {
  verifyBundlePack(bundleBytes, expectedHeadSha);
  const dir = await mkdtemp(join(tmpdir(), "mesh-restore-"));
  const path = join(dir, "resume.bundle");
  try {
    await writeFile(path, bundleBytes, { flag: "wx", mode: 0o600 });
    await git(repoCwd, ["bundle", "verify", path]);
    const heads = (await git(repoCwd, ["bundle", "list-heads", path])).split("\n");
    const source = heads.find(line => line.startsWith(expectedHeadSha + " "))?.slice(expectedHeadSha.length + 1);
    if (!source || !/^refs\/[\w./-]+$/.test(source)) invalid();
    await git(repoCwd, ["check-ref-format", source]);
    await git(repoCwd, ["bundle", "unbundle", path]);
    await verifyHistory(repoCwd, baseCommit, expectedHeadSha);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export { git as workerGit };
