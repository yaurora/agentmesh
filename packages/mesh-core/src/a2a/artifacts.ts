import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import type { HostRuntimeAdapter } from "../adapter/host-runtime.js";
import type { MeshTaskRecord } from "../tasks/store.js";

const secret = /(?:bearer\s|password|passwd|secret|api[-_]?key|token|biscuit|authorization|credential|private[-_ ]key|#offer=|:\/\/[^\s/]+@|\b[A-Za-z\d_+/=-]{40,})/i;
function safeArtifactPath(path: string) {
  return !!path && !secret.test(path) &&
    !/(?:^|\/)\.|\.(?:pem|key|crt|p12|env|pfx|keystore)$|id_(?:rsa|ed25519)|bridge\.token|[\x00-\x1f\x7f\ufffd]/i.test(path);
}

// Even literal Git pathspecs include descendants when a file becomes a directory.
// Consider all names, including hidden and binary files, before selecting leaves.
export function artifactFiles(entries: string[]) {
  const parents = new Set<string>();
  const files = entries.flatMap(entry => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Invalid Git change summary.");
    const path = match[3]!;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) parents.add(path.slice(0, i));
    if (match[1] === "-" || match[2] === "-" || !safeArtifactPath(path)) return [];
    return [{ path, added: Number(match[1]), deleted: Number(match[2]) }];
  });
  return files.filter(file => !parents.has(file.path));
}

export function safeText(input: string, limit = 8192) {
  return boundedText(input, limit).text;
}

export function boundedText(input: string, limit: number) {
  const clean = /-----BEGIN .*PRIVATE KEY-----/.test(input) ? "[redacted]" :
    input.split("\n").map(line => secret.test(line) ? "[redacted]" : line).join("\n");
  const bytes = Buffer.from(clean);
  const text = bytes.subarray(0, limit).toString().replace(/\ufffd$/, "");
  return { text, redacted: clean !== input, truncated: bytes.length > limit };
}

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)("git", ["--literal-pathspecs", ...args], {
    cwd, maxBuffer: 1_048_576, timeout: 5000, windowsHide: true,
  });
  return stdout.trimEnd();
}

export async function gitArtifact(host: HostRuntimeAdapter, row: MeshTaskRecord) {
  if (!row.localWorkspaceId) return;
  const { projectId } = row;
  const project = (await host.listProjects()).find(p => p.projectId === projectId);
  const workspace = (await host.listWorkspaces({ projectId })).find(w =>
    w.projectId === projectId && w.workspaceId === row.localWorkspaceId);
  if (!project || !workspace) return;
  const cwd = await realpath(workspace.cwd);
  // Linked worktrees may be outside the checkout. Only accept the same Git repository.
  const common = async (path: string) => realpath(await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (await common(cwd) !== await common(project.rootPath)) return;
  const [headSha, branch, raw] = await Promise.all([
    git(cwd, "rev-parse", "HEAD"), git(cwd, "branch", "--show-current"),
    git(cwd, "diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", "HEAD", "--", "."),
  ]);
  const stats = { files: 0, additions: 0, deletions: 0 };
  const paths: string[] = [];
  for (const { path, added, deleted } of artifactFiles(raw.split("\0").filter(Boolean))) {
    stats.files++;
    stats.additions += added;
    stats.deletions += deleted;
    if (paths.length < 100) paths.push(path);
  }
  const patch = paths.length ? await git(cwd, "diff", "--relative", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--unified=0", "HEAD", "--", ...paths) : "";
  const result = boundedText(patch, 32768);
  return { headSha, branch: safeText(branch), stats, patch: result.text, truncated: stats.files > paths.length || result.truncated };
}
