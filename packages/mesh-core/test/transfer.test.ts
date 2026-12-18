import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  ArtifactStore, assembleArtifactChunks, createGitBundle, receiveGitBundle,
} from "../src/index.js";

const git = (cwd: string, args: string[]) =>
  promisify(execFile)("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "AgentMesh",
      GIT_AUTHOR_EMAIL: "mesh@example.test",
      GIT_COMMITTER_NAME: "AgentMesh",
      GIT_COMMITTER_EMAIL: "mesh@example.test",
    },
  }).then(r => r.stdout.trim());

async function initRepo(dir: string) {
  await git(dir, ["init", "-b", "main"]);
  await writeFile(join(dir, "app.txt"), "base\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("bundle creation disables hooks even when Git ignores environment config", {
  skip: process.platform === "win32",
}, async t => {
  const worker = await mkdtemp(join(tmpdir(), "mesh-bundle-hooks-"));
  t.after(() => rm(worker, { recursive: true, force: true }));
  const base = await initRepo(worker);
  await writeFile(join(worker, "app.txt"), "change");
  await git(worker, ["commit", "-am", "change"]);
  const head = await git(worker, ["rev-parse", "HEAD"]);
  await git(worker, ["config", "core.hooksPath", worker]);
  await writeFile(join(worker, "reference-transaction"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  // Simulate Git versions that predate GIT_CONFIG_COUNT.
  await writeFile(join(worker, "git"), '#!/bin/sh\nunset GIT_CONFIG_COUNT\nPATH=${PATH#*:}\nexec git "$@"\n', { mode: 0o700 });
  const path = process.env.PATH;
  try {
    process.env.PATH = worker + ":" + path;
    assert.equal((await createGitBundle(worker, base, head)).head, head);
  } finally {
    process.env.PATH = path;
  }
});

test("Git bundle transfers commits strictly into refs/agentmesh/<run>/<task>, tolerates duplicates, and rejects corruption or oversize", async t => {
  const worker = await mkdtemp(join(tmpdir(), "mesh-bundle-w-"));
  const receiver = await mkdtemp(join(tmpdir(), "mesh-bundle-r-"));
  t.after(() => Promise.all([rm(worker, { recursive: true, force: true }), rm(receiver, { recursive: true, force: true })]));

  const base = await initRepo(worker);
  // Clone worker into receiver so both share base commit on main
  await git(receiver, ["clone", worker, "."]);
  const receiverHeadBefore = await git(receiver, ["rev-parse", "HEAD"]);
  assert.equal(receiverHeadBefore, base);

  // Worker commits on an isolated task branch
  await git(worker, ["checkout", "-b", "task/t1"]);
  await writeFile(join(worker, "app.txt"), "base\nidempotent\n");
  await git(worker, ["add", "."]);
  await git(worker, ["commit", "-m", "Add idempotency key"]);
  const head = await git(worker, ["rev-parse", "HEAD"]);

  // Oversize check fails explicitly instead of truncating
  await assert.rejects(
    createGitBundle(worker, base, head, { maxBytes: 32 }),
    /exceeds.*limit|oversize/i,
  );

  // Valid bundle creation + receipt
  const bundle = await createGitBundle(worker, base, head);
  assert.equal(bundle.head, head);
  assert.ok(bundle.bytes.length > 0);

  const landed = await receiveGitBundle(receiver, bundle.bytes, head, "run-4", "task-1");
  assert.equal(landed.ref, "refs/agentmesh/run-4/task-1");
  assert.equal(landed.head, head);
  // User branch and working tree remain completely untouched!
  assert.equal(await git(receiver, ["rev-parse", "HEAD"]), base);
  assert.equal(await git(receiver, ["rev-parse", "refs/agentmesh/run-4/task-1"]), head);

  // Duplicate delivery is cleanly idempotent
  const duplicate = await receiveGitBundle(receiver, bundle.bytes, head, "run-4", "task-1");
  assert.equal(duplicate.head, head);

  // Interrupted (truncated) and corrupted bundles are rejected
  await assert.rejects(
    receiveGitBundle(receiver, bundle.bytes.subarray(0, Math.floor(bundle.bytes.length / 2)), head, "run-4", "task-2"),
  );
  const wrongHead = "f".repeat(40);
  await assert.rejects(
    receiveGitBundle(receiver, bundle.bytes, wrongHead, "run-4", "task-3"),
    /mismatch|verify/i,
  );
});

test("ArtifactStore transfers declared outputs in resumable SHA-256 chunks and denies undeclared or cross-run requests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mesh-art-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = await ArtifactStore.open(dir);
  const payload = Buffer.from("checkout chaos test log: 1000/1000 passed\n".repeat(40), "utf8");
  const meta = await store.declareOutput({
    runId: "run-4",
    taskId: "qa-1",
    name: "k6-report.log",
    content: payload,
    participants: ["lead", "linux-qa"],
  });

  // Resumable chunked transfer with small chunk size
  const chunks = [];
  let offset = 0;
  while (true) {
    const chunk = await store.readChunk({
      callerPeerId: "lead",
      runId: "run-4",
      digest: meta.digest,
      offset,
      maxBytes: 256,
    });
    chunks.push(chunk);
    offset += Buffer.from(chunk.dataBase64, "base64").length;
    if (chunk.done) break;
  }
  assert.ok(chunks.length > 2);
  const assembled = assembleArtifactChunks(meta.digest, chunks);
  assert.deepEqual(assembled, payload);

  // Tampered chunk fails verification
  const badChunks = [...chunks];
  badChunks[0] = { ...badChunks[0]!, dataBase64: Buffer.from("tampered").toString("base64") };
  assert.throws(() => assembleArtifactChunks(meta.digest, badChunks), /digest|corrupt|mismatch/i);

  // Non-participant denied
  await assert.rejects(
    store.readChunk({ callerPeerId: "outsider", runId: "run-4", digest: meta.digest, offset: 0, maxBytes: 256 }),
    (err: any) => err?.code === "FORBIDDEN",
  );

  // Wrong run or undeclared digest denied (arbitrary paths impossible)
  await assert.rejects(
    store.readChunk({ callerPeerId: "lead", runId: "run-other", digest: meta.digest, offset: 0, maxBytes: 256 }),
    (err: any) => err?.code === "FORBIDDEN",
  );
  await assert.rejects(
    store.readChunk({ callerPeerId: "lead", runId: "run-4", digest: "0".repeat(64), offset: 0, maxBytes: 256 }),
    (err: any) => err?.code === "FORBIDDEN",
  );
});
