import { arch, platform } from "node:os";
import {
  SERVER_ID_RE,
  analyzeMeshTopology,
  classifyRouteKind,
  mergePaseoNodes,
  sanitizePaseoHostName,
  type PaseoDirectoryLink,
  type PaseoDirectoryObservation,
  type PaseoHostErrorCode,
  type PaseoHostIssue,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
  type PaseoNodeStatus,
  type PaseoProjectSummary,
} from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { CAPABILITY_TIMEOUT_MS, snapshotProviders, sanitizeProvider } from "../shared/paseo-capabilities";
import {
  paseoHostLimit,
  paseoNodesRpc,
  paseoNodeStatusSchema,
  type PaseoProviderCapability,
} from "../shared/paseo-nodes";

const PLATFORM_RE = /^[\w.-]{1,64}$/;
const SELF_OS = PLATFORM_RE.test(platform()) ? platform() : undefined;
const SELF_ARCH = PLATFORM_RE.test(arch()) ? arch() : undefined;

function selfPlatformFields(): { os?: string; arch?: string } {
  return {
    ...(SELF_OS ? { os: SELF_OS } : {}),
    ...(SELF_ARCH ? { arch: SELF_ARCH } : {}),
  };
}

function unavailableCapabilities(isSelf: boolean): PaseoNodeCapabilities {
  return {
    ...(isSelf ? selfPlatformFields() : {}),
    providers: [],
    projectCount: 0,
    observedAt: Date.now(),
    error: "Capabilities unavailable",
  };
}

function normalizeServerId(value: unknown): string | null {
  return typeof value === "string" && SERVER_ID_RE.test(value) ? value : null;
}

function normalizeErrorCode(raw: unknown): PaseoHostErrorCode | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  if (raw === "server_id_mismatch" || raw === "duplicate_host" || raw === "authentication_failed") return raw;
  return "other";
}

