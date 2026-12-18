import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { checkOwnerOnly } from "../windows-acl.js";

const execFileAsync = promisify(execFile);
const commitShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const refSegmentSchema = z.string().regex(/^[\w-]{1,64}$/);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const peerIdSchema = z.string().regex(/^[\w-]{1,128}$/);

/** Conservative verified payload ceiling aligned with checkpoint bounds until chunked peer streams are verified live. */
export const DEFAULT_MAX_TRANSFER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ARTIFACT_CHUNK_BYTES = 32 * 1024;

const disabled = process.platform === "win32" ? "NUL" : "/dev/null";

function git(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) {
  return execFileAsync("git", ["-c", "core.hooksPath=" + disabled, "-c", "core.fsmonitor=false", ...args], options);
}

function gitEnv() {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: disabled,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
}

function sha256Hex(buf: Buffer) {
  return createHash("sha256").update(buf).digest("hex");
}

export function verifyBundlePack(bundleBytes: Buffer, head: string) {
  // Verify the Git bundle header + trailing packfile SHA-1/SHA-256 checksum so truncated or bit-flipped
  // bundles fail even if the receiver already possesses the commit objects from an earlier delivery.
  const headerEnd = bundleBytes.indexOf(Buffer.from("\n\n"));
  if (headerEnd === -1) throw new MeshError("INVALID_RESPONSE", "Malformed Git bundle header.");
  const pack = bundleBytes.subarray(headerEnd + 2);
  if (pack.length < 32 || pack.subarray(0, 4).toString("ascii") !== "PACK") {
    throw new MeshError("INVALID_RESPONSE", "Corrupted or truncated Git bundle packfile.");
  }
  const trailerLen = head.length === 64 ? 32 : 20;
  const hashAlg = head.length === 64 ? "sha256" : "sha1";
  const computedTrailer = createHash(hashAlg).update(pack.subarray(0, -trailerLen)).digest();
  if (!computedTrailer.equals(pack.subarray(-trailerLen))) {
    throw new MeshError("INVALID_RESPONSE", "Git bundle packfile checksum verification failed.");
  }
}

export interface GitBundlePayload {
  base: string;
  head: string;
  digest: string;
  size: number;
  bytes: Buffer;
}

/**
 * Create a Git bundle from `baseCommit..headCommit`.
 * Reports oversize bundles explicitly instead of truncating.
 */
