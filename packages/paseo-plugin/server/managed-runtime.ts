import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { url, archiveHash, binaries } from "./runtime-release";

// Only this historical build used the unversioned folder.
const legacyArchiveHash = "e0f599ce0a39cba810b71718ae722f9818c27676b193576e28f33bf1962656cf";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Private runtime verification failed.");
}

async function directory(dir: string) {
  const stat = await lstat(dir);
  check(stat.isDirectory() && stat.uid === process.geteuid!() && !(stat.mode & 0o022));
  return stat;
}

async function verifyRuntime(dir: string, signal: AbortSignal) {
  check(((await directory(dir)).mode & 0o7777) === 0o700);
  for (const [name, expected] of Object.entries(binaries)) {
    const path = join(dir, name);
    const stat = await lstat(path);
    check(stat.isFile() && stat.uid === process.geteuid!() && stat.nlink === 1 &&
      (stat.mode & 0o7777) === 0o700 && stat.size <= 96 * 1024 * 1024);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      check(opened.ino === stat.ino && opened.dev === stat.dev);
      const digest = createHash("sha256");
      for await (const chunk of file.createReadStream({ signal })) digest.update(chunk);
      check(digest.digest("hex") === expected);
    } finally { await file.close(); }
  }
}

async function download(path: string, signal: AbortSignal) {
  const out = await open(path, "wx", 0o600);
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener("abort", abort, { once: true });
  const deadline = setTimeout(abort, 120_000);
  try {
    check(!signal.aborted);
    const response = await fetch(url, { credentials: "omit", signal: request.signal });
    check(response.ok && response.body);
    const digest = createHash("sha256");
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= 96 * 1024 * 1024);
      digest.update(chunk);
      await out.writeFile(chunk);
    }
    check(digest.digest("hex") === archiveHash);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
    await out.close();
  }
}

export async function acquireRuntime(dir: string, signal: AbortSignal) {
  check(!signal.aborted);
  check(process.platform === "darwin" && process.arch === "arm64");
  const parent = dirname(dir);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await directory(parent);
  // A rollback selects its original pin. Never repair or silently replace a bad slot.
  const exists = (path: string) => lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const slot = dir + "-" + archiveHash;
  const present = await exists(slot);
  if (!present && archiveHash === legacyArchiveHash && await exists(dir)) {
    await verifyRuntime(dir, signal);
    return { nodePath: join(dir, "agentmesh-node"), onePath: join(dir, "agentmesh-one") };
  }
  dir = slot;
  if (!present) {
    const staging = await mkdtemp(join(parent, ".install-"));
    try {
      const archive = join(staging, "release.tgz");
      await download(archive, signal);
      await promisify(execFile)("/usr/bin/tar", ["-xzf", archive, ...Object.keys(binaries)], {
        cwd: staging, env: { PATH: "/usr/bin:/bin" }, timeout: 30_000, signal,
      });
      await unlink(archive);
      for (const name of Object.keys(binaries)) await chmod(join(staging, name), 0o700);
      await verifyRuntime(staging, signal);
      check(!signal.aborted);
      await rename(staging, dir);
    } finally { await rm(staging, { recursive: true, force: true }); }
  } else {
    await verifyRuntime(dir, signal);
  }
  return { nodePath: join(dir, "agentmesh-node"), onePath: join(dir, "agentmesh-one") };
}
