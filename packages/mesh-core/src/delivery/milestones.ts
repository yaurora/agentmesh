import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { normalizeRepositoryId } from "./manifest.js";
import { z } from "zod";

const reference = [
  ["brd", "Business requirements", "docs/brd.md", /\b(brd|business (requirements|goals|objectives|needs))\b/i],
  ["prd", "Product requirements", "docs/prd.md", /\b(prd|product requirements)\b/i],
  ["hld", "High-level design", "docs/hld.md", /\b(hld|high level design)\b/i],
  ["architecture", "Architecture", "docs/architecture.md", /\barchitecture\b/i],
  ["features", "Feature specs", "docs/features.md", /\b(features?|feature spec(ification)?s?)\b/i],
  ["tests", "Automated tests", "tests/acceptance.test.ts", /\b(tests?|spec)\b/i],
] as const;

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const milestoneSource = z.strictObject({
  id: z.string().max(32), path: z.string().min(1).max(512), revision: sha, digest: sha,
  lines: z.array(z.int().positive()).max(64),
});
export type MilestoneSource = z.output<typeof milestoneSource>;
type Document = { path: string; digest: string; headings: { line: number; title: string }[] };
type Match = { path: string; lines: number[] };
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const execute = promisify(execFile);
async function git(root: string, args: string[]) {
  const { stdout } = await execute("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args], {
    cwd: root, timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
  });
  return stdout;
}

export async function inspectMilestones(directory: string, mappings: MilestoneSource[] = [], projectRoot = directory) {
  const root = await realpath(directory);
  const common = async (cwd: string) => realpath(resolve(cwd, (await git(cwd, ["rev-parse", "--git-common-dir"])).trim()));
  if (await common(root) !== await common(projectRoot) || await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim()) !== root)
    throw new Error("Workspace does not match the bound repository.");
  const head = async () => sha.parse((await git(root, ["rev-parse", "--verify", "HEAD"])).trim());
  const revision = await head();
  const origin = await git(root, ["config", "--local", "--get", "remote.origin.url"]).catch(error => {
    if (error.code !== 1) throw error;
    return "";
  });
  const repositoryId = normalizeRepositoryId(origin);
  const paths = [...new Set((await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean))].sort();
  const documents: Document[] = [];
  const tests: string[] = [];
  for (const path of paths) {
    if (path.length > 512 || /[\\\x00-\x1f]/.test(path) || path.split("/").some(p => !p || p === "." || p === ".." || p === ".git"))
      throw new Error("Unsafe repository path.");
    const doc = /\.(mdx?|rst|adoc|txt)$/i.test(path);
    const test = !doc && /(?:^|[/.\-_])(?:tests?|specs?|__tests__)(?:[/.\-_]|$)/i.test(path) && /\.(?:[cm]?[jt]sx?|go|py|rb|java|cs|rs|swift|kt|feature)$/i.test(path);
    if (!doc && !test) continue;
    const absolute = join(root, path);
    const stat = await lstat(absolute).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat) continue; // Tracked paths remain in the index after a local deletion.
    if (!stat.isFile() || await realpath(absolute) !== absolute) throw new Error("Unsafe evidence source.");
    if (test) { tests.push(path); continue; }
    if (stat.size > 2_000_000 || documents.length >= 2000) throw new Error("Evidence scan limit exceeded.");
    const bytes = await readFile(absolute);
    const headings = bytes.toString("utf8").split(/\r?\n/).flatMap((line, i) => {
      const title = /^#{1,6}\s+(.+)/.exec(line)?.[1];
      return title ? [{ line: i + 1, title: title.trim().slice(0, 160) }] : [];
    });
    documents.push({ path, digest: hash(bytes), headings });
  }
  if (revision !== await head()) throw new Error("Repository revision changed.");
  const items = reference.map(([id, name, destination, pattern]) => {
    const previous = mappings.find(m => m.id === id);
    const matches: Match[] = id === "tests" ? tests.map(path => ({ path, lines: [] })) : documents.flatMap(doc => {
      const lines = doc.headings.filter(h => pattern.test(h.title.replace(/[-_]/g, " "))).map(h => h.line);
      return lines.length || pattern.test(doc.path.replace(/[-_]/g, " ")) ? [{ path: doc.path, lines }] : [];
    });
    const confirmed = previous && documents.some(d => d.path === previous.path && d.digest === previous.digest);
    const sources = confirmed ? [{ path: previous.path, lines: previous.lines }] : matches;
    let state: "linked" | "review" | "present" | "missing" = "review";
    if (confirmed) state = "linked";
    else if (!previous && !matches.length) state = "missing";
    else if (!previous && id === "tests") state = "present";
    return { id, name, destination, state, sources, previous, verdict: id === "tests" ? "Results unknown" : "Not approved" };
  });
  return { revision, repositoryId, documents, items, scannedAt: Date.now(), fingerprint: hash(JSON.stringify([revision, repositoryId, paths, documents, mappings.slice().sort((a, b) => a.id.localeCompare(b.id))])) };
}
type Scan = Awaited<ReturnType<typeof inspectMilestones>>;

export function confirmSource(scan: Scan, id: string, path: string, lines: number[]): MilestoneSource {
  const doc = scan.documents.find(d => d.path === path);
  if (!doc || !scan.items.some(i => i.id === id && id !== "tests") || lines.some(n => !doc.headings.some(h => h.line === n)))
    throw new Error("Select a current repository source and valid sections.");
  return milestoneSource.parse({ id, path, lines: [...new Set(lines)], revision: scan.revision, digest: doc.digest });
}

export async function checkDraft(root: string, scan: Scan, ids: string[]) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error("Select missing deliverables.");
  const fresh = await inspectMilestones(root, scan.items.flatMap(i => i.previous ? [i.previous] : []));
  if (fresh.fingerprint !== scan.fingerprint) throw new Error("Repository changed. Review the new scan.");
  return destinations(root, fresh, ids);
}

export async function checkWorkerDraft(root: string, base: string, id: string, expected: string) {
  const scan = await inspectMilestones(root);
  if (scan.revision !== base || (await destinations(root, scan, [id]))[0] !== expected)
    throw new Error("Draft destination or revision changed.");
}

function destinations(root: string, fresh: Scan, ids: string[]) {
  return Promise.all(ids.map(async id => {
    const item = fresh.items.find(i => i.id === id && i.state === "missing");
    if (!item) throw new Error("Only missing deliverables can be drafted.");
    const parts = item.destination.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const existing = await lstat(join(root, ...parts.slice(0, i))).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing && (i === parts.length || !existing.isDirectory())) throw new Error("Destination already exists or is unsafe.");
    }
    return item.destination;
  }));
}
