import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startNode } from "./seam.js";
import { captureCheckpoint } from "../src/tasks/checkpoint.js";

async function project(t: TestContext) {
  const { dataDir } = await startNode(t, "tcp");
  const source = join(dataDir, "repo"), target = join(dataDir, "worker");
  await mkdir(source);
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", args,
    { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } })).stdout.trim();
  await git(source, "init", "-q", "--template=");
  await writeFile(join(source, "service"), "base\n");
  await writeFile(join(source, "old"), "remove this\n");
  await writeFile(join(source, ".gitignore"), "ignored\n");
  await git(source, "add", ".");
  await git(source, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "base");
  const base = await git(source, "rev-parse", "HEAD");
  await git(source, "worktree", "add", "-q", "--detach", target, base);
  return { source, target, git, base };
}

test("a text checkpoint captures staged and unstaged work, deletions and additions without changing the index", async t => {
  const { source, git, base } = await project(t);
  await mkdir(join(source, "src"));
  await writeFile(join(source, "src", "new file"), "added\n");
  await writeFile(join(source, "service"), "edited\n");
  await git(source, "add", "service");
  await rm(join(source, "old"));
  await writeFile(join(source, "ignored"), "never export");
  const index = await git(source, "write-tree");
  const checkpoint = await captureCheckpoint(source);
  assert.equal(checkpoint.base, base);
  assert.equal(checkpoint.files.length, 3);
  assert.doesNotMatch(JSON.stringify(checkpoint), /never export/);
  assert.equal(await git(source, "write-tree"), index);
  await git(source, "add", "-A");
  assert.equal(checkpoint.tree, await git(source, "write-tree"));
  assert.deepEqual(await captureCheckpoint(source), checkpoint);
});

import { symlink } from "node:fs/promises";

test("unsafe, binary, oversize or credential-bearing work cannot be exported", async t => {
  const { source } = await project(t);
  const cases = [
    ["credential", 'const apiKey = "my-private-key";'],
    ["credential", "Authorization: Bearer fake-api-secret"],
    ["credential", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    [".env", "unidentified secret"],
    [".gitmodules", "changed"],
    ["binary", "x\0y"],
    ["huge", "a".repeat(32768)],
  ];
  for (const [file, value] of cases as [string, string][]) {
    await writeFile(join(source, file), value);
    await assert.rejects(captureCheckpoint(source), { code: "INVALID_RESPONSE" });
    await rm(join(source, file));
  }
  if (process.platform !== "win32") {
    await symlink("/etc/passwd", join(source, "secret"));
    await assert.rejects(captureCheckpoint(source), { code: "INVALID_RESPONSE" });
  }
});

import { createHash } from "node:crypto";
import { restoreCheckpoint, verifyCheckpoint, type Checkpoint } from "../src/tasks/checkpoint.js";

function signed({ version, base, tree, files }: Checkpoint) {
  const body = { version, base, tree, files };
  return { ...body, digest: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
}

test("a clean isolated worktree at the approved base restores the exact verified Git tree", async t => {
  const { source, target, git } = await project(t);
  await writeFile(join(source, "service"), "modified\n");
  await rm(join(source, "old"));
  await mkdir(join(source, "directory"));
  await writeFile(join(source, "directory", "new"), "new\n");
  const checkpoint = await captureCheckpoint(source);
  assert.deepEqual(verifyCheckpoint(JSON.parse(JSON.stringify(checkpoint))), checkpoint);
  await restoreCheckpoint(target, checkpoint);
  assert.equal(await readFile(join(target, "service"), "utf8"), "modified\n");
  assert.equal(await readFile(join(target, "directory", "new"), "utf8"), "new\n");
  await assert.rejects(readFile(join(target, "old")), { code: "ENOENT" });
  await git(target, "add", "-A");
  assert.equal(await git(target, "write-tree"), checkpoint.tree);
});

test("tamper, path escapes, changed bases and dirty destinations stop before any write", async t => {
  const { source, target } = await project(t);
  await writeFile(join(source, "service"), "update\n");
  const checkpoint = await captureCheckpoint(source);
  const edit = checkpoint.files[0]!;
  if (edit.action !== "write") assert.fail("Write required");
  for (const path of ["../escape", ".git/config", "/absolute", "parent/../../escape", "folder\\..\\escape", "x/.env"]) {
    assert.throws(() => verifyCheckpoint(signed({ ...checkpoint, files: [{ ...edit, path }] })), { code: "INVALID_RESPONSE" });
  }
  const forged = signed({ ...checkpoint, files: [{ ...edit, text: "tamper\n" }] });
  for (const invalid of [forged, { ...checkpoint, digest: "0".repeat(64) },
    signed({ ...checkpoint, base: "0".repeat(40) }), signed({ ...checkpoint, tree: "0".repeat(40) })]) {
    await assert.rejects(restoreCheckpoint(target, invalid), { code: "INVALID_RESPONSE" });
    assert.equal(await readFile(join(target, "service"), "utf8"), "base\n");
  }
  await writeFile(join(target, "other"), "local");
  await assert.rejects(restoreCheckpoint(target, checkpoint), /clean worktree/);
  assert.equal(await readFile(join(target, "other"), "utf8"), "local");
  assert.equal(await readFile(join(target, "service"), "utf8"), "base\n");
});

test("deleted symlinks cannot produce checkpoints that a replacement must refuse", { skip: process.platform === "win32" }, async t => {
  const { source, git } = await project(t);
  const link = join(source, "link");
  await symlink("service", link);
  await git(source, "add", "link");
  await git(source, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "link");
  await rm(link);
  await assert.rejects(captureCheckpoint(source), { code: "INVALID_RESPONSE" });
});
