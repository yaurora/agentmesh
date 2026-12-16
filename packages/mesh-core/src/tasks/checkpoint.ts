import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { MeshError } from "../client/errors.js";

const maxBytes = 32 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const objectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const path = z.string().min(1).max(512).refine(name => name.split("/").every(segment =>
  /^[\w .-]+$/.test(segment) && !/[ .]$/.test(segment) &&
  !/^(?:\.git|git~\d+|\.gitmodules|\.gitattributes|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|id_[a-z0-9]+|credentials(?:\..*)?|.*\.(?:pem|p12|key|pfx|keystore))$/i.test(segment) &&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(segment)));
const secret = /(?:bearer\s+\S|\b(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|password|secret)["']?\s*[:=]\s*\S|-----BEGIN [^-]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|AKIA|sk-|amw_(?:llm|proxy)_)[a-z0-9_-]{8,}|:\/\/[^\s/]+:[^\s/]+@)/i;
function plainText(text: string) {
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && !secret.test(text)
    && Buffer.from(text).toString("utf8") === text;
}
const file = z.discriminatedUnion("action", [
  z.strictObject({ path, action: z.literal("delete") }),
  z.strictObject({ path, action: z.literal("write"), mode: z.enum(["100644", "100755"]),
    text: z.string().max(maxBytes).refine(plainText), size: z.int().nonnegative().max(maxBytes), digest }),
]);
const manifest = z.strictObject({
  version: z.literal(1), base: objectId, tree: objectId, files: z.array(file).max(64), digest,
});
export type Checkpoint = z.infer<typeof manifest>;
type Edit = z.infer<typeof file>;

function invalid(message = "Checkpoint is incomplete or exceeds safe transfer limits."): never {
  throw new MeshError("INVALID_RESPONSE", message);
}

// Host credentials, hooks and filters must never be invoked to inspect a checkpoint.
async function git(cwd: string, args: string[], extra: Record<string, string> = {}) {
  try {
    const { stdout } = await promisify(execFile)("git", ["--literal-pathspecs", "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=", "-c", "core.untrackedCache=false", ...args], {
      cwd, timeout: 15_000, maxBuffer: 1_048_576, encoding: "buffer",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", ...extra },
    });
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout).replace(/\n$/, "");
  } catch {
    invalid("Cannot verify the authorized Git worktree and checkpoint inputs.");
  }
}

async function baseOf(cwd: string) {
  if (!isAbsolute(cwd) || await realpath(cwd) !== await realpath(await git(cwd, ["rev-parse", "--show-toplevel"]))) invalid();
  const settings = await git(cwd, ["config", "--name-only", "--list", "-z"]);
  if (settings.split("\0").some(k => /^filter\..+\.(clean|process|smudge)$/i.test(k))) invalid();
  return objectId.parse(await git(cwd, ["rev-parse", "--verify", "HEAD"]));
}

// Compare committed, staged, unstaged and untracked paths without refreshing the index.
export async function changedPaths(cwd: string, base: string) {
  const head = await baseOf(cwd);
  objectId.parse(base);
  await git(cwd, ["merge-base", "--is-ancestor", base, head]);
  const results = await Promise.all([
    git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base, "--"]),
    git(cwd, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base, "--"]),
    git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  return new Set(results.flatMap(output => output.split("\0").filter(Boolean)));
}

// Compute the actual Git tree without writing to the user's object store, index or checkout.
async function treeOf(cwd: string, base: string, files: Edit[]) {
  const objects = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  if (!isAbsolute(objects)) invalid();
  const tmp = await mkdtemp(join(tmpdir(), "mesh-checkpoint-"));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, "index"), GIT_OBJECT_DIRECTORY: tmp,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) };
    await git(cwd, ["read-tree", base], env);
    for (const item of files) {
      if (item.action === "delete") {
        await git(cwd, ["update-index", "--force-remove", "--", item.path], env);
      } else {
        const blob = blobId(base, Buffer.from(item.text));
        await git(cwd, ["update-index", "--add", "--cacheinfo", item.mode, blob, item.path], env);
      }
    }
    return objectId.parse(await git(cwd, ["write-tree", "--missing-ok"], env));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function blobId(base: string, bytes: Buffer) {
  return createHash(base.length === 40 ? "sha1" : "sha256")
    .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

// Walk each component before reading or restoring. A repository path may have
// become a symlink even when the leaf itself is a regular file.
async function inspect(cwd: string, name: string) {
  let current = cwd;
  const parts = name.split("/");
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    const info = await lstat(current).catch(error => {
      if (error.code === "ENOENT") return undefined;
      invalid();
    });
    if (!info) return;
    if (i !== parts.length - 1) {
      if (!info.isDirectory()) invalid();
      continue;
    }
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) invalid();
    const handle = await open(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = await handle.stat();
      if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size) invalid();
      const bytes = Buffer.alloc(info.size + 1);
      if ((await handle.read(bytes)).bytesRead !== info.size) invalid();
      return { bytes: bytes.subarray(0, info.size), executable: !!(actual.mode & 0o111) };
    } finally {
      await handle.close();
    }
  }
}

