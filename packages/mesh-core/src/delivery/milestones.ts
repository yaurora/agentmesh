import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { normalizeRepositoryId } from "./manifest.js";
import { z } from "zod";
import { codePath, conflicts, defaultStandard, deliveryStandard, documentPath, requirements, type RequirementTrace } from "./standard.js";

const patterns: Record<string, RegExp> = {
  brd: /\b(brd|business (requirements|goals|objectives|needs))\b/i,
  prd: /\b(prd|product requirements)\b/i, hld: /\b(hld|high level design)\b/i,
  architecture: /\barchitecture\b/i, features: /\b(features?|feature spec(ification)?s?)\b/i,
};
const standardPath = ".agents/delivery.json";
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const milestoneSource = z.strictObject({
  id: z.string().max(32), path: z.string().min(1).max(512), revision: sha, digest: sha,
  lines: z.array(z.int().positive()).max(64), evidence: sha.optional(),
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

export async function inspectMilestones(directory: string, mappings: MilestoneSource[] = [], projectRoot = directory,
  reviews: readonly { id: string; evidence: string }[] = []) {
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
  async function read(path: string) {
    const absolute = join(root, path);
    const stat = await lstat(absolute).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!stat) return;
    if (!stat.isFile() || await realpath(absolute) !== absolute) throw new Error("Unsafe evidence source.");
    if (stat.size > 2_000_000) throw new Error("Evidence scan limit exceeded.");
    return readFile(absolute, "utf8");
  }
  const config = paths.includes(standardPath) ? await read(standardPath) : undefined;
  if (paths.includes(standardPath) && config === undefined) throw new Error("Project standard deleted.");
  const custom = config !== undefined;
  const { milestones } = custom ? deliveryStandard.parse(JSON.parse(config)) : defaultStandard;
  const tests = new Set<string>();
  const bodies = new Map<string, string>();
  const code: string[] = [];
  const required = new Set(milestones.flatMap(m => m.implementation));
  const declaredTests = new Set(milestones.filter(m => m.kind === "tests").map(m => m.path));
  let total = 0;
  async function load(path: string) {
    const body = await read(path);
    if (body === undefined) return;
    total += Buffer.byteLength(body);
    if (total > 64_000_000) throw new Error("Evidence scan limit exceeded.");
    bodies.set(path, body);
    return body;
  }
  for (const path of paths) {
    if (path.length > 512 || /[\\\x00-\x1f]/.test(path) || path.split("/").some(p => !p || p === "." || p === ".." || p === ".git"))
      throw new Error("Unsafe repository path.");
    if (path.startsWith(".agents/reviews/")) continue;
    if (!documentPath.test(path)) {
      if (!codePath.test(path)) continue;
      if (declaredTests.has(path) || /(?:^|[/.\-_])(?:tests?|specs?|__tests__)(?:[/.\-_]|$)/i.test(path)) {
        if (await load(path) !== undefined) tests.add(path);
      } else code.push(path);
      continue;
    }
    const bytes = await load(path);
    if (bytes === undefined) continue;
    if (documents.length >= 2000) throw new Error("Evidence scan limit exceeded.");
    const headings = bytes.split(/\r?\n/).flatMap((line, i) => {
      const title = /^#{1,6}\s+(.+)/.exec(line)?.[1];
      return title ? [{ line: i + 1, title: title.trim().slice(0, 160) }] : [];
    });
    documents.push({ path, digest: hash(bytes), headings });
  }
  const tagged = new Set(documents.flatMap(doc => requirements(bodies.get(doc.path)!)));
  const traces = new Map<string, RequirementTrace>();
  for (const id of tagged) traces.set(id, { id, implementation: [], tests: [] });
  for (const path of code) if (tagged.size || required.has(path)) await load(path);
  for (const [path, text] of bodies) {
    if (!codePath.test(path)) continue;
    for (const id of requirements(text)) traces.get(id)?.[tests.has(path) ? "tests" : "implementation"].push(path);
  }
  const dirty = !!(await git(root, ["status", "--porcelain", "-z", "--untracked-files=all"]));
  if (revision !== await head()) throw new Error("Repository revision changed.");
  const digests = new Map([...bodies].map(([path, text]) => [path, hash(text)]));
  const items = milestones.map(m => {
    const { id, name, path: destination, kind, role, criteria, dependsOn } = m;
    const previous = kind === "document" ? mappings.find(m => m.id === id) : undefined;
    const matches: Match[] = kind === "tests" ? [...tests].filter(p => !custom || p === destination).map(path => ({ path, lines: [] })) :
      documents.flatMap(doc => {
        if (custom) return doc.path === destination ? [{ path: doc.path, lines: [] }] : [];
        const pattern = patterns[id]!;
        const lines = doc.headings.filter(h => pattern.test(h.title.replace(/[-_]/g, " "))).map(h => h.line);
        return lines.length || pattern.test(doc.path.replace(/[-_]/g, " ")) ? [{ path: doc.path, lines }] : [];
      });
    const confirmed = previous && documents.some(d => d.path === previous.path && d.digest === previous.digest);
    const sources = confirmed ? [{ path: previous.path, lines: previous.lines }] : matches;
    let state: "linked" | "review" | "present" | "missing" = "review";
    if (confirmed) state = "linked";
    else if (!previous && !matches.length) state = "missing";
    else if (!previous && (kind === "tests" || custom)) state = "present";
    const issues: string[] = [];
    if (previous && !confirmed) issues.push("Linked evidence changed or was removed");
    const text = sources.map(source => {
      const body = bodies.get(source.path)!;
      if (!source.lines.length) return body;
      const headings = documents.find(d => d.path === source.path)!.headings;
      const lines = body.split(/\r?\n/);
      return source.lines.map(line => lines.slice(line - 1, (headings.find(h => h.line > line)?.line ?? lines.length + 1) - 1).join("\n")).join("\n");
    }).join("\n");
    const links = requirements(text).flatMap(id => traces.get(id) ?? []);
    const implementation = [...new Set([...m.implementation, ...links.flatMap(r => r.implementation)])];
    const code = new Map<string, string>();
    for (const path of implementation) {
      const body = bodies.get(path);
      if (body === undefined) issues.push("Missing implementation · " + path);
      else code.set(path, body);
    }
    if (kind === "document" && sources.length) {
      if (!text.replace(/^#+.*$/gm, "").trim() || /\b(?:TBD|TODO|FIXME)\b/i.test(text)) issues.push("Incomplete content or unresolved placeholder");
      issues.push(...conflicts(text, code));
      for (const link of links) {
        if (!link.implementation.length && !m.implementation.length) issues.push(link.id + " · no linked implementation");
        if (!link.tests.length) issues.push(link.id + " · no linked tests");
      }
    }
    const evidence = hash(JSON.stringify([m, sources, [...sources.map(s => s.path), ...implementation,
      ...links.flatMap(l => l.tests)].map(p => [p, digests.get(p)])]));
    const baseline = reviews.find(r => r.id === id)?.evidence ?? (confirmed ? previous.evidence : undefined);
    if (baseline && baseline !== evidence) issues.push("Source, implementation, tests or standard changed");
    const reviewTask = { id: "review." + id, path: ".agents/reviews/" + id + "-" + revision.slice(0, 12) + ".md" };
    return { id, name, destination, reviewTask, kind, role, criteria, dependsOn, implementation, traces: links, issues, evidence,
      state, sources, previous, verdict: kind === "tests" ? "Results unknown" : "Not approved" };
  });
  for (const source of items.filter(i => i.issues.length || i.state === "missing")) {
    const affected = new Set([source.id]);
    for (const id of affected) for (const target of items) {
      if (!target.dependsOn.includes(id) || affected.has(target.id)) continue;
      affected.add(target.id);
      target.issues.push("Review dependency · " + source.name);
    }
  }
  const activeMappings = items.flatMap(i => i.previous ? [i.previous] : []);
  const fingerprint = hash(JSON.stringify([revision, repositoryId, paths, config, dirty, [...digests], activeMappings]));
  return { revision, repositoryId, documents, items, scannedAt: Date.now(), fingerprint, custom, standardPath: custom ? standardPath : undefined, dirty };
}
type Scan = Awaited<ReturnType<typeof inspectMilestones>>;

export function confirmSource(scan: Scan, id: string, path: string, lines: number[]): MilestoneSource {
  const doc = scan.documents.find(d => d.path === path);
  const item = scan.items.find(i => i.id === id && i.kind === "document");
  if (!doc || !item || lines.some(n => !doc.headings.some(h => h.line === n)))
    throw new Error("Select a current repository source and valid sections.");
  return milestoneSource.parse({ id, path, lines: [...new Set(lines)], revision: scan.revision, digest: doc.digest, evidence: item.evidence });
}

export async function checkDraft(root: string, scan: Scan, ids: string[]) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error("Select missing deliverables.");
  const fresh = await inspectMilestones(root, scan.items.flatMap(i => i.previous ? [i.previous] : []));
  if (fresh.fingerprint !== scan.fingerprint) throw new Error("Repository changed. Review the new scan.");
  if (fresh.dirty) throw new Error("Commit the inspected changes before sending work to a different checkout.");
  for (const id of ids) {
    const review = fresh.items.find(i => i.reviewTask.id === id);
    if (review && review.state !== "linked" && review.state !== "present") throw new Error("Confirm the source before requesting review.");
  }
  return destinations(root, fresh, ids);
}

export async function checkWorkerDraft(root: string, base: string, id: string, expected: string) {
  const scan = await inspectMilestones(root);
  if (scan.dirty || scan.revision !== base || (await destinations(root, scan, [id]))[0] !== expected)
    throw new Error("Draft destination or revision changed.");
}

function destinations(root: string, fresh: Scan, ids: string[]) {
  return Promise.all(ids.map(async id => {
    const review = fresh.items.find(i => i.reviewTask.id === id);
    const destination = review?.reviewTask.path ?? fresh.items.find(i => i.id === id && i.state === "missing")?.destination;
    if (!destination) throw new Error("Only missing deliverables can be drafted.");
    const parts = destination.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const existing = await lstat(join(root, ...parts.slice(0, i))).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing && (i === parts.length || !existing.isDirectory())) throw new Error("Destination already exists or is unsafe.");
    }
    return destination;
  }));
}