export async function createGitBundle(
  cwd: string,
  baseCommit: string,
  headCommit: string,
  options: { maxBytes?: number } = {},
): Promise<GitBundlePayload> {
  const base = commitShaSchema.parse(baseCommit);
  const head = commitShaSchema.parse(headCommit);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TRANSFER_BYTES;

  const tmp = join(tmpdir(), `agentmesh-bundle-${randomUUID()}.bundle`);
  try {
    // Verify both commits exist locally
    const verifiedHead = (await git(["rev-parse", "--verify", `${head}^{commit}`], { cwd, env: gitEnv(), timeout: 10_000 })).stdout.trim();
    if (verifiedHead !== head) throw new MeshError("INVALID_RESPONSE", "Head commit verification failed.");
    const verifiedBase = (await git(["rev-parse", "--verify", `${base}^{commit}`], { cwd, env: gitEnv(), timeout: 10_000 })).stdout.trim();
    if (verifiedBase !== base) throw new MeshError("INVALID_RESPONSE", "Base commit verification failed.");

    // Create a temporary ref so `git bundle create` always emits an explicit head ref
    const bundleRef = `refs/agentmesh-tmp/${randomUUID()}`;
    await git(["update-ref", bundleRef, head], { cwd, env: gitEnv(), timeout: 10_000 });
    try {
      await git(["bundle", "create", tmp, `${base}..${bundleRef}`], { cwd, env: gitEnv(), timeout: 20_000 });
    } finally {
      await git(["update-ref", "-d", bundleRef], { cwd, env: gitEnv(), timeout: 5_000 }).catch(() => {});
    }

    const { size } = await lstat(tmp);
    if (size > maxBytes) {
      throw new MeshError("INVALID_RESPONSE", `Git bundle (${size} bytes) exceeds verified transfer limit (${maxBytes} bytes).`, 413);
    }
    const bytes = await readFile(tmp);
    return { base, head, digest: sha256Hex(bytes), size: bytes.length, bytes };
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Verify a received Git bundle and fetch it strictly under `refs/agentmesh/<runId>/<taskId>`.
 * Never touches user branches, HEAD, or the working tree.
 */
export async function receiveGitBundle(
  cwd: string,
  bundleBytes: Buffer,
  expectedHead: string,
  runId: string,
  taskId: string,
  options: { maxBytes?: number } = {},
): Promise<{ ref: string; head: string; digest: string }> {
  const head = commitShaSchema.parse(expectedHead);
  const safeRun = refSegmentSchema.parse(runId);
  const safeTask = refSegmentSchema.parse(taskId);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TRANSFER_BYTES;
  if (!bundleBytes.length || bundleBytes.length > maxBytes) {
    throw new MeshError("INVALID_RESPONSE", "Git bundle is empty or exceeds verified size limit.");
  }

  const targetRef = `refs/agentmesh/${safeRun}/${safeTask}`;
  verifyBundlePack(bundleBytes, head);

  const tmp = join(tmpdir(), `agentmesh-recv-${randomUUID()}.bundle`);
  try {
    await writeFile(tmp, bundleBytes, { mode: 0o600 });
    // Verify bundle integrity and prerequisites against local object DB
    const listOut = (await git(["bundle", "list-heads", tmp], { cwd, env: gitEnv(), timeout: 10_000 })).stdout.trim();
    const lines = listOut.split("\n").filter(Boolean).map(line => line.trim().split(/\s+/));
    const match = lines.find(([sha]) => sha === head);
    if (!match || !match[1]) {
      throw new MeshError("INVALID_RESPONSE", "Bundle head commit ID mismatch during verification.");
    }
    await git(["bundle", "verify", tmp], { cwd, env: gitEnv(), timeout: 15_000 });
    // Fetch strictly from the local bundle file (disallowing all network protocols) into refs/agentmesh/<run>/<task>
    await git(["fetch", "--no-tags", tmp, `+${match[1]}:${targetRef}`], {
      cwd, env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" }, timeout: 15_000,
    });
    const landed = (await git(["rev-parse", "--verify", `${targetRef}^{commit}`], { cwd, env: gitEnv(), timeout: 5_000 })).stdout.trim();
    if (landed !== head) {
      await git(["update-ref", "-d", targetRef], { cwd, env: gitEnv(), timeout: 5_000 }).catch(() => {});
      throw new MeshError("INVALID_RESPONSE", "Fetched commit did not match expected head ID.");
    }
    return { ref: targetRef, head: landed, digest: sha256Hex(bundleBytes) };
  } finally {
    await rm(tmp, { force: true });
  }
}

const artifactRecordSchema = z.strictObject({
  runId: refSegmentSchema,
  taskId: refSegmentSchema,
  name: z.string().min(1).max(128).refine(v => !v.includes("/") && !v.includes("\\") && !v.includes("..")),
  digest: digestSchema,
  size: z.number().int().nonnegative(),
  participants: z.array(peerIdSchema).min(1).max(64),
  declaredAt: z.number().int().nonnegative(),
});

export type ArtifactMetadata = z.infer<typeof artifactRecordSchema>;

export const artifactChunkRequestSchema = z.strictObject({
  runId: refSegmentSchema,
  digest: digestSchema,
  offset: z.number().int().min(0),
  maxBytes: z.number().int().min(1).max(DEFAULT_ARTIFACT_CHUNK_BYTES * 4).default(DEFAULT_ARTIFACT_CHUNK_BYTES),
});

export const artifactChunkSchema = z.strictObject({
  digest: digestSchema,
  offset: z.number().int().min(0),
  totalSize: z.number().int().nonnegative(),
  dataBase64: z.string(),
  chunkDigest: digestSchema,
  done: z.boolean(),
});

export type ArtifactChunk = z.infer<typeof artifactChunkSchema>;

/**
 * Per-run verified artifact store indexed strictly by SHA-256 digest.
 * Serves only declared outputs of runs the caller participates in; arbitrary paths are never readable.
 */
export class ArtifactStore {
  private readonly indexPath: string;
  private readonly rootDir: string;
  private readonly records = new Map<string, ArtifactMetadata>();
  private writes = Promise.resolve();

  private constructor(dataDir: string) {
    this.rootDir = join(dataDir, "artifacts");
    this.indexPath = join(this.rootDir, "index.json");
  }

  static async open(dataDir: string) {
    const store = new ArtifactStore(dataDir);
    await mkdir(store.rootDir, { recursive: true, mode: 0o700 });
    const stat = await lstat(store.indexPath).catch(err => { if (err.code !== "ENOENT") throw err; });
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1) throw new MeshError("FORBIDDEN", "Invalid artifact index permissions.", 403);
      if (process.platform === "win32") await checkOwnerOnly([store.indexPath], "verify");
      else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) {
        throw new MeshError("FORBIDDEN", "Restrict artifact index to owner.", 403);
      }
      const list = z.array(artifactRecordSchema).parse(JSON.parse(await readFile(store.indexPath, "utf8")));
      for (const item of list) store.records.set(`${item.runId}:${item.digest}`, item);
    }
    return store;
  }

  private persistIndex() {
    const next = this.writes.then(async () => {
      const temp = `${this.indexPath}.${randomUUID()}`;
      try {
        await writeFile(temp, "", { flag: "wx", mode: 0o600 });
        if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
        await writeFile(temp, JSON.stringify([...this.records.values()]));
        await rename(temp, this.indexPath);
      } finally {
        await rm(temp, { force: true });
      }
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  async declareOutput(input: {
    runId: string;
    taskId: string;
    name: string;
    content: Buffer;
    participants: readonly string[];
    maxBytes?: number;
  }): Promise<ArtifactMetadata> {
    const maxBytes = input.maxBytes ?? DEFAULT_MAX_TRANSFER_BYTES;
    if (input.content.length > maxBytes) {
      throw new MeshError("INVALID_RESPONSE", `Artifact "${input.name}" (${input.content.length} bytes) exceeds verified transfer limit (${maxBytes} bytes).`);
    }
    const digest = sha256Hex(input.content);
    const meta = artifactRecordSchema.parse({
      runId: input.runId,
      taskId: input.taskId,
      name: input.name,
      digest,
      size: input.content.length,
      participants: [...new Set(input.participants)],
      declaredAt: Date.now(),
    });
    const runDir = join(this.rootDir, meta.runId);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const filePath = join(runDir, meta.digest);
    const temp = `${filePath}.${randomUUID()}`;
    try {
      await writeFile(temp, "", { flag: "wx", mode: 0o600 });
      if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
      await writeFile(temp, input.content);
      await rename(temp, filePath);
    } finally {
      await rm(temp, { force: true });
    }
    this.records.set(`${meta.runId}:${meta.digest}`, meta);
    await this.persistIndex();
    return meta;
  }

  listForRun(runId: string): ArtifactMetadata[] {
    const safeRun = refSegmentSchema.parse(runId);
    return [...this.records.values()].filter(r => r.runId === safeRun);
  }

  async readChunk(input: {
    callerPeerId: string;
    runId: string;
    digest: string;
    offset: number;
    maxBytes?: number;
  }): Promise<ArtifactChunk> {
    const caller = peerIdSchema.parse(input.callerPeerId);
    const req = artifactChunkRequestSchema.parse({
      runId: input.runId,
      digest: input.digest,
      offset: input.offset,
      maxBytes: input.maxBytes ?? DEFAULT_ARTIFACT_CHUNK_BYTES,
    });
    const meta = this.records.get(`${req.runId}:${req.digest}`);
    if (!meta || !meta.participants.includes(caller)) {
      throw new MeshError("FORBIDDEN", "Artifact is undeclared or caller is not a participant in this run.", 403);
    }
    if (req.offset > meta.size) {
      throw new MeshError("INVALID_RESPONSE", "Chunk offset exceeds artifact size.");
    }
    const len = Math.min(req.maxBytes, meta.size - req.offset);
    const buf = Buffer.alloc(len);
    const fh = await open(join(this.rootDir, meta.runId, meta.digest), "r");
    try {
      if (len > 0) await fh.read(buf, 0, len, req.offset);
    } finally {
      await fh.close();
    }
    return artifactChunkSchema.parse({
      digest: meta.digest,
      offset: req.offset,
      totalSize: meta.size,
      dataBase64: buf.toString("base64"),
      chunkDigest: sha256Hex(buf),
      done: req.offset + len >= meta.size,
    });
  }
}

export function assembleArtifactChunks(expectedDigest: string, chunks: readonly ArtifactChunk[]): Buffer {
  const expected = digestSchema.parse(expectedDigest);
  const ordered = [...chunks].sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  const parts: Buffer[] = [];
  for (const ch of ordered) {
    if (ch.digest !== expected || ch.offset !== cursor) {
      throw new MeshError("INVALID_RESPONSE", "Artifact chunk sequence or digest mismatch.");
    }
    const buf = Buffer.from(ch.dataBase64, "base64");
    if (sha256Hex(buf) !== ch.chunkDigest) {
      throw new MeshError("INVALID_RESPONSE", "Artifact chunk SHA-256 digest verification failed.");
    }
    parts.push(buf);
    cursor += buf.length;
  }
  const full = Buffer.concat(parts);
  const totalSize = ordered.at(-1)?.totalSize ?? 0;
  if (full.length !== totalSize || sha256Hex(full) !== expected) {
    throw new MeshError("INVALID_RESPONSE", "Assembled artifact failed full SHA-256 verification.");
  }
  return full;
}
