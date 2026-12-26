import { createHash } from "node:crypto";
import { z } from "zod";
import { serverIdSchema } from "./paseo-nodes.js";

const CONTROLS_RE = /\p{Cc}/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const SCP_REMOTE_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+)$/;

function safeId(value: string): boolean {
  return !FORBIDDEN_KEYS.has(value) && !Object.hasOwn(Object.prototype, value);
}

const concreteServerIdSchema = serverIdSchema.refine(safeId, "Reserved identifier.");

export const MIN_BUNDLE_BYTES_LIMIT = 1024 * 1024;
export const DEFAULT_MAX_BUNDLE_BYTES = 209_715_200;
export const MAX_BUNDLE_BYTES_LIMIT = 2_147_483_648;
export const DEFAULT_REPO_CACHE_MAX_BYTES = 2_147_483_648;

export const repoProvisionModeSchema = z.enum(["never", "bundle", "clone", "auto"]);
export type RepoProvisionMode = z.infer<typeof repoProvisionModeSchema>;

export const repoProvisionStrategySchema = z.enum(["bundle", "bundle-incremental", "clone"]);
export type RepoProvisionStrategy = z.infer<typeof repoProvisionStrategySchema>;

export const gitRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9._/@^~-]{1,128}$/)
  .refine(
    v => !v.startsWith("-") && !v.includes("..") && !v.includes("@{"),
    "Invalid git ref.",
  );

export const repoProvisionOptionsSchema = z.strictObject({
  ref: gitRefSchema.optional(),
  registerAsProject: z.boolean().optional(),
  sourceServerId: concreteServerIdSchema.optional(),
  maxBundleBytes: z.number().int().min(MIN_BUNDLE_BYTES_LIMIT).max(MAX_BUNDLE_BYTES_LIMIT).optional(),
});
export type RepoProvisionOptions = z.infer<typeof repoProvisionOptionsSchema>;

export function validateReposRoot(
  raw: string,
): { ok: true; path: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "Repos root cannot be empty." };
  if (trimmed.length > 512) return { ok: false, reason: "Repos root exceeds 512 characters." };
  if (CONTROLS_RE.test(trimmed)) return { ok: false, reason: "Repos root contains control characters." };
  if (trimmed.startsWith("-")) return { ok: false, reason: "Repos root cannot start with '-'." };
  if (TRAVERSAL_RE.test(trimmed)) return { ok: false, reason: "Repos root cannot contain '..' path traversal." };
  return { ok: true, path: trimmed };
}

export const reposRootSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(v => validateReposRoot(v).ok, "Invalid reposRoot path.");

function stripGitSuffix(pathValue: string): string {
  return pathValue.replace(/\.git$/i, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

function sanitizeScpRemote(raw: string):
  | { ok: true; url: string; canonicalIdentity: string }
  | { ok: false; reason: string } {
  const match = SCP_REMOTE_RE.exec(raw);
  if (!match) return { ok: false, reason: "Unsupported or invalid git remote URL." };
  const [, user, host, repoPath] = match;
  if (!user || !host || !repoPath || host.startsWith("-") || TRAVERSAL_RE.test(repoPath)) {
    return { ok: false, reason: "Invalid SCP git remote URL." };
  }
  const cleanPath = stripGitSuffix(repoPath);
  if (!cleanPath) return { ok: false, reason: "Invalid SCP git remote path." };
  return {
    ok: true,
    url: `${user}@${host}:${repoPath}`,
    canonicalIdentity: `${host.toLowerCase()}/${cleanPath}`,
  };
}

function sanitizeStandardRemoteUrl(
  parsed: URL,
  allowFile: boolean,
): { ok: true; url: string; canonicalIdentity: string } | { ok: false; reason: string } {
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "file:") {
    if (!allowFile) return { ok: false, reason: "file:// git remotes are not permitted." };
    const cleanPath = stripGitSuffix(parsed.pathname);
    return {
      ok: true,
      url: `file://${parsed.pathname}`,
      canonicalIdentity: `file/${cleanPath}`,
    };
  }
  if (protocol !== "https:" && protocol !== "http:" && protocol !== "ssh:") {
    return { ok: false, reason: `Unsupported git remote protocol: ${protocol}` };
  }
  if (!parsed.hostname) return { ok: false, reason: "Git remote URL is missing a hostname." };
  const clean = new URL(parsed.toString());
  clean.password = "";
  clean.search = "";
  clean.hash = "";
  if (protocol !== "ssh:") {
    clean.username = "";
  } else if (clean.username && !/^[A-Za-z0-9._-]+$/.test(clean.username)) {
    clean.username = "";
  }
  const cleanPath = stripGitSuffix(clean.pathname);
  if (!cleanPath) return { ok: false, reason: "Git remote URL is missing a repository path." };
  return {
    ok: true,
    url: clean.toString(),
    canonicalIdentity: `${clean.hostname.toLowerCase()}/${cleanPath}`,
  };
}

/** Validate and strip embedded credentials/query strings from a Git remote URL. */
export function sanitizeGitRemoteUrl(
  raw: string,
  options?: { allowFile?: boolean },
): { ok: true; url: string; canonicalIdentity: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") return { ok: false, reason: "Remote URL must be a string." };
  if (CONTROLS_RE.test(raw)) {
    return { ok: false, reason: "Remote URL contains control characters." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return { ok: false, reason: "Remote URL is empty or too long." };
  if (/\s/.test(trimmed)) {
    return { ok: false, reason: "Remote URL contains whitespace." };
  }
  if (trimmed.startsWith("-") || /^(?:ext|fd|git)::/i.test(trimmed)) {
    return { ok: false, reason: "Remote URL uses a forbidden Git helper prefix." };
  }
  if (!trimmed.includes("://")) {
    return sanitizeScpRemote(trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Malformed git remote URL." };
  }
  return sanitizeStandardRemoteUrl(parsed, options?.allowFile === true);
}

export function sanitizeRepoSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48);
  return slug || "repo";
}

export function computeRepoKey(name: string, identity: string): string {
  const slug = sanitizeRepoSlug(name);
  const hash = createHash("sha256").update(identity.trim().toLowerCase(), "utf8").digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

export function sanitizeRepoFolderName(name: string): string {
  const segments = name.split(/[\\/]+/).filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  const cleaned = last
    .replace(/\p{Cc}/gu, "")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return "repo";
  return cleaned;
}
