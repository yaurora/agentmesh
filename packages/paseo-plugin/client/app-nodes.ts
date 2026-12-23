import { getPaseoClient, useHosts } from "@getpaseo/plugin/client";
import { CAPABILITY_TIMEOUT_MS, snapshotProviders } from "../shared/paseo-capabilities";
import {
  SERVER_ID_RE,
  classifyClientRouteKind,
  paseoHostLimit,
  paseoNodeEntrySchema,
  paseoNodeStatusSchema,
  sanitizeClientPaseoHostName,
  type PaseoDirectoryLink,
  type PaseoDirectoryObservation,
  type PaseoHostErrorCode,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
  type PaseoNodeStatus,
} from "../shared/paseo-nodes";

export interface AppHostSnapshot {
  capabilities: PaseoNodeCapabilities;
  observation: PaseoDirectoryObservation;
}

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

function normalizeAppErrorCode(raw: unknown): PaseoHostErrorCode | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  if (raw === "server_id_mismatch" || raw === "duplicate_host" || raw === "authentication_failed") return raw;
  return "other";
}

function parseAppDirectoryLinks(rawHosts: readonly unknown[]): PaseoDirectoryLink[] {
  const links: PaseoDirectoryLink[] = [];
  for (const item of rawHosts.slice(0, paseoHostLimit)) {
    if (!item || typeof item !== "object") continue;
    const host = item as {
      serverId?: unknown;
      registrationId?: unknown;
      label?: unknown;
      status?: unknown;
      enabled?: unknown;
      targetDescription?: unknown;
      error?: { code?: unknown } | null;
    };
    const targetServerId = typeof host.serverId === "string" && SERVER_ID_RE.test(host.serverId) ? host.serverId : null;
    const regId = typeof host.registrationId === "string" ? host.registrationId : undefined;
    const fallbackId = (targetServerId ?? regId ?? "node").slice(0, 6);
    const label = sanitizeClientPaseoHostName(typeof host.label === "string" ? host.label : null, "Paseo host " + fallbackId);
    const parsedStatus = paseoNodeStatusSchema.safeParse(host.status);
    const errorCode = normalizeAppErrorCode(host.error?.code);
    const mismatch = errorCode === "server_id_mismatch";
    const status: PaseoNodeStatus = mismatch || !parsedStatus.success ? "error" : parsedStatus.data;
    const routeKind = classifyClientRouteKind(typeof host.targetDescription === "string" ? host.targetDescription : null);
    links.push({
      targetServerId,
      label,
      status,
      enabled: host.enabled === true,
      routeKind,
      ...(errorCode ? { errorCode } : {}),
    });
  }
  return links;
}

export async function readAppHostSnapshot(serverId: string, signal: AbortSignal): Promise<AppHostSnapshot> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error("Capabilities unavailable"));
    }, CAPABILITY_TIMEOUT_MS);
  });

  async function inspect(): Promise<AppHostSnapshot> {
    // Shared installation handle owned by Paseo; never dispose it here.
    const api = getPaseoClient(serverId);
    const directory = await api.hosts.list();
    if (expired || signal.aborted || directory.self?.serverId !== serverId || !Array.isArray(directory.hosts)) {
      throw new Error("Unverified Paseo host");
    }
    const observation: PaseoDirectoryObservation = {
      sourceServerId: serverId,
      observedVia: "app",
      links: parseAppDirectoryLinks(directory.hosts),
    };
    let capabilities: PaseoNodeCapabilities;
    try {
      const [snapshot, projectsRes] = await Promise.all([api.providers.snapshot(), api.projects.list()]);
      const rawProjects = Array.isArray(projectsRes?.projects) ? projectsRes.projects : [];
      const projects = rawProjects.slice(0, 200).flatMap(item => {
        if (!item || typeof item !== "object" || !item.projectId || !item.projectRootPath) return [];
        const kind = item.projectKind === "git" || item.projectKind === "non_git" || item.projectKind === "directory"
          ? item.projectKind
          : "directory";
        return [{
          projectId: item.projectId,
          name: (item.projectDisplayName || item.projectId).slice(0, 120),
          rootPath: item.projectRootPath.slice(0, 1024),
          kind,
        }];
      });
      capabilities = {
        providers: snapshotProviders(snapshot.entries),
        projectCount: Math.min(10_000, rawProjects.length),
        projects,
        observedAt: Date.now(),
      };
    } catch {
      capabilities = {
        providers: [],
        projectCount: 0,
        observedAt: Date.now(),
        error: "Capabilities unavailable",
      };
    }
    return { capabilities, observation };
  }

  try {
    return await Promise.race([inspect(), timeout]);
  } catch {
    throw new Error("Capabilities unavailable");
  } finally {
    clearTimeout(timer);
  }
}
