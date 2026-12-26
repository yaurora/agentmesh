import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  blockedProjectRuleSchema,
  projectBlockRpc,
  type BlockedProjectRule,
} from "../shared/repos";

export const MAX_STORE_BYTES = 1_048_576;
export const STORE_PRUNE_TARGET_BYTES = 800_000;

const blockStoreSchema = z.strictObject({
  version: z.literal(1),
  blocked: z.array(blockedProjectRuleSchema).max(256),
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

export async function writeJsonStore(
  filePath: string,
  data: unknown,
  options?: { compact?: boolean },
): Promise<void> {
  const payload = options?.compact
    ? JSON.stringify(data) + "\n"
    : JSON.stringify(data, null, 2) + "\n";
  if (Buffer.byteLength(payload, "utf8") > MAX_STORE_BYTES) {
    throw new Error("State file exceeds maximum size.");
  }
  const dir = join(filePath, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFile(tmp, payload, { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

export interface BlockStore {
  list(): Promise<BlockedProjectRule[]>;
  isBlocked(serverId: string, refs: readonly (string | undefined)[]): Promise<boolean>;
}

export function registerBlocks(server: PluginServerContext, options?: { storePath?: string }): BlockStore {
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "blocks.json");
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function load(): Promise<z.output<typeof blockStoreSchema>> {
    return (await readJsonStore(storePath, blockStoreSchema)) ?? { version: 1, blocked: [] };
  }

  async function list(): Promise<BlockedProjectRule[]> {
    return (await load()).blocked;
  }

  async function isBlocked(serverId: string, refs: readonly (string | undefined)[]): Promise<boolean> {
    const rules = (await load()).blocked;
    const keys = new Set(refs.filter((r): r is string => !!r && r.trim().length > 0).map(normalizeKey));
    return rules.some(rule => rule.serverId === serverId && keys.has(normalizeKey(rule.project)));
  }

  server.handle(projectBlockRpc, input => serialized(async () => {
    const store = await load();
    const targetKey = normalizeKey(input.project);
    const remaining = store.blocked.filter(
      rule => !(rule.serverId === input.serverId && normalizeKey(rule.project) === targetKey),
    );
    if (input.blocked) {
      remaining.push({
        serverId: input.serverId,
        project: input.project.trim(),
        blockedAt: Date.now(),
      });
    }
    store.blocked = remaining.slice(0, 256);
    await writeJsonStore(storePath, store);
    return {
      trustBoundary: "host-level-guardrail" as const,
      serverId: input.serverId,
      project: input.project.trim(),
      blocked: input.blocked,
    };
  }));

  return { list, isBlocked };
}
