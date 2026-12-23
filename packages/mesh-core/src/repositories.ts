import { createHash } from "node:crypto";
import { z } from "zod";
import { serverIdSchema } from "./paseo-nodes.js";

export const repoErrorCodeSchema = z.enum([
  "INVALID_GIT_URL",
  "CONFLICTING_ORIGIN",
  "INVALID_LOCAL_PATH",
  "REPO_NOT_FOUND",
  "REPO_NODE_UNAUTHORIZED",
  "REPO_EXECUTION_UNAUTHORIZED",
  "REPO_PATH_REQUIRED",
]);
export type RepoErrorCode = z.infer<typeof repoErrorCodeSchema>;

export type GitRemoteValidation =
  | { ok: true; cloneUrl: string; repoId: string }
  | { ok: false; code: "INVALID_GIT_URL"; reason: string };

const SECRET_HINT_RE = /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})/;

function invalidRemote() {
  return { ok: false, code: "INVALID_GIT_URL", reason: "Use a credential-free HTTPS, SSH or SCP Git remote." } as const;
}

function validHost(host: string): boolean {
  return host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export const gitRepoIdSchema = z.string().min(3).max(256).refine(id => {
  if (!/^[a-z0-9.-]+\/[a-z0-9._/-]+$/.test(id) || id.startsWith("/") || id.includes("..") || id.includes("@")) {
    return false;
  }
  const [host, ...path] = id.split("/");
  return !!host && validHost(host) && path.length === 2 && path.every(part => part !== "" && part !== ".");
}, "Use a normalized host/owner/repo identifier.");

export const localOnlyRepoIdSchema = z.string().regex(/^local\/[\w-][\w.-]{0,127}$/).refine(id => !id.includes(".."));
export const repoIdSchema = z.union([gitRepoIdSchema, localOnlyRepoIdSchema]);

export function isLocalOnlyRepoId(repoId: string): boolean {
  return localOnlyRepoIdSchema.safeParse(repoId).success;
}

// Match the wire spelling first. URL parsers can silently discard credentials, controls, or dot segments.
const remoteUrl = /^(https|ssh):\/\/(?:([\w.-]+)@)?([a-z0-9.-]+)(?::([0-9]{1,5}))?\/([\w.-]+\/[\w.-]+)\/?$/i;
const scpRemote = /^(?:([\w.-]+)@)?([a-z0-9.-]{2,}):\/?([\w.-]+\/[\w.-]+)\/?$/i;

export function validateGitRemoteUrl(raw: string): GitRemoteValidation {
  if (typeof raw !== "string" || raw.length > 512 || raw.startsWith("-") || raw.includes("..") || /[\s\p{Cc}\\?#%]/u.test(raw)) {
    return invalidRemote();
  }
  const url = remoteUrl.exec(raw);
  const scp = url ? null : scpRemote.exec(raw);
  if (!url && !scp) return invalidRemote();
  const user = url ? url[2] : scp?.[1];
  if (user && user.length > 64) return invalidRemote();
  const host = url?.[3] ?? scp?.[2];
  const port = url?.[4];
  const path = url?.[5] ?? scp?.[3];
  if (!host || !path || (port && (Number(port) < 1 || Number(port) > 65535))) return invalidRemote();
  if (
    user &&
    (url?.[1]?.toLowerCase() === "https" ||
      user.startsWith("-") ||
      /^(?:token|password|oauth2|glpat-.*)$/i.test(user) ||
      SECRET_HINT_RE.test(user))
  ) {
    return invalidRemote();
  }
  const repoId = (host + "/" + path.replace(/\.git$/i, "")).toLowerCase();
  if (!gitRepoIdSchema.safeParse(repoId).success || SECRET_HINT_RE.test(repoId)) return invalidRemote();
  return { ok: true, cloneUrl: raw, repoId };
}

export function deriveCloneSlug(repoId: string): string {
  if (!gitRepoIdSchema.safeParse(repoId).success) {
    throw Object.assign(new Error("INVALID_GIT_URL"), { code: "INVALID_GIT_URL" as const });
  }
  const name = repoId.slice(repoId.lastIndexOf("/") + 1).slice(0, 80);
  return "repo-" + name + "-" + createHash("sha256").update(repoId).digest("hex").slice(0, 16);
}

const grantBaseSchema = z.strictObject({ read: z.boolean(), execute: z.boolean() });
export const repoAccessGrantSchema = grantBaseSchema.refine(g => !g.execute || g.read, "execute requires read");
export type RepoAccessGrant = z.infer<typeof repoAccessGrantSchema>;

export function applyRepoGrantChange(
  current: RepoAccessGrant | undefined,
  change: Partial<RepoAccessGrant>,
): RepoAccessGrant {
  const prior = current === undefined ? { read: false, execute: false } : repoAccessGrantSchema.parse(current);
  const update = grantBaseSchema.partial().parse(change);
  const read = update.read ?? prior.read;
  if (!read && update.execute) {
    throw Object.assign(new Error("Repository execution requires read access."), { code: "REPO_NODE_UNAUTHORIZED" as const });
  }
  return { read, execute: read && (update.execute ?? prior.execute) };
}

export const registeredRepositorySchema = z.strictObject({
  repoId: repoIdSchema,
  displayName: z.string().trim().min(1).max(80),
  gitRemoteUrl: z.string().nullable(),
  localPath: z.string().min(1).max(1024).optional(),
  targetPaths: z.record(serverIdSchema, z.string().min(1).max(1024)).default({}),
  authorizedNodes: z.record(serverIdSchema, repoAccessGrantSchema).default({}),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).refine(repo => {
  if (repo.gitRemoteUrl === null) return isLocalOnlyRepoId(repo.repoId);
  const parsed = validateGitRemoteUrl(repo.gitRemoteUrl);
  return parsed.ok && parsed.repoId === repo.repoId;
}, "Repository ID must match its validated Git remote URL.");
export type RegisteredRepository = z.infer<typeof registeredRepositorySchema>;