function parseDirectoryLinks(rawHosts: readonly unknown[], sourceServerId?: string, issues?: PaseoHostIssue[]): PaseoDirectoryLink[] {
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
    const targetServerId = normalizeServerId(host.serverId);
    const regId = typeof host.registrationId === "string" && host.registrationId.length > 0 && host.registrationId.length <= 128
      ? host.registrationId
      : undefined;
    const fallbackId = (targetServerId ?? regId ?? "node").slice(0, 6);
    const label = sanitizePaseoHostName(typeof host.label === "string" ? host.label : null, "Paseo host " + fallbackId);
    const parsedStatus = paseoNodeStatusSchema.safeParse(host.status);
    const errorCode = normalizeErrorCode(host.error?.code);
    const mismatch = errorCode === "server_id_mismatch";
    const status: PaseoNodeStatus = mismatch || !parsedStatus.success ? "error" : parsedStatus.data;
    const routeKind = classifyRouteKind(typeof host.targetDescription === "string" ? host.targetDescription : null);
    if (errorCode && sourceServerId && issues && issues.length < 128) {
      issues.push({
        sourceServerId,
        ...(regId ? { registrationId: regId } : {}),
        targetServerId,
        label,
        errorCode,
      });
    }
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

async function readProviders(api: PaseoApi, isCancelled: () => boolean): Promise<PaseoProviderCapability[]> {
  const providerApi = api.providers;
  if (!providerApi) return [];

  let snapshotFailed = false;
  if (typeof providerApi.snapshot === "function") {
    try {
      const snapshot = await providerApi.snapshot();
      return snapshotProviders(Array.isArray(snapshot?.entries) ? snapshot.entries : []);
    } catch {
      snapshotFailed = true;
    }
  }

  if (isCancelled()) throw new Error("Timed out");
  if (typeof providerApi.listAvailable !== "function") {
    if (snapshotFailed) throw new Error("Provider snapshot unavailable.");
    return [];
  }

  const available = await providerApi.listAvailable();
  if (isCancelled()) throw new Error("Timed out");
  const rows = Array.isArray(available?.providers) ? available.providers.slice(0, 64) : [];
  const results = await Promise.all(rows.map(async row => {
    const ready = row.available === true;
    const [modelsRes, modesRes] = ready && !isCancelled()
      ? await Promise.all([
          typeof providerApi.listModels === "function"
            ? providerApi.listModels(row.provider).catch(() => ({ models: [] }))
            : Promise.resolve({ models: [] }),
          typeof providerApi.listModes === "function"
            ? providerApi.listModes(row.provider).catch(() => ({ modes: [] }))
            : Promise.resolve({ modes: [] }),
        ])
      : [{ models: [] }, { modes: [] }];
    return sanitizeProvider({
      id: row.provider,
      ready,
      models: Array.isArray(modelsRes?.models) ? modelsRes.models : [],
      modes: Array.isArray(modesRes?.modes) ? modesRes.modes : [],
    });
  }));
  return results.filter((entry): entry is PaseoProviderCapability => entry !== undefined);
}

const CONTROLS_RE = /[\x00-\x1f\x7f-\x9f]/;

async function readProjects(api: PaseoApi): Promise<{ projectCount: number; projects: PaseoProjectSummary[] }> {
  if (typeof api.projects?.list !== "function") return { projectCount: 0, projects: [] };
  try {
    const res = await api.projects.list();
    const raw = Array.isArray(res?.projects) ? res.projects : [];
    const projects: PaseoProjectSummary[] = [];
    for (const item of raw.slice(0, 200)) {
      if (!item || typeof item !== "object") continue;
      const projectId = typeof item.projectId === "string" && item.projectId.length > 0 && item.projectId.length <= 128
        ? item.projectId
        : undefined;
      const rootPath = typeof item.projectRootPath === "string" &&
        item.projectRootPath.length > 0 &&
        item.projectRootPath.length <= 1024 &&
        !CONTROLS_RE.test(item.projectRootPath)
        ? item.projectRootPath
        : undefined;
      if (!projectId || !rootPath) continue;
      const nameRaw = typeof item.projectDisplayName === "string" ? item.projectDisplayName.trim() : "";
      const name = (nameRaw && !CONTROLS_RE.test(nameRaw) ? nameRaw : projectId).slice(0, 120);
      const kind = item.projectKind === "git" || item.projectKind === "non_git" || item.projectKind === "directory"
        ? item.projectKind
        : "directory";
      projects.push({ projectId, name, rootPath, kind });
    }
    return { projectCount: Math.min(10_000, Math.max(0, raw.length)), projects };
  } catch {
    return { projectCount: 0, projects: [] };
  }
}

export async function readCapabilities(api: PaseoApi, isSelf: boolean, isCancelled: () => boolean): Promise<PaseoNodeCapabilities> {
  try {
    const [providers, projectInfo] = await Promise.all([
      readProviders(api, isCancelled),
      readProjects(api),
    ]);
    return {
      ...(isSelf ? selfPlatformFields() : {}),
      providers,
      projectCount: projectInfo.projectCount,
      projects: projectInfo.projects,
      observedAt: Date.now(),
    };
  } catch {
    return unavailableCapabilities(isSelf);
  }
}

async function inspectPeer(
  paseo: PaseoApi,
  serverId: string,
  includeCapabilities: boolean,
): Promise<{ observation?: PaseoDirectoryObservation; capabilities?: PaseoNodeCapabilities; issues?: PaseoHostIssue[] }> {
  if (typeof paseo.hosts.client !== "function") {
    return includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {};
  }

  let cancelled = false;
  let disposed = false;
  let remote: PaseoApi | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const disposeRemote = (target: PaseoApi | undefined) => {
    if (disposed || !target || typeof target.dispose !== "function") return;
    disposed = true;
    try {
      void Promise.resolve(target.dispose()).catch(() => {});
    } catch {
      // Disposal errors must never break discovery.
    }
  };

  const work = (async (): Promise<{ observation?: PaseoDirectoryObservation; capabilities?: PaseoNodeCapabilities; issues?: PaseoHostIssue[] }> => {
    const target = await paseo.hosts.client(serverId);
    remote = target;
    if (cancelled) return includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {};

    let observation: PaseoDirectoryObservation | undefined;
    const peerIssues: PaseoHostIssue[] = [];
    if (typeof target.hosts?.list === "function") {
      try {
        const remoteDir = await target.hosts.list();
        if (cancelled) return includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {};
        const verifiedId = normalizeServerId(remoteDir?.self?.serverId);
        if (verifiedId !== serverId || !Array.isArray(remoteDir?.hosts)) {
          // Identity mismatch or malformed directory fails closed: do not inspect capabilities or record links.
          return includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {};
        }
        observation = {
          sourceServerId: serverId,
          observedVia: "daemon",
          links: parseDirectoryLinks(remoteDir.hosts, serverId, peerIssues),
        };
      } catch {
        // Directory unreadable (for example missing daemon.read); leave outgoing edges unknown.
        observation = undefined;
      }
    }

    const capabilities = includeCapabilities
      ? await readCapabilities(target, false, () => cancelled)
      : undefined;
    return {
      ...(observation ? { observation } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(peerIssues.length > 0 ? { issues: peerIssues } : {}),
    };
  })()
    .catch(() => (includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {}))
    .finally(() => disposeRemote(remote));

  const timeout = new Promise<{ observation?: PaseoDirectoryObservation; capabilities?: PaseoNodeCapabilities }>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      disposeRemote(remote);
      resolve(includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {});
    }, CAPABILITY_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerPaseoNodes(server: PluginServerContext, getTags?: () => Promise<Map<string, string[]>>) {
  server.handle(paseoNodesRpc, async ({ includeCapabilities }, { paseo }) =>
    readPaseoNodes(paseo, includeCapabilities, getTags ? await getTags() : undefined));
}

export async function readPaseoNodes(
  paseo: PaseoApi,
  includeCapabilities: boolean,
  tagsByServerId?: ReadonlyMap<string, readonly string[]>,
) {
  let directory;
  try {
    directory = await paseo.hosts.list();
  } catch {
    throw new Error("Paseo host directory unavailable.");
  }

  if (!Array.isArray(directory?.hosts)) throw new Error("Paseo host directory unavailable.");
  const selfServerId = normalizeServerId(directory.self?.serverId);
  const selfName = sanitizePaseoHostName(
    typeof directory.self?.label === "string" ? directory.self.label : null,
    "This Paseo host",
  );
  const allHosts = directory.hosts;
  const rawHosts = allHosts.slice(0, paseoHostLimit);

  const baseSelf: PaseoNodeEntry = {
    serverId: selfServerId,
    name: selfName,
    status: "online",
    enabled: true,
    linkKind: "self",
  };
  const baseDaemonHosts: PaseoNodeEntry[] = rawHosts.map(host => {
    const serverId = normalizeServerId(host.serverId);
    const registrationId = typeof host.registrationId === "string" && host.registrationId.length > 0 && host.registrationId.length <= 128
      ? host.registrationId
      : undefined;
    const fallbackId = (serverId ?? registrationId ?? "node").slice(0, 6);
    const name = sanitizePaseoHostName(host.label, "Paseo host " + fallbackId);
    const parsedStatus = paseoNodeStatusSchema.safeParse(host.status);
    const errorCode = normalizeErrorCode(host.error?.code);
    const status: PaseoNodeStatus = errorCode === "server_id_mismatch" || !parsedStatus.success ? "error" : parsedStatus.data;
    const routeKind = classifyRouteKind(host.targetDescription);
    return {
      serverId,
      ...(registrationId ? { registrationId } : {}),
      name,
      status,
      enabled: host.enabled === true,
      linkKind: "daemon-linked",
      routeKind,
      ...(errorCode ? { errorCode } : {}),
    };
  });

  const issues: PaseoHostIssue[] = [];
  const observations: PaseoDirectoryObservation[] = [];
  if (selfServerId !== null) {
    observations.push({
      sourceServerId: selfServerId,
      observedVia: "daemon",
      links: parseDirectoryLinks(rawHosts, selfServerId, issues),
    });
  }

  const selectedDaemon = mergePaseoNodes({ self: baseSelf, daemonHosts: baseDaemonHosts });
  const inspectedNodes = await Promise.all(selectedDaemon.map(async (node): Promise<PaseoNodeEntry> => {
    if (node.linkKind === "self") {
      if (!includeCapabilities) return node;
      return { ...node, capabilities: await readCapabilities(paseo, true, () => false) };
    }
    const { serverId } = node;
    if (node.linkKind !== "daemon-linked" || !node.enabled || node.status !== "online" ||
        serverId === null || serverId === selfServerId) {
      return node;
    }
    const peer = await inspectPeer(paseo, serverId, includeCapabilities);
    if (peer.observation) observations.push(peer.observation);
    if (peer.issues) {
      for (const issue of peer.issues) {
        if (issues.length < 128) issues.push(issue);
      }
    }
    return peer.capabilities ? { ...node, capabilities: peer.capabilities } : node;
  }));

  const daemonIds = new Set<string>(selectedDaemon.map(n => n.serverId).filter((id): id is string => id !== null));
  const peerObservedHosts: PaseoNodeEntry[] = [];
  const seenPeerObserved = new Set<string>();
  for (const obs of observations) {
    if (obs.sourceServerId === selfServerId) continue;
    for (const link of obs.links) {
      const id = link.targetServerId;
      if (!id || daemonIds.has(id) || seenPeerObserved.has(id)) continue;
      seenPeerObserved.add(id);
      peerObservedHosts.push({
        serverId: id,
        name: link.label,
        status: link.enabled ? link.status : "disabled",
        enabled: link.enabled,
        linkKind: "peer-observed",
        routeKind: link.routeKind,
      });
    }
  }

  const mergedNodes = mergePaseoNodes({
    self: inspectedNodes[0] ?? baseSelf,
    daemonHosts: inspectedNodes.slice(1),
    peerObservedHosts,
  });
  const nodes = tagsByServerId
    ? mergedNodes.map(node => {
        const tags = node.serverId ? tagsByServerId.get(node.serverId) : undefined;
        return tags && tags.length > 0 ? { ...node, tags: [...tags] } : node;
      })
    : mergedNodes;
  const knownNodes = nodes.map(n => n.serverId).filter((id): id is string => id !== null);
  const { edges, topology } = analyzeMeshTopology({
    selfServerId,
    observations,
    knownNodes,
  });

  return paseoNodesRpc.output.parse({
    observedAt: Date.now(),
    total: allHosts.length,
    self: nodes[0] ?? baseSelf,
    nodes,
    observations,
    edges,
    topology,
    ...(issues.length > 0 ? { issues } : {}),
  });
}

export async function nativeDiscovery(
  paseo: PaseoApi,
  options?: { includeCapabilities?: boolean; tagsByServerId?: ReadonlyMap<string, readonly string[]> },
) {
  const runtime = "paseo" as const;
  try {
    const directory = await readPaseoNodes(paseo, options?.includeCapabilities === true, options?.tagsByServerId);
    return { ready: true as const, runtime, ...directory };
  } catch {
    return {
      ready: false as const,
      runtime,
      error: {
        code: "PASEO_HOSTS_UNAVAILABLE",
        message: "Paseo host directory unavailable. Reconnect to the selected daemon and retry.",
      },
    };
  }
}
