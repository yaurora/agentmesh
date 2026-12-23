import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  applyRepoGrantChange,
  registeredRepositorySchema,
  validateGitRemoteUrl,
  type RegisteredRepository,
  type RepoAccessGrant,
} from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  repoGrantRpc,
  repoRegisterRpc,
  repoRemoveRpc,
  reposListRpc,
  type RegisteredRepoView,
} from "../shared/repos";

const execFileAsync = promisify(execFile);
const MAX_STORE_BYTES = 1_048_576;
const CONTROLS_RE = /[\x00-\x1f\x7f-\x9f]/;

const repoStoreSchema = z.strictObject({
  version: z.literal(1),
  repos: z.record(z.string(), registeredRepositorySchema),
});

// Separate directory so legacy ~/.paseo/plugins/agentmesh/ files are never read, migrated, or deleted.
export function agentMeshV2Dir(): string {
  return join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugins", "agentmesh-v2");
}

export async function readJsonStore<T>(filePath: string, schema: z.ZodType<T>): Promise<T | undefined> {
  let raw: string;
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_STORE_BYTES) throw new Error("Invalid state file.");
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return schema.parse(JSON.parse(raw));
}

export async function writeJsonStore(filePath: string, data: unknown): Promise<void> {
  const dir = join(filePath, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function inspectGitOrigin(localPath: string): Promise<string | undefined> {
  const devNull = process.platform === "win32" ? "NUL" : "/dev/null";
  try {
    const { stdout } = await execFileAsync("git", ["-C", localPath, "remote", "get-url", "origin"], {
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: devNull,
      },
    });
    const url = stdout.trim();
    return url || undefined;
  } catch {
    return undefined;
  }
}

function toView(repo: RegisteredRepository): RegisteredRepoView {
  return {
    repoId: repo.repoId,
    displayName: repo.displayName,
    gitRemoteUrl: repo.gitRemoteUrl,
    ...(repo.localPath ? { localPath: repo.localPath } : {}),
    targetPaths: repo.targetPaths,
    authorizedNodes: repo.authorizedNodes,
    updatedAt: repo.updatedAt,
  };
}

export interface RepoRegistry {
  list(): Promise<RegisteredRepository[]>;
  get(repoId: string): Promise<RegisteredRepository | undefined>;
  getGrant(repoId: string, serverId: string): Promise<RepoAccessGrant>;
}

export function registerRepos(server: PluginServerContext, options?: {
  storePath?: string;
  inspectOrigin?: (localPath: string) => Promise<string | undefined>;
}): RepoRegistry {
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "repo-registry.json");
  const inspectOrigin = options?.inspectOrigin ?? inspectGitOrigin;
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function load(): Promise<z.output<typeof repoStoreSchema>> {
    return (await readJsonStore(storePath, repoStoreSchema)) ?? { version: 1, repos: {} };
  }

  async function list(): Promise<RegisteredRepository[]> {
    const store = await load();
    return Object.values(store.repos).sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  async function get(repoId: string): Promise<RegisteredRepository | undefined> {
    const store = await load();
    return Object.hasOwn(store.repos, repoId) ? store.repos[repoId] : undefined;
  }

  async function getGrant(repoId: string, serverId: string): Promise<RepoAccessGrant> {
    const repo = await get(repoId);
    if (!repo) return { read: false, execute: false };
    return Object.hasOwn(repo.authorizedNodes, serverId)
      ? repo.authorizedNodes[serverId]!
      : { read: false, execute: false };
  }

  server.handle(reposListRpc, async () => ({
    trustBoundary: "host-level-guardrail" as const,
    repos: (await list()).map(toView),
  }));

  server.handle(repoRegisterRpc, input => serialized(async () => {
    let localPath: string | undefined;
    let existingOrigin: string | undefined;
    if (input.localPath !== undefined) {
      if (!isAbsolute(input.localPath) || CONTROLS_RE.test(input.localPath)) {
        return { ok: false as const, errorCode: "INVALID_LOCAL_PATH" as const, reason: "Provide an existing absolute directory path." };
      }
      try {
        const stat = await lstat(input.localPath);
        if (!stat.isDirectory()) throw new Error("Not a directory");
      } catch {
        return { ok: false as const, errorCode: "INVALID_LOCAL_PATH" as const, reason: "Directory does not exist or is unreadable." };
      }
      localPath = input.localPath;
      existingOrigin = await inspectOrigin(localPath);
    }

    let gitRemoteUrl: string | null = null;
    let repoId: string;
    const requestedRemote = input.gitRemoteUrl ?? null;

    if (requestedRemote !== null) {
      const validated = validateGitRemoteUrl(requestedRemote);
      if (!validated.ok) return { ok: false as const, errorCode: "INVALID_GIT_URL" as const, reason: validated.reason };
      if (existingOrigin !== undefined) {
        const originCheck = validateGitRemoteUrl(existingOrigin);
        if (!originCheck.ok || originCheck.repoId !== validated.repoId) {
          return { ok: false as const, errorCode: "CONFLICTING_ORIGIN" as const, reason: "Directory origin does not match the provided remote URL." };
        }
      }
      gitRemoteUrl = validated.cloneUrl;
      repoId = validated.repoId;
    } else if (existingOrigin !== undefined) {
      const originCheck = validateGitRemoteUrl(existingOrigin);
      if (!originCheck.ok) return { ok: false as const, errorCode: "INVALID_GIT_URL" as const, reason: originCheck.reason };
      gitRemoteUrl = originCheck.cloneUrl;
      repoId = originCheck.repoId;
    } else {
      const slug = (input.localSlug ?? input.displayName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")).slice(0, 80) || "repo";
      repoId = `local/${slug}`;
    }

    const store = await load();
    const prior = Object.hasOwn(store.repos, repoId) ? store.repos[repoId] : undefined;
    const now = Date.now();
    const record = registeredRepositorySchema.parse({
      repoId,
      displayName: input.displayName,
      gitRemoteUrl,
      ...(localPath ? { localPath } : prior?.localPath ? { localPath: prior.localPath } : {}),
      targetPaths: prior?.targetPaths ?? {},
      authorizedNodes: prior?.authorizedNodes ?? {},
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    });
    store.repos[repoId] = record;
    await writeJsonStore(storePath, store);
    return { ok: true as const, repo: toView(record) };
  }));

  server.handle(repoGrantRpc, input => serialized(async () => {
    const store = await load();
    const repo = Object.hasOwn(store.repos, input.repoId) ? store.repos[input.repoId] : undefined;
    if (!repo) return { ok: false as const, errorCode: "REPO_NOT_FOUND" as const, reason: "Register this repository first." };

    let nextGrant: RepoAccessGrant;
    try {
      const current = Object.hasOwn(repo.authorizedNodes, input.serverId) ? repo.authorizedNodes[input.serverId] : undefined;
      nextGrant = applyRepoGrantChange(current, {
        ...(input.read !== undefined ? { read: input.read } : {}),
        ...(input.execute !== undefined ? { execute: input.execute } : {}),
      });
    } catch {
      return { ok: false as const, errorCode: "REPO_NODE_UNAUTHORIZED" as const, reason: "Execute requires read permission." };
    }

    const targetPaths = { ...repo.targetPaths };
    if (input.targetPath === null) {
      delete targetPaths[input.serverId];
    } else if (input.targetPath !== undefined) {
      if (CONTROLS_RE.test(input.targetPath)) {
        return { ok: false as const, errorCode: "INVALID_LOCAL_PATH" as const, reason: "Target path contains invalid characters." };
      }
      targetPaths[input.serverId] = input.targetPath;
    }

    const updated = registeredRepositorySchema.parse({
      ...repo,
      targetPaths,
      authorizedNodes: { ...repo.authorizedNodes, [input.serverId]: nextGrant },
      updatedAt: Date.now(),
    });
    store.repos[input.repoId] = updated;
    await writeJsonStore(storePath, store);
    return { ok: true as const, repo: toView(updated) };
  }));

  server.handle(repoRemoveRpc, input => serialized(async () => {
    const store = await load();
    if (!Object.hasOwn(store.repos, input.repoId)) return { removed: false };
    delete store.repos[input.repoId];
    await writeJsonStore(storePath, store);
    return { removed: true };
  }));

  return { list, get, getGrant };
}