async function capture(cwd: string): Promise<Edit[]> {
  const status = await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const files: Edit[] = [];
  for (const line of status.split("\0").filter(Boolean)) {
    if (files.length >= 64 || !/^(?:[ MAD]{2}|\?\?) /.test(line)) invalid();
    const parsed = path.safeParse(line.slice(3));
    if (!parsed.success) invalid();
    const name = parsed.data;
    const info = await inspect(cwd, name);
    if (line[1] === "D" || line.startsWith("D ")) {
      if (info) invalid();
      files.push({ path: name, action: "delete" });
      continue;
    }
    if (!info) invalid();
    const { bytes } = info;
    const text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes) || !plainText(text)) invalid();
    files.push({ path: name, action: "write", mode: info.executable ? "100755" : "100644",
      text, size: bytes.length, digest: hash(text) });
    if (Buffer.byteLength(JSON.stringify(files)) > maxBytes) invalid();
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export async function captureCheckpoint(cwd: string): Promise<Checkpoint> {
  const base = await baseOf(cwd);
  const files = await capture(cwd);
  await trackedFiles(cwd, base, files);
  const tree = await treeOf(cwd, base, files);
  const body = { version: 1 as const, base, tree, files };
  const result = { ...body, digest: hash(JSON.stringify(body)) };
  if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) invalid();
  if (await baseOf(cwd) !== base || JSON.stringify(await capture(cwd)) !== JSON.stringify(files)) {
    invalid("Work changed during capture. Wait for a safe checkpoint.");
  }
  return verifyCheckpoint(result);
}

// An authenticated channel must pin the manifest digest. This validates the
// document and its file bytes. Git base/tree verification happens at restore.
export function verifyCheckpoint(input: unknown): Checkpoint {
  const parsed = manifest.safeParse(input);
  if (!parsed.success) invalid();
  const { version, base, tree, files, digest } = parsed.data;
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > maxBytes ||
      hash(JSON.stringify({ version, base, tree, files })) !== digest || base.length !== tree.length) invalid();
  const names = new Set(files.map(item => item.path.toLowerCase()));
  if (names.size !== files.length) invalid();
  for (const item of files) {
    const parts = item.path.toLowerCase().split("/");
    while (parts.length > 1) {
      parts.pop();
      if (names.has(parts.join("/"))) invalid();
    }
    if (item.action === "write" && (Buffer.byteLength(item.text) !== item.size || hash(item.text) !== item.digest)) invalid();
  }
  return parsed.data;
}

async function trackedFiles(cwd: string, base: string, files: Edit[]) {
  const baseFiles = new Map<string, string>();
  if (!files.length) return baseFiles;
  const entries = await git(cwd, ["ls-tree", "-z", base, "--", ...files.map(item => item.path)]);
  for (const line of entries.split("\0").filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(line);
    if (!match) invalid();
    baseFiles.set(match[2]!, match[1]!);
  }
  if (files.some(item => item.action === "delete" && !baseFiles.has(item.path))) invalid();
  return baseFiles;
}

// The caller owns the fresh checkout and must quarantine it on failure.
export async function restoreCheckpoint(cwd: string, snapshot: Checkpoint): Promise<void> {
  const { base, tree, files } = verifyCheckpoint(snapshot);
  if (await baseOf(cwd) !== base) invalid("Restore requires the exact checkpoint base.");
  if (await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"])) {
    invalid("Restore requires a fresh clean worktree.");
  }
  if (await treeOf(cwd, base, files) !== tree) invalid("The checkpoint tree does not match its content.");
  if (!files.length) return;
  const baseFiles = await trackedFiles(cwd, base, files);
  async function check(item: Edit) {
    const previous = await inspect(cwd, item.path);
    if (previous ? blobId(base, previous.bytes) !== baseFiles.get(item.path)
      : baseFiles.has(item.path) || item.action === "delete") invalid("Restore would overwrite local changes.");
  }
  for (const item of files) await check(item);
  for (const item of files) {
    await check(item);
    const target = join(cwd, item.path);
    if (baseFiles.has(item.path)) await unlink(target);
    if (item.action === "write") {
      const mode = item.mode === "100755" ? 0o700 : 0o600;
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, item.text, { flag: "wx", mode });
      if (item.mode === "100755") await chmod(target, mode);
    }
  }
  if ((await captureCheckpoint(cwd)).tree !== tree) invalid("Could not verify the restored worktree.");
}
