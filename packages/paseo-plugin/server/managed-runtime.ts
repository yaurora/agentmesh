import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

// Pin both the release archive and the two executables used on subsequent offline starts.
const url = "https://github.com/google/agentmesh/releases/download/v0.4.0/agentmesh_Darwin_arm64.tar.gz";
const archiveHash = "e0f599ce0a39cba810b71718ae722f9818c27676b193576e28f33bf1962656cf";
const binaries = {
  "agentmesh-node": "42e5d1ad3405865e7d87fd4a72fd9a50a5d34a0daadb8427bc200adfc209567c",
  "agentmesh-one": "20669a4f837e9555da3142d5252c8e5e48e6eba8033c6df9e4addb9e09d38e3d",
};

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
  const present = await lstat(dir).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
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
