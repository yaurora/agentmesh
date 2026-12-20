import { z } from "zod";
import { MeshError } from "../client/errors.js";

/**
 * Normalize a Git `origin` remote URL to `host/path` (lowercase, no credentials, no `.git` suffix).
 * Forks produce distinct repository IDs; local paths and `file:` URLs return undefined.
 */
export function normalizeRepositoryId(url?: string | null): string | undefined {
  if (!url) return undefined;
  const value = url.trim().replace(/^git\+/, "");
  if (!value) return undefined;
  let host: string;
  let path: string;
  if (/^[a-z][\w+.-]*:\/\//i.test(value)) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { return undefined; }
    if (parsed.protocol === "file:") return undefined;
    host = parsed.hostname;
    path = parsed.pathname;
  } else {
    // scp-like: [user@]host:path (reject single-letter Windows drive paths)
    const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(value);
    if (!scp) return undefined;
    host = scp[1]!;
    path = scp[2]!;
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (!host || !path || path.includes("..")) return undefined;
  return `${host}/${path}`.toLowerCase();
}

export const repositoryIdSchema = z.string().min(3).max(256).refine(
  v => /^[a-z0-9.-]+\/[a-z0-9._/-]+$/.test(v) && !v.startsWith("/") && !v.includes("..") && !v.includes("@"),
  "Use a normalized repository ID (host/owner/repo) without local paths or credentials.",
);

export const providerCapabilitySchema = z.strictObject({
  id: z.string().regex(/^[\w.-]{1,64}$/),
  ready: z.boolean(),
  models: z.array(z.string().regex(/^[\w.:/-]{1,128}$/)).max(128),
  modes: z.array(z.string().regex(/^[\w.-]{1,64}$/)).max(32),
  defaultModel: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
});

export const capabilityManifestSchema = z.strictObject({
  peerId: z.string().regex(/^[\w-]{1,128}$/),
  os: z.string().regex(/^[\w.-]{1,64}$/),
  arch: z.string().regex(/^[\w.-]{1,64}$/),
  hardware: z.array(z.string().min(1).max(64)).max(32).default([]),
  providers: z.array(providerCapabilitySchema).max(32),
  tools: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(128).default([]),
  skills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(128).default([]),
  repositories: z.array(repositoryIdSchema).max(256).default([]),
  load: z.strictObject({
    active: z.number().int().min(0).max(1024),
    max: z.number().int().min(1).max(1024),
  }),
  allowClone: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative(),
});

export type ProviderCapability = z.infer<typeof providerCapabilitySchema>;
export type CapabilityManifest = z.infer<typeof capabilityManifestSchema>;

export function manifestAgeMs(manifest: Pick<CapabilityManifest, "updatedAt">, now = Date.now()) {
  return Math.max(0, now - manifest.updatedAt);
}

export interface LocalProjectInfo {
  projectId: string;
  name: string;
  remoteUrl?: string | undefined;
}

export type RepositoryBinding =
  | { status: "bound"; projectId: string; candidates: string[] }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "missing"; clonable: boolean; candidates: [] };

export function bindRepositories(
  repositoryIds: readonly string[],
  localProjects: readonly LocalProjectInfo[],
  options: { allowClone: boolean; explicitBindings?: Readonly<Record<string, string>> | undefined },
): Map<string, RepositoryBinding> {
  const byRepo = new Map<string, string[]>();
  for (const project of localProjects) {
    const repoId = normalizeRepositoryId(project.remoteUrl);
    if (!repoId) continue;
    const list = byRepo.get(repoId) ?? [];
    list.push(project.projectId);
    byRepo.set(repoId, list);
  }
  const result = new Map<string, RepositoryBinding>();
  for (const rawId of repositoryIds) {
    const repoId = repositoryIdSchema.parse(rawId);
    const candidates = byRepo.get(repoId) ?? [];
    if (candidates.length === 1) {
      result.set(repoId, { status: "bound", projectId: candidates[0]!, candidates });
    } else if (candidates.length > 1) {
      const explicit = options.explicitBindings?.[repoId];
      if (explicit && candidates.includes(explicit)) {
        result.set(repoId, { status: "bound", projectId: explicit, candidates });
      } else {
        result.set(repoId, { status: "ambiguous", candidates });
      }
    } else {
      result.set(repoId, { status: "missing", clonable: options.allowClone, candidates: [] });
    }
  }
  return result;
}

const REVIEWED_AUTO_MODES = ["codex-auto-review", "auto-review", "claude-auto", "auto"];
const UNATTENDED_MODES = new Set(["full-access", "bypass", "yolo", "unattended", "dangerously-skip-permissions"]);

export interface LaunchModePolicy {
  modeId?: string | undefined;
  allowUnattended?: boolean | undefined;
}

export interface ResolvedLaunchMode {
  modeId: string;
  source: "member" | "reviewed-auto" | "provider-default";
}

/**
 * ADR-0010 launch-mode selection:
 * 1. Explicit member mode (unattended full-access rejected unless member explicitly sets allowUnattended: true).
 * 2. Provider's reviewed automatic mode (e.g. Codex Auto-review, Claude Auto).
 * 3. Provider's default mode.
 */
export function selectLaunchMode(
  policy: LaunchModePolicy,
  availableModes: readonly string[],
): ResolvedLaunchMode {
  const allowUnattended = policy.allowUnattended === true;
  if (policy.modeId) {
    if (UNATTENDED_MODES.has(policy.modeId) && !allowUnattended) {
      throw new MeshError(
        "SPAWN_REJECTED",
        `Unattended mode "${policy.modeId}" requires explicit member allowUnattended consent.`,
        403,
      );
    }
    if (availableModes.length && !availableModes.includes(policy.modeId)) {
      throw new MeshError("SPAWN_REJECTED", `Requested launch mode "${policy.modeId}" is unavailable on this host.`, 400);
    }
    return { modeId: policy.modeId, source: "member" };
  }
  for (const reviewed of REVIEWED_AUTO_MODES) {
    if (availableModes.includes(reviewed)) return { modeId: reviewed, source: "reviewed-auto" };
  }
  if (availableModes.includes("default")) return { modeId: "default", source: "provider-default" };
  const safe = availableModes.find(m => !UNATTENDED_MODES.has(m));
  return { modeId: safe ?? "default", source: "provider-default" };
}

/** A provider being signed in does not establish unattended capability. */
export function unattendedMode(policy: LaunchModePolicy, modes: readonly string[]) {
  if (policy.modeId && (!modes.includes(policy.modeId) || (!REVIEWED_AUTO_MODES.includes(policy.modeId) &&
      !(policy.allowUnattended && UNATTENDED_MODES.has(policy.modeId))))) return undefined;
  const mode = selectLaunchMode(policy, modes);
  return mode.source === "provider-default" ? undefined : mode;
}
