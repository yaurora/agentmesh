import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function sourceRevision() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const head = git("rev-parse", "--verify", "HEAD");
  return head + (git("status", "--porcelain", "--untracked-files=normal") ? "-dirty" : "");
}

// Hash a sorted inventory, not timestamps, absolute paths or npm's installation cache.
export function artifactDigest(root, excludedEntry) {
  const entries = [];
  function visit(prefix) {
    for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + item.name;
      if (path === "node_modules" || path === excludedEntry) continue;
      // Paseo retains the clone metadata in Git installations.
      if (path === ".git" && item.isDirectory()) continue;
      if (item.isDirectory()) visit(path + "/");
      else if (item.isFile()) {
        entries.push([path, createHash("sha256").update(readFileSync(join(root, path))).digest("hex")]);
      } else throw new Error("Unexpected package entry.");
    }
  }
  visit("");
  return createHash("sha256").update(JSON.stringify(entries.sort())).digest("hex");
}

const marker = "agentmesh-build ";
export function serverEntry(build) {
  return 'export { default } from "./server/agentmesh.js";\n' +
    'console.log(' + JSON.stringify(marker + JSON.stringify(build)) + ');\n';
}

export function checkBuild(candidate, installed, message) {
  if (!message?.startsWith(marker)) return { status: "unknown" };
  let build;
  try { build = JSON.parse(message.slice(marker.length)); } catch { return { status: "unknown" }; }
  if (!build || typeof build !== "object" || Object.keys(build).length !== 3 ||
      ![build.revision, build.sha256, build.version].every(value => typeof value === "string") ||
      !/^[0-9a-f]{40}(-dirty)?$/.test(build.revision) || !/^[0-9a-f]{64}$/.test(build.sha256) ||
      !/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(build.version)) return { status: "unknown" };
  // The self-referential entry is checked byte-for-byte separately from its payload.
  const matches = root => readFileSync(join(root, "index.server.ts"), "utf8") === serverEntry(build)
    && artifactDigest(root, "index.server.ts") === build.sha256;
  return { status: matches(candidate) && matches(installed) ? "match" : "mismatch", build };
}

export function verifyInstallation(candidate, home, since) {
  const query = (...args) => JSON.parse(execFileSync("paseo", [...args, "--home", home, "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 }));
  const { daemonVersion } = query("daemon", "status");
  const plugins = query("plugin", "ls", "agentmesh");
  const plugin = plugins.find(p => p.id === "agentmesh");
  if (!daemonVersion || plugin?.status !== "running") return { status: "unknown" };
  const logs = query("plugin", "logs", "agentmesh");
  const record = logs.findLast(row => Date.parse(row.timestamp) >= since && row.message.startsWith(marker));
  return { daemonVersion, ...checkBuild(candidate, plugin.path, record?.message) };
}
