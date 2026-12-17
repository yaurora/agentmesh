import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { verifyBundlePack } from "../tasks/transfer.js";
import { DEFAULT_ANCHOR_CHUNK_BYTES, MAX_ANCHOR_CHUNK_BYTES, sha256Schema } from "./envelope.js";
import { anchorRepoIdSchema, commitSchema } from "./ledger.js";
import { ensureOwnerDirectory, readOwnerBytes, readOwnerFile, writeOwnerBytes, writeOwnerFile } from "./storage.js";

export const DEFAULT_MAX_ANCHOR_TRANSFER_BYTES = 8 * 1024 * 1024;
const size = z.int().positive().max(DEFAULT_MAX_ANCHOR_TRANSFER_BYTES);
const totalChunks = z.int().positive().max(1024);
const scope = z.strictObject({ goalId: z.uuid(), taskId: z.uuid().optional(), size, createdAt: z.int().nonnegative() });
const indexSchema = z.record(sha256Schema, z.array(scope).nonempty());
const stagingTtl = 15 * 60_000;
const maxStagedBytes = 64 * 1024 * 1024;
const partsSchema = z.strictObject({
  goalId: z.uuid(), taskId: z.uuid().optional(), totalBytes: size, totalChunks, createdAt: z.int().nonnegative(),
  received: z.record(z.string().regex(/^\d{1,4}$/), z.int().positive().max(MAX_ANCHOR_CHUNK_BYTES)),
});
type Parts = z.infer<typeof partsSchema>;
export const putChunkSchema = partsSchema.omit({ received: true, createdAt: true }).extend({
  digest: sha256Schema, index: z.int().nonnegative(), dataBase64: z.string().min(1).max(Math.ceil(MAX_ANCHOR_CHUNK_BYTES / 3) * 4),
});
export const getChunkSchema = z.strictObject({
  goalId: z.uuid().optional(), digest: sha256Schema, index: z.int().nonnegative(), chunkBytes: z.int().positive().max(MAX_ANCHOR_CHUNK_BYTES).optional(),
});
const target = z.strictObject({
  repoId: anchorRepoIdSchema, goalId: z.uuid(), taskId: z.uuid(), attemptId: z.uuid(), expectedHeadSha: commitSchema,
});
const ingest = target.extend({
  baseCommit: commitSchema, bundleDigest: sha256Schema, namespace: z.enum(["attempts", "fenced"]),
});
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
function invalid(): never { throw new MeshError("INVALID_RESPONSE", "Invalid anchor artifact or Git bundle.", 400); }
function checkScope(actual: { goalId: string; taskId?: string | undefined }, expected: { goalId: string; taskId?: string | undefined }) {
  if (actual.goalId !== expected.goalId || actual.taskId !== expected.taskId) {
    throw new MeshError("FORBIDDEN", "Artifact scope mismatch.", 403);
  }
}

const execFileAsync = promisify(execFile);
function gitEnv() {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
  };
}
async function git(cwd: string, ...args: string[]) {
  try {
    return (await execFileAsync("git", args, { cwd, env: gitEnv(), timeout: 20_000 })).stdout.trim();
  } catch { invalid(); }
}

export class AnchorGitMirror {
  private writes = Promise.resolve();
  private readonly staged = new Map<string, Parts>();
  private constructor(private dir: string, private artifacts: string, private index: z.infer<typeof indexSchema>) {}

  static async open(dataDir: string) {
    const dir = resolve(dataDir);
    const artifacts = join(dir, "artifacts");
    for (const path of [dir, artifacts, join(dir, "git")]) await ensureOwnerDirectory(path);
    const index = await readOwnerFile(join(artifacts, "index.json"), indexSchema, 4 * 1024 * 1024);
    const mirror = new AnchorGitMirror(dir, artifacts, index ?? {});
    const staging = join(artifacts, "staging");
    await ensureOwnerDirectory(staging);
    for (const name of await readdir(staging)) {
      if (!name.endsWith(".parts")) continue;
      const prefix = join(staging, name.slice(0, -6));
      const parts = await readOwnerFile(prefix + ".parts", partsSchema, 32_768);
      if (!parts || !name.startsWith(parts.goalId + ".") || !sha256Schema.safeParse(name.slice(37, -6)).success) invalid();
      mirror.staged.set(prefix, parts);
    }
    return mirror;
  }

