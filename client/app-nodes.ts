/**
 * Process-local registry of Paseo App-connected hosts.
 * Independent of localPeerId and agentmesh-node.
 * Stores only safe PaseoNodeEntry snapshots — never URLs, passwords, or relay keys.
 */
import { useSyncExternalStore } from "react";
import {
  sanitizeClientPaseoHostName,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
} from "../shared/paseo-nodes";

interface StoredAppNode {
  readonly entry: PaseoNodeEntry;
  readonly updatedAt: number;
}

interface AppNodeStore {
  readonly entries: Map<string, StoredAppNode>;
  readonly listeners: Set<() => void>;
  snapshot: PaseoNodeEntry[];
}

const REGISTRY_KEY = Symbol.for("agentmesh.paseo.appNodes.v1");
const EMPTY: PaseoNodeEntry[] = [];

function getStore(
  target: Record<symbol, unknown> = globalThis as Record<symbol, unknown>,
): AppNodeStore | undefined {
  try {
    const existing = target[REGISTRY_KEY] as Partial<AppNodeStore> | undefined;
    if (
      existing &&
      existing.entries instanceof Map &&
      existing.listeners instanceof Set &&
      Array.isArray(existing.snapshot)
    ) {
      return existing as AppNodeStore;
    }
    const created: AppNodeStore = {
      entries: new Map<string, StoredAppNode>(),
      listeners: new Set<() => void>(),
      snapshot: EMPTY,
    };
    target[REGISTRY_KEY] = created;
    return created;
  } catch {
    return undefined;
  }
}

function cloneCapabilities(
  capabilities: PaseoNodeCapabilities | undefined,
): PaseoNodeCapabilities | undefined {
  if (!capabilities) return undefined;
  return {
    ...(capabilities.os ? { os: capabilities.os } : {}),
    ...(capabilities.arch ? { arch: capabilities.arch } : {}),
    providers: capabilities.providers.map(provider => ({
      id: provider.id,
      ready: provider.ready,
      models: [...provider.models],
      modes: [...provider.modes],
      ...(provider.defaultModel ? { defaultModel: provider.defaultModel } : {}),
    })),
    projectCount: capabilities.projectCount,
    observedAt: capabilities.observedAt,
    ...(capabilities.error ? { error: capabilities.error } : {}),
  };
}

function sanitizeEntry(hostId: string, entry: PaseoNodeEntry): PaseoNodeEntry {
  const capabilities = cloneCapabilities(entry.capabilities);
  return {
    hostId,
    serverId: entry.serverId,
    name: sanitizeClientPaseoHostName(entry.name, "Paseo host"),
    status: entry.status,
    enabled: Boolean(entry.enabled),
    linkKind: "app-only",
    ...(capabilities ? { capabilities } : {}),
  };
}

function rebuildSnapshot(store: AppNodeStore): void {
  store.snapshot = store.entries.size === 0
    ? EMPTY
    : Array.from(store.entries.values(), record => record.entry);
}

function notify(store: AppNodeStore): void {
  for (const listener of [...store.listeners]) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  const store = getStore();
  if (!store) return () => {};
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function registerAppNode(hostId: string, entry: PaseoNodeEntry): () => void {
  if (!hostId) return () => {};
  const store = getStore();
  if (!store) return () => {};
  const record: StoredAppNode = {
    entry: sanitizeEntry(hostId, entry),
    updatedAt: Date.now(),
  };
  store.entries.set(hostId, record);
  rebuildSnapshot(store);
  notify(store);
  return () => {
    if (store.entries.get(hostId) === record) {
      store.entries.delete(hostId);
      rebuildSnapshot(store);
      notify(store);
    }
  };
}

export function listAppNodes(): PaseoNodeEntry[] {
  return getStore()?.snapshot ?? EMPTY;
}

export function useAppNodes(): PaseoNodeEntry[] {
  return useSyncExternalStore(subscribe, listAppNodes, () => EMPTY);
}
