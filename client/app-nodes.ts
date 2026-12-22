import { getPaseoClient, useHosts } from "@getpaseo/plugin/client";
import { CAPABILITY_TIMEOUT_MS, snapshotProviders } from "../shared/paseo-capabilities";
import {
  paseoNodeEntrySchema,
  sanitizeClientPaseoHostName,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
} from "../shared/paseo-nodes";

// The picker renders one installation at a time. Subscribe to Paseo's App directory
// instead of inferring connected hosts from the lifetime of other plugin screens.
export function useAppNodes(): PaseoNodeEntry[] {
  const nodes: PaseoNodeEntry[] = [];
  for (const { serverId, label, status } of useHosts()) {
    const node = paseoNodeEntrySchema.safeParse({
      serverId,
      hostId: serverId,
      name: sanitizeClientPaseoHostName(label, "Paseo host"),
      status: status === "idle" ? "offline" : status,
      enabled: status === "online",
      linkKind: "app-only",
    });
    if (node.success) nodes.push(node.data);
  }
  return nodes;
}

export async function readAppCapabilities(serverId: string, signal: AbortSignal): Promise<PaseoNodeCapabilities> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error("Capabilities unavailable"));
    }, CAPABILITY_TIMEOUT_MS);
  });
  async function inspect() {
    // This handle is shared within the installation. Paseo owns its lifetime.
    const api = getPaseoClient(serverId);
    const directory = await api.hosts.list();
    if (expired || signal.aborted || directory.self?.serverId !== serverId) {
      throw new Error("Unverified Paseo host");
    }
    const [snapshot, projects] = await Promise.all([api.providers.snapshot(), api.projects.list()]);
    return {
      providers: snapshotProviders(snapshot.entries),
      projectCount: Math.min(10_000, projects.projects.length),
      observedAt: Date.now(),
    };
  }
  try {
    return await Promise.race([inspect(), timeout]);
  } catch {
    // Connection errors can include transport addresses. Keep them out of the query cache.
    throw new Error("Capabilities unavailable");
  } finally {
    clearTimeout(timer);
  }
}