  getScopes(digest: string) {
    return structuredClone(this.index[sha256Schema.parse(digest)] ?? []);
  }

  getScope(digest: string, goalId?: string) {
    return this.getScopes(digest).find(s => !goalId || s.goalId === goalId);
  }

  private enqueue<T>(fn: () => Promise<T>) {
    const next = this.writes.then(fn);
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  putChunk(input: z.input<typeof putChunkSchema>, now = Date.now()) {
    return this.enqueue(async () => {
      await this.prune(now);
      return this.store(putChunkSchema.parse(input), now);
    });
  }

  expireStaging(now: number) {
    return this.enqueue(() => this.prune(now));
  }

  private async prune(now: number) {
    z.int().nonnegative().parse(now);
    for (const [prefix, parts] of this.staged) {
      if (now >= parts.createdAt + stagingTtl) await this.discard(prefix);
    }
  }

  private async discard(prefix: string) {
    const parts = this.staged.get(prefix);
    if (!parts) return;
    for (const key of [...Object.keys(parts.received), "parts"]) {
      await unlink(prefix + "." + key).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
    this.staged.delete(prefix);
  }

  private async store(input: z.infer<typeof putChunkSchema>, now: number) {
    const { digest, index, dataBase64, ...metadata } = input;
    const { goalId, totalBytes, totalChunks } = metadata;
    const bytes = Buffer.from(dataBase64, "base64");
    if (bytes.toString("base64") !== dataBase64 || bytes.length > MAX_ANCHOR_CHUNK_BYTES || index >= totalChunks) invalid();
    const known = this.index[digest]?.find(s => s.goalId === goalId && s.taskId === input.taskId);
    if (known) {
      if (known.size !== totalBytes) invalid();
      return { digest, complete: true };
    }
    const prefix = join(this.artifacts, "staging", goalId + "." + digest);
    const existing = this.staged.get(prefix);
    if (existing) checkScope(existing, input);
    if (totalBytes > totalChunks * MAX_ANCHOR_CHUNK_BYTES || totalChunks > totalBytes ||
        (existing && (existing.totalBytes !== totalBytes || existing.totalChunks !== totalChunks))) {
      await this.discard(prefix);
      invalid();
    }
    if (!existing) {
      // Reserve the full declared length up front so admitted transfers can always finish.
      const active = [...this.staged.values()];
      if (active.length >= 64 || active.filter(p => p.goalId === goalId).length >= 16 ||
          active.reduce((sum, p) => sum + p.totalBytes, totalBytes) > maxStagedBytes) {
        throw new MeshError("UNREADY", "Artifact staging capacity exhausted.", 503);
      }
    }
    const parts: Parts = existing ? structuredClone(existing) : { ...metadata, createdAt: now, received: {} };
    parts.received[index] = bytes.length;
    const lengths = Object.values(parts.received);
    const sum = lengths.reduce((a, b) => a + b, 0);
    const remaining = totalChunks - lengths.length;
    if (sum + remaining > totalBytes || sum + remaining * MAX_ANCHOR_CHUNK_BYTES < totalBytes) {
      await this.discard(prefix);
      invalid();
    }
    // Persist the reservation first so a crash cannot strand unaccounted chunks.
    await writeOwnerFile(prefix + ".parts", parts);
    this.staged.set(prefix, parts);
    try {
      await writeOwnerBytes(prefix + "." + index, bytes);
      if (remaining) return { digest, complete: false };
      const chunks: Buffer[] = [];
      for (let i = 0; i < totalChunks; i++) {
        const chunk = await readOwnerBytes(prefix + "." + i, MAX_ANCHOR_CHUNK_BYTES);
        if (!chunk || chunk.length !== parts.received[i]) invalid();
        chunks.push(chunk);
      }
      const blob = Buffer.concat(chunks);
      if (blob.length !== totalBytes || sha(blob) !== digest) invalid();
      const owner = scope.parse({ goalId, ...(input.taskId ? { taskId: input.taskId } : {}), size: totalBytes, createdAt: now });
      const next = { ...this.index, [digest]: [...(this.index[digest] ?? []), owner] };
      if (Buffer.byteLength(JSON.stringify(next)) > 4 * 1024 * 1024) throw new MeshError("UNREADY", "Artifact index full.", 503);
      await writeOwnerBytes(join(this.artifacts, digest), blob);
      await writeOwnerFile(join(this.artifacts, "index.json"), next);
      this.index = next;
      return { digest, complete: true };
    } finally {
      if (!remaining) await this.discard(prefix);
    }
  }

  private async blob(digest: string, goalId?: string) {
    const meta = this.getScope(digest, goalId);
    if (!meta) invalid();
    const bytes = await readOwnerBytes(join(this.artifacts, digest), meta.size);
    if (!bytes || bytes.length !== meta.size || sha(bytes) !== digest) invalid();
    return bytes;
  }

  async getChunk(input: z.input<typeof getChunkSchema>) {
    const { digest, goalId, index, chunkBytes = DEFAULT_ANCHOR_CHUNK_BYTES } = getChunkSchema.parse(input);
    const bytes = await this.blob(digest, goalId);
    const totalChunks = Math.ceil(bytes.length / chunkBytes);
    if (index >= totalChunks) invalid();
    return { digest, index, totalChunks, totalBytes: bytes.length,
      dataBase64: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString("base64") };
  }

  async hasCommit(repoId: string, commitSha: string): Promise<boolean> {
    const dir = join(this.dir, "git", sha(anchorRepoIdSchema.parse(repoId)) + ".git");
    const commit = commitSchema.parse(commitSha);
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory()) invalid();
      const { stdout } = await execFileAsync("git", ["--git-dir=.", "rev-parse", "--verify", "--quiet", commit + "^{commit}"],
        { cwd: dir, env: gitEnv(), timeout: 10_000 });
      return stdout.trim() === commit;
    } catch (error) {
      if (error instanceof Error && "code" in error && (error.code === 1 || (error.code === "ENOENT" && "path" in error && error.path === dir))) return false;
      throw new MeshError("UNREADY", "Cannot inspect the anchor Git mirror.", 503);
    }
  }

