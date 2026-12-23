import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { nodeTagSchema, nodeTagsRpc, serverIdSchema } from "../shared/paseo-nodes";
import { agentMeshV2Dir, readJsonStore, writeJsonStore } from "./blocks";

const routingStoreSchema = z.strictObject({
  version: z.literal(1),
  tagsByServerId: z.record(serverIdSchema, z.array(nodeTagSchema).max(12)),
});

export interface RoutingStore {
  getAllTags(): Promise<Map<string, string[]>>;
}

export function registerRouting(server: PluginServerContext, options?: { storePath?: string }): RoutingStore {
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "routing.json");
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function load(): Promise<z.output<typeof routingStoreSchema>> {
    return (await readJsonStore(storePath, routingStoreSchema)) ?? { version: 1, tagsByServerId: {} };
  }

  async function getAllTags(): Promise<Map<string, string[]>> {
    const store = await load();
    const map = new Map<string, string[]>();
    for (const [serverId, tags] of Object.entries(store.tagsByServerId)) {
      if (tags.length > 0) map.set(serverId, tags);
    }
    return map;
  }

  server.handle(nodeTagsRpc, input => serialized(async () => {
    const unique = [...new Set(input.tags)].slice(0, 12);
    const store = await load();
    if (unique.length === 0) delete store.tagsByServerId[input.serverId];
    else store.tagsByServerId[input.serverId] = unique;
    await writeJsonStore(storePath, store);
    return { serverId: input.serverId, tags: unique };
  }));

  return { getAllTags };
}
