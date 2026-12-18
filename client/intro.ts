/**
 * ADR-0009 client-side host introduction via shared Paseo app runtime registry.
 * Exchanges ONLY verified peer/server identities and host labels — never daemon passwords,
 * relay keys, bearer tokens, or pairing links.
 */

export interface AppRegistryEntry {
  readonly hostId: string;
  readonly peerId: string;
  readonly serverId?: string | undefined;
  readonly label: string;
  readonly service: string;
  readonly introduce: (peer: { peerId: string; serverId?: string | undefined; name: string; service: string }) => Promise<unknown>;
}

const REGISTRY_KEY = Symbol.for("agentmesh.paseo.appRegistry.v1");

function getRegistry(target: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): Map<string, AppRegistryEntry> | undefined {
  try {
    let map = target[REGISTRY_KEY];
    if (!(map instanceof Map)) {
      map = new Map<string, AppRegistryEntry>();
      target[REGISTRY_KEY] = map;
    }
    return map as Map<string, AppRegistryEntry>;
  } catch {
    return undefined;
  }
}

export async function registerAppHost(
  entry: AppRegistryEntry,
  target?: Record<symbol, unknown>,
): Promise<{ available: boolean; introduced: string[]; unregister: () => void }> {
  const registry = getRegistry(target);
  if (!registry) return { available: false, introduced: [], unregister: () => {} };
  registry.set(entry.hostId, entry);

  const introduced: string[] = [];
  for (const other of registry.values()) {
    if (other.hostId === entry.hostId || other.peerId === entry.peerId) continue;
    const results = await Promise.allSettled([
      entry.introduce({ peerId: other.peerId, serverId: other.serverId, name: other.label, service: other.service }),
      other.introduce({ peerId: entry.peerId, serverId: entry.serverId, name: entry.label, service: entry.service }),
    ]);
    if (results.every(r => r.status === "fulfilled")) introduced.push(other.peerId);
  }

  return {
    available: true,
    introduced,
    unregister: () => {
      if (registry.get(entry.hostId) === entry) registry.delete(entry.hostId);
    },
  };
}
