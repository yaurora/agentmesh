import { arch, platform } from "node:os";
import {
  SERVER_ID_RE,
  analyzeMeshTopology,
  classifyRouteKind,
  mergePaseoNodes,
  sanitizePaseoHostName,
  summarizeHostLoadEntries,
  unavailableHostLoad,
  type HostLoadObservation,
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
  inspectHostRpc,
  paseoHostLimit,
  paseoNodesRpc,
  paseoNodeStatusSchema,
  type HostAgentSummary,
  type HostWorkspaceSummary,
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

async function readLoadFromHandle(
  target: PaseoApi,
  serverId: string,
  isCancelled: () => boolean,
): Promise<HostLoadObservation> {
  if (typeof target.agents?.list !== "function") return unavailableHostLoad(serverId);
  try {
    const listed = await target.agents.list({});
    if (isCancelled()) return unavailableHostLoad(serverId);
    if (!listed || typeof listed !== "object" || !Array.isArray(listed.entries)) {
      return unavailableHostLoad(serverId);
    }
    return summarizeHostLoadEntries(serverId, listed.entries, listed.pageInfo?.hasMore === true);
  } catch {
    return unavailableHostLoad(serverId);
  }
}

interface PeerInspectionResult {
  observation?: PaseoDirectoryObservation;
  capabilities?: PaseoNodeCapabilities;
  issues?: PaseoHostIssue[];
  load?: HostLoadObservation;
  identityMismatch?: boolean;
}

async function inspectPeer(
  paseo: PaseoApi,
  serverId: string,
  includeCapabilities: boolean,
  includeLoad = false,
): Promise<PeerInspectionResult> {
  if (typeof paseo.hosts.client !== "function") {
    return {
      ...(includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {}),
      ...(includeLoad ? { load: unavailableHostLoad(serverId) } : {}),
    };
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

  const failPeer = (identityMismatch = false): PeerInspectionResult => ({
    ...(includeCapabilities ? { capabilities: unavailableCapabilities(false) } : {}),
    ...(includeLoad ? { load: unavailableHostLoad(serverId) } : {}),
    ...(identityMismatch ? { identityMismatch: true } : {}),
  });

  const work = (async (): Promise<PeerInspectionResult> => {
    const target = await paseo.hosts.client(serverId);
    remote = target;
    if (cancelled) return failPeer();

    let observation: PaseoDirectoryObservation | undefined;
    const peerIssues: PaseoHostIssue[] = [];
    if (typeof target.hosts?.list === "function") {
      try {
        const remoteDir = await target.hosts.list();
        if (cancelled) return failPeer();
        const verifiedId = normalizeServerId(remoteDir?.self?.serverId);
        if (verifiedId !== serverId || !Array.isArray(remoteDir?.hosts)) {
          // Identity mismatch or malformed directory fails closed: do not inspect capabilities or record links.
          return failPeer(verifiedId !== serverId);
        }
        observation = {
          sourceServerId: serverId,
          observedVia: "daemon",
          links: parseDirectoryLinks(remoteDir.hosts, serverId, peerIssues),
        };
      } catch {
        // Directory unreadable or unverified: fail closed without inspecting capabilities.
        return failPeer();
      }
    } else if (includeLoad) {
      return failPeer();
    }

    const [capabilities, load] = await Promise.all([
      includeCapabilities ? readCapabilities(target, false, () => cancelled) : Promise.resolve(undefined),
      includeLoad ? readLoadFromHandle(target, serverId, () => cancelled) : Promise.resolve(undefined),
    ]);
    return {
      ...(observation ? { observation } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(load ? { load } : {}),
      ...(peerIssues.length > 0 ? { issues: peerIssues } : {}),
    };
  })()
    .catch(() => failPeer())
    .finally(() => disposeRemote(remote));

  const timeout = new Promise<PeerInspectionResult>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      disposeRemote(remote);
      resolve(failPeer());
    }, CAPABILITY_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const AGENT_STATUS_PRIORITY: Record<HostAgentSummary["status"], number> = {
  running: 4,
  initializing: 3,
  error: 2,
  idle: 1,
  closed: 0,
};

const WORKSPACE_STATUS_PRIORITY: Record<HostWorkspaceSummary["status"], number> = {
  needs_input: 5,
  failed: 4,
  running: 3,
  attention: 2,
  waiting: 1,
  done: 0,
};

const INSPECT_LIST_LIMIT = 30;

function safeLabel(raw: unknown, max: number, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max - 1) + "…";
}

function safeTimestamp(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 64 ? raw : undefined;
}

function sanitizeAgentSummary(entry: { agent?: Record<string, unknown> } | undefined): HostAgentSummary | null {
  const a = entry?.agent;
  if (!a || typeof a.id !== "string" || !a.id || a.id.length > 128) return null;
  if (a.archivedAt != null) return null;
  const status = a.status === "initializing" || a.status === "idle" || a.status === "running" || a.status === "error" || a.status === "closed"
    ? a.status
    : "idle";
  const attentionReason = a.attentionReason === "finished" || a.attentionReason === "error" || a.attentionReason === "permission"
    ? a.attentionReason
    : undefined;
  const model = typeof a.model === "string" && a.model.trim() ? safeLabel(a.model, 128, "") : undefined;
  const workspaceId = typeof a.workspaceId === "string" && a.workspaceId.length > 0 && a.workspaceId.length <= 128
    ? a.workspaceId
    : undefined;
  const updatedAt = safeTimestamp(a.updatedAt);
  return {
    id: a.id,
    title: safeLabel(a.title, 120, "Untitled agent"),
    provider: safeLabel(a.provider, 64, "unknown"),
    ...(model ? { model } : {}),
    status,
    ...(typeof a.requiresAttention === "boolean" ? { requiresAttention: a.requiresAttention } : {}),
    ...(attentionReason ? { attentionReason } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function sanitizeWorkspaceSummary(w: Record<string, unknown> | undefined): HostWorkspaceSummary | null {
  if (!w || typeof w.id !== "string" || !w.id || w.id.length > 128) return null;
  if (w.archivingAt != null || w.background === true) return null;
  const projectKind = w.projectKind === "git" || w.projectKind === "non_git" || w.projectKind === "directory"
    ? w.projectKind
    : "directory";
  const workspaceKind = w.workspaceKind === "directory" || w.workspaceKind === "worktree" ||
    w.workspaceKind === "checkout" || w.workspaceKind === "local_checkout"
    ? w.workspaceKind
    : "directory";
  const status = w.status === "running" || w.status === "needs_input" || w.status === "attention" ||
    w.status === "failed" || w.status === "waiting" || w.status === "done"
    ? w.status
    : "waiting";
  const branch = typeof w.branch === "string" && w.branch.trim() ? safeLabel(w.branch, 120, "") : undefined;
  const rawDiff = w.diffStat && typeof w.diffStat === "object" ? w.diffStat as Record<string, unknown> : undefined;
  const diffStat = rawDiff &&
    typeof rawDiff.additions === "number" && Number.isFinite(rawDiff.additions) && rawDiff.additions >= 0 &&
    typeof rawDiff.deletions === "number" && Number.isFinite(rawDiff.deletions) && rawDiff.deletions >= 0
    ? { additions: Math.round(rawDiff.additions), deletions: Math.round(rawDiff.deletions) }
    : undefined;
  const updatedAt = safeTimestamp(w.updatedAt ?? w.activityAt);
  return {
    id: w.id,
    name: safeLabel(w.title ?? w.name, 120, "Workspace"),
    projectId: safeLabel(w.projectId, 128, "unknown"),
    projectName: safeLabel(w.projectCustomName ?? w.projectDisplayName, 120, "Project"),
    projectKind,
    workspaceKind,
    ...(branch ? { branch } : {}),
    status,
    ...(diffStat ? { diffStat } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export async function inspectHost(paseo: PaseoApi, serverId: string) {
  let directory;
  try {
    directory = await paseo.hosts.list();
  } catch {
    return {
      ok: false as const,
      serverId,
      errorCode: "NODE_OFFLINE" as const,
      reason: "Local host directory unavailable.",
    };
  }
  const selfServerId = normalizeServerId(directory?.self?.serverId);
  const isSelf = selfServerId === serverId;
  if (!isSelf) {
    const entry = Array.isArray(directory?.hosts)
      ? directory.hosts.find(host => normalizeServerId(host.serverId) === serverId && host.enabled === true && host.status === "online")
      : undefined;
    if (!entry || typeof paseo.hosts.client !== "function") {
      return {
        ok: false as const,
        serverId,
        errorCode: "NODE_OFFLINE" as const,
        reason: "Host is offline or not directly daemon-linked.",
      };
    }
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
      // Ignore disposal errors.
    }
  };

  type InspectResult = Awaited<ReturnType<typeof inspectHostImpl>>;
  async function inspectHostImpl() {
    const target = isSelf ? paseo : (remote = await paseo.hosts.client(serverId));
    if (cancelled) {
      return { ok: false as const, serverId, errorCode: "INSPECT_UNAVAILABLE" as const, reason: "Inspection timed out." };
    }
    if (!isSelf) {
      const remoteDir = await target.hosts.list();
      const verifiedId = normalizeServerId(remoteDir?.self?.serverId);
      if (verifiedId !== serverId) {
        return {
          ok: false as const,
          serverId,
          errorCode: "NODE_IDENTITY_MISMATCH" as const,
          reason: "Target host identity did not match requested server ID.",
        };
      }
    }

    const [agentRes, workspaceRes] = await Promise.all([
      (async () => {
        if (typeof target.agents?.list !== "function") {
          return { items: [] as HostAgentSummary[], total: 0, hasMore: false, unavailable: true };
        }
        try {
          const listed = await target.agents.list({});
          const parsed = (listed.entries ?? [])
            .map(entry => sanitizeAgentSummary(entry as { agent?: Record<string, unknown> }))
            .filter((item): item is HostAgentSummary => item !== null)
            .sort((a, b) => {
              const pa = (a.requiresAttention ? 10 : 0) + AGENT_STATUS_PRIORITY[a.status];
              const pb = (b.requiresAttention ? 10 : 0) + AGENT_STATUS_PRIORITY[b.status];
              if (pa !== pb) return pb - pa;
              return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
            });
          return {
            items: parsed.slice(0, INSPECT_LIST_LIMIT),
            total: parsed.length,
            hasMore: listed.pageInfo?.hasMore === true || parsed.length > INSPECT_LIST_LIMIT,
            unavailable: false,
          };
        } catch {
          return { items: [] as HostAgentSummary[], total: 0, hasMore: false, unavailable: true };
        }
      })(),
      (async () => {
        if (typeof target.workspaces?.list !== "function") {
          return { items: [] as HostWorkspaceSummary[], total: 0, hasMore: false, unavailable: true };
        }
        try {
          const listed = await target.workspaces.list({});
          const parsed = (listed.entries ?? [])
            .map(entry => sanitizeWorkspaceSummary(entry as unknown as Record<string, unknown>))
            .filter((item): item is HostWorkspaceSummary => item !== null)
            .sort((a, b) => {
              const pa = WORKSPACE_STATUS_PRIORITY[a.status];
              const pb = WORKSPACE_STATUS_PRIORITY[b.status];
              if (pa !== pb) return pb - pa;
              return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
            });
          return {
            items: parsed.slice(0, INSPECT_LIST_LIMIT),
            total: parsed.length,
            hasMore: listed.pageInfo?.hasMore === true || parsed.length > INSPECT_LIST_LIMIT,
            unavailable: false,
          };
        } catch {
          return { items: [] as HostWorkspaceSummary[], total: 0, hasMore: false, unavailable: true };
        }
      })(),
    ]);

    return inspectHostRpc.output.parse({
      ok: true as const,
      serverId,
      observedAt: Date.now(),
      agents: agentRes.items,
      agentsTotal: agentRes.total,
      agentsHasMore: agentRes.hasMore,
      ...(agentRes.unavailable ? { agentsUnavailable: true } : {}),
      workspaces: workspaceRes.items,
      workspacesTotal: workspaceRes.total,
      workspacesHasMore: workspaceRes.hasMore,
      ...(workspaceRes.unavailable ? { workspacesUnavailable: true } : {}),
    });
  }

  const work: Promise<InspectResult> = inspectHostImpl()
    .catch(() => ({
      ok: false as const,
      serverId,
      errorCode: "INSPECT_UNAVAILABLE" as const,
      reason: "Could not inspect agents and workspaces on this host.",
    }))
    .finally(() => disposeRemote(remote));

  const timeout = new Promise<InspectResult>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      disposeRemote(remote);
      resolve({
        ok: false as const,
        serverId,
        errorCode: "INSPECT_UNAVAILABLE" as const,
        reason: "Host inspection timed out.",
      });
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
  server.handle(inspectHostRpc, async ({ serverId }, { paseo }) => inspectHost(paseo, serverId));
}

/** Read only the coordinator's local host directory without fanning out to unrelated peers. */
export async function readLocalPaseoDirectory(paseo: PaseoApi): Promise<{
  self: PaseoNodeEntry;
  nodes: PaseoNodeEntry[];
  rawHosts: readonly unknown[];
  total: number;
}> {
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

  return {
    self: baseSelf,
    nodes: mergePaseoNodes({ self: baseSelf, daemonHosts: baseDaemonHosts }),
    rawHosts,
    total: allHosts.length,
  };
}

async function readSelfLoadBounded(paseo: PaseoApi, serverId: string): Promise<HostLoadObservation> {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<HostLoadObservation>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      resolve(unavailableHostLoad(serverId));
    }, CAPABILITY_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([readLoadFromHandle(paseo, serverId, () => cancelled), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function scanPaseoNodes(
  paseo: PaseoApi,
  includeCapabilities: boolean,
  includeLoad: boolean,
  tagsByServerId?: ReadonlyMap<string, readonly string[]>,
) {
  const { self: baseSelf, nodes: selectedDaemon, rawHosts, total } = await readLocalPaseoDirectory(paseo);
  const selfServerId = baseSelf.serverId;

  const issues: PaseoHostIssue[] = [];
  const observations: PaseoDirectoryObservation[] = [];
  const loadByServerId = new Map<string, HostLoadObservation>();
  const identityMismatchedServerIds = new Set<string>();

  if (selfServerId !== null) {
    observations.push({
      sourceServerId: selfServerId,
      observedVia: "daemon",
      links: parseDirectoryLinks(rawHosts, selfServerId, issues),
    });
  }

  const inspectedNodes = await Promise.all(selectedDaemon.map(async (node): Promise<PaseoNodeEntry> => {
    if (node.linkKind === "self") {
      const [capabilities, selfLoad] = await Promise.all([
        includeCapabilities ? readCapabilities(paseo, true, () => false) : Promise.resolve(undefined),
        includeLoad && node.serverId !== null ? readSelfLoadBounded(paseo, node.serverId) : Promise.resolve(undefined),
      ]);
      if (selfLoad && node.serverId !== null) loadByServerId.set(node.serverId, selfLoad);
      return capabilities ? { ...node, capabilities } : node;
    }
    const { serverId } = node;
    if (node.linkKind !== "daemon-linked" || !node.enabled || node.status !== "online" ||
        serverId === null || serverId === selfServerId) {
      return node;
    }
    const peer = await inspectPeer(paseo, serverId, includeCapabilities, includeLoad);
    if (peer.observation) observations.push(peer.observation);
    if (peer.issues) {
      for (const issue of peer.issues) {
        if (issues.length < 128) issues.push(issue);
      }
    }
    if (peer.load) loadByServerId.set(serverId, peer.load);
    if (peer.identityMismatch) identityMismatchedServerIds.add(serverId);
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

  const directory = paseoNodesRpc.output.parse({
    observedAt: Date.now(),
    total,
    self: nodes[0] ?? baseSelf,
    nodes,
    observations,
    edges,
    topology,
    ...(issues.length > 0 ? { issues } : {}),
  });
  return { directory, loadByServerId, identityMismatchedServerIds };
}

export async function readPaseoNodes(
  paseo: PaseoApi,
  includeCapabilities: boolean,
  tagsByServerId?: ReadonlyMap<string, readonly string[]>,
) {
  return (await scanPaseoNodes(paseo, includeCapabilities, false, tagsByServerId)).directory;
}

/** Collect fleet directory, capabilities, and active load using a single verified client handle per peer. */
export async function readPaseoNodesForRouting(
  paseo: PaseoApi,
  tagsByServerId?: ReadonlyMap<string, readonly string[]>,
) {
  return scanPaseoNodes(paseo, true, true, tagsByServerId);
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