  private async repository(repoId: string) {
    const dir = join(this.dir, "git", sha(repoId) + ".git");
    await ensureOwnerDirectory(join(this.dir, "git"));
    await ensureOwnerDirectory(dir);
    return dir;
  }

  async ingestMilestoneBundle(input: z.input<typeof ingest>) {
    const { repoId, goalId, taskId, attemptId, bundleDigest, baseCommit, expectedHeadSha, namespace } = ingest.parse(input);
    if (!this.getScopes(bundleDigest).some(s => s.goalId === goalId && (!s.taskId || s.taskId === taskId))) invalid();
    const bytes = await this.blob(bundleDigest, goalId);
    verifyBundlePack(bytes, expectedHeadSha);
    const dir = await this.repository(repoId);
    const bundle = join(this.artifacts, bundleDigest);
    const ref = `refs/agentmesh/${namespace}/${goalId}/${taskId}/${attemptId}`;
    await git(dir, "init", "--bare", "--template=", "--object-format=" + (expectedHeadSha.length === 64 ? "sha256" : "sha1"));
    await git(dir, "bundle", "verify", bundle);
    // Import objects without allowing a bundle-supplied refspec to update any refs.
    const heads = await git(dir, "bundle", "list-heads", bundle);
    if (!heads.split("\n").some(line => line.startsWith(expectedHeadSha + " "))) invalid();
    await git(dir, "bundle", "unbundle", bundle);
    if (await git(dir, "rev-parse", "--verify", expectedHeadSha + "^{commit}") !== expectedHeadSha) invalid();
    await git(dir, "merge-base", "--is-ancestor", baseCommit, expectedHeadSha);
    await git(dir, "update-ref", ref, expectedHeadSha);
    if (await git(dir, "rev-parse", "--verify", ref + "^{commit}") !== expectedHeadSha) invalid();
    return { ref, headSha: expectedHeadSha };
  }

  async promoteAcceptedRef(input: z.input<typeof target>) {
    const { repoId, goalId, taskId, attemptId, expectedHeadSha } = target.parse(input);
    const dir = await this.repository(repoId);
    const attempt = `refs/agentmesh/attempts/${goalId}/${taskId}/${attemptId}`;
    const ref = `refs/agentmesh/accepted/${goalId}/${taskId}`;
    if (await git(dir, "rev-parse", "--verify", attempt + "^{commit}") !== expectedHeadSha) invalid();
    await git(dir, "update-ref", ref, expectedHeadSha);
    return ref;
  }
}
