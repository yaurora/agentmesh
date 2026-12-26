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

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function recordHostIssue(
  issues: PaseoHostIssue[] | undefined,
  sourceServerId: string | undefined,
  entry: { registrationId?: string; targetServerId: string | null; label: string; errorCode?: PaseoHostErrorCode },
): void {
  if (!entry.errorCode || !sourceServerId || !issues || issues.length >= 128) return;
  issues.push({
    sourceServerId,
    ...(entry.registrationId ? { registrationId: entry.registrationId } : {}),
    targetServerId: entry.targetServerId,
    label: entry.label,
    errorCode: entry.errorCode,
  });
}

function parseDirectoryLink(
  item: unknown,
  sourceServerId: string | undefined,
  issues: PaseoHostIssue[] | undefined,
): PaseoDirectoryLink | undefined {
  if (!item || typeof item !== "object") return undefined;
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
  const regId = boundedString(host.registrationId, 128);
  const fallbackId = (targetServerId ?? regId ?? "node").slice(0, 6);
  const label = sanitizePaseoHostName(typeof host.label === "string" ? host.label : null, "Paseo host " + fallbackId);
  const parsedStatus = paseoNodeStatusSchema.safeParse(host.status);
  const errorCode = normalizeErrorCode(host.error?.code);
  const status: PaseoNodeStatus = errorCode === "server_id_mismatch" || !parsedStatus.success ? "error" : parsedStatus.data;
  const routeKind = classifyRouteKind(typeof host.targetDescription === "string" ? host.targetDescription : null);
  recordHostIssue(issues, sourceServerId, { registrationId: regId, targetServerId, label, errorCode });
  return {
    targetServerId,
    label,
    status,
    enabled: host.enabled === true,
    routeKind,
    ...(errorCode ? { errorCode } : {}),
  };
}

function parseDirectoryLinks(rawHosts: readonly unknown[], sourceServerId?: string, issues?: PaseoHostIssue[]): PaseoDirectoryLink[] {
  const links: PaseoDirectoryLink[] = [];
  for (const item of rawHosts.slice(0, paseoHostLimit)) {
    const link = parseDirectoryLink(item, sourceServerId, issues);
    if (link) links.push(link);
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

const CONTROLS_RE = /\p{Cc}/u;
const PROJECT_KINDS = new Set(["git", "non_git", "directory"]);
const WORKSPACE_KINDS = new Set(["directory", "worktree", "checkout", "local_checkout"]);
const WORKSPACE_STATUSES = new Set(["running", "needs_input", "attention", "failed", "waiting", "done"]);
const AGENT_STATUSES = new Set(["initializing", "idle", "running", "error", "closed"]);
const ATTENTION_REASONS = new Set(["finished", "error", "permission"]);

function parseProjectSummary(item: unknown): PaseoProjectSummary | undefined {
  if (!item || typeof item !== "object") return undefined;
  const row = item as Record<string, unknown>;
  const projectId = boundedString(row.projectId, 128);
  const rootPath = boundedString(row.projectRootPath, 1024);
  if (!projectId || !rootPath || CONTROLS_RE.test(rootPath)) return undefined;
  const nameRaw = typeof row.projectDisplayName === "string" ? row.projectDisplayName.trim() : "";
  const name = (nameRaw && !CONTROLS_RE.test(nameRaw) ? nameRaw : projectId).slice(0, 120);
  const kind = typeof row.projectKind === "string" && PROJECT_KINDS.has(row.projectKind)
    ? row.projectKind as PaseoProjectSummary["kind"]
    : "directory";
  return { projectId, name, rootPath, kind };
}

async function readProjects(api: PaseoApi): Promise<{ projectCount: number; projects: PaseoProjectSummary[] }> {
  if (typeof api.projects?.list !== "function") return { projectCount: 0, projects: [] };
  try {
    const res = await api.projects.list();
    const raw = Array.isArray(res?.projects) ? res.projects : [];
    const projects: PaseoProjectSummary[] = [];
    for (const item of raw.slice(0, 200)) {
      const parsed = parseProjectSummary(item);
      if (parsed) projects.push(parsed);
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

async function verifyPeerDirectory(
  target: PaseoApi,
  serverId: string,
  includeLoad: boolean,
  isCancelled: () => boolean,
): Promise<{ ok: true; observation?: PaseoDirectoryObservation; issues: PaseoHostIssue[] } | { ok: false; identityMismatch: boolean }> {
  if (typeof target.hosts?.list !== "function") {
    return includeLoad ? { ok: false, identityMismatch: false } : { ok: true, issues: [] };
  }
  try {
    const remoteDir = await target.hosts.list();
    if (isCancelled()) return { ok: false, identityMismatch: false };
    const verifiedId = normalizeServerId(remoteDir?.self?.serverId);
    if (verifiedId !== serverId || !Array.isArray(remoteDir?.hosts)) {
      // Identity mismatch or malformed directory fails closed: do not inspect capabilities or record links.
      return { ok: false, identityMismatch: verifiedId !== serverId };
    }
    const issues: PaseoHostIssue[] = [];
    const observation: PaseoDirectoryObservation = {
      sourceServerId: serverId,
      observedVia: "daemon",
      links: parseDirectoryLinks(remoteDir.hosts, serverId, issues),
    };
    return { ok: true, observation, issues };
  } catch {
    // Directory unreadable or unverified: fail closed without inspecting capabilities.
    return { ok: false, identityMismatch: false };
  }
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

    const verified = await verifyPeerDirectory(target, serverId, includeLoad, () => cancelled);
    if (!verified.ok) return failPeer(verified.identityMismatch);

    const [capabilities, load] = await Promise.all([
      includeCapabilities ? readCapabilities(target, false, () => cancelled) : Promise.resolve(undefined),
      includeLoad ? readLoadFromHandle(target, serverId, () => cancelled) : Promise.resolve(undefined),
    ]);
    return {
      ...(verified.observation ? { observation: verified.observation } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(load ? { load } : {}),
      ...(verified.issues.length > 0 ? { issues: verified.issues } : {}),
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
  const cleaned = raw.replace(/\p{Cc}+/gu, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max - 1) + "…";
}

function optionalLabel(raw: unknown, max: number): string | undefined {
  return typeof raw === "string" && raw.trim() ? safeLabel(raw, max, "") : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function parseDiffStat(raw: unknown): { additions: number; deletions: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const diff = raw as Record<string, unknown>;
  const additions = nonNegativeInt(diff.additions);
  const deletions = nonNegativeInt(diff.deletions);
  return additions !== undefined && deletions !== undefined ? { additions, deletions } : undefined;
}

function safeTimestamp(raw: unknown): string | undefined {
  return boundedString(raw, 64);
}

function pickEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>, fallback: T): T {
  return typeof value === "string" && allowed.has(value) ? value as T : fallback;
}

function sanitizeAgentSummary(entry: { agent?: Record<string, unknown> } | undefined): HostAgentSummary | null {
  const a = entry?.agent;
  const id = boundedString(a?.id, 128);
  if (!a || !id || a.archivedAt != null) return null;
  const status = pickEnum<HostAgentSummary["status"]>(a.status, AGENT_STATUSES, "idle");
  const attentionReason = typeof a.attentionReason === "string" && ATTENTION_REASONS.has(a.attentionReason)
    ? a.attentionReason as HostAgentSummary["attentionReason"]
    : undefined;
  const model = optionalLabel(a.model, 128);
  const workspaceId = boundedString(a.workspaceId, 128);
  const updatedAt = safeTimestamp(a.updatedAt);
  return {
    id,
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
  const id = boundedString(w?.id, 128);
  if (!w || !id || w.archivingAt != null || w.background === true) return null;
  const projectKind = pickEnum<HostWorkspaceSummary["projectKind"]>(w.projectKind, PROJECT_KINDS, "directory");
  const workspaceKind = pickEnum<HostWorkspaceSummary["workspaceKind"]>(w.workspaceKind, WORKSPACE_KINDS, "directory");
  const status = pickEnum<HostWorkspaceSummary["status"]>(w.status, WORKSPACE_STATUSES, "waiting");
  const branch = optionalLabel(w.branch, 120);
  const diffStat = parseDiffStat(w.diffStat);
  const updatedAt = safeTimestamp(w.updatedAt ?? w.activityAt);
  return {
    id,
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

function isInspectablePeer(node: PaseoNodeEntry, selfServerId: string | null): boolean {
  return (
    node.linkKind === "daemon-linked" &&
    node.enabled &&
    node.status === "online" &&
    node.serverId !== null &&
    node.serverId !== selfServerId
  );
}

interface ScanNodeContext {
  paseo: PaseoApi;
  selfServerId: string | null;
  includeCapabilities: boolean;
  includeLoad: boolean;
  issues: PaseoHostIssue[];
  observations: PaseoDirectoryObservation[];
  loadByServerId: Map<string, HostLoadObservation>;
  identityMismatchedServerIds: Set<string>;
}

async function inspectSelfNode(node: PaseoNodeEntry, ctx: ScanNodeContext): Promise<PaseoNodeEntry> {
  const [capabilities, selfLoad] = await Promise.all([
    ctx.includeCapabilities ? readCapabilities(ctx.paseo, true, () => false) : Promise.resolve(undefined),
    ctx.includeLoad && node.serverId !== null ? readSelfLoadBounded(ctx.paseo, node.serverId) : Promise.resolve(undefined),
  ]);
  if (selfLoad && node.serverId !== null) ctx.loadByServerId.set(node.serverId, selfLoad);
  return capabilities ? { ...node, capabilities } : node;
}

function recordPeerResult(serverId: string, peer: PeerInspectionResult, ctx: ScanNodeContext): void {
  if (peer.observation) ctx.observations.push(peer.observation);
  if (peer.issues) {
    for (const issue of peer.issues) {
      if (ctx.issues.length < 128) ctx.issues.push(issue);
    }
  }
  if (peer.load) ctx.loadByServerId.set(serverId, peer.load);
  if (peer.identityMismatch) ctx.identityMismatchedServerIds.add(serverId);
}

async function inspectDaemonNode(node: PaseoNodeEntry, ctx: ScanNodeContext): Promise<PaseoNodeEntry> {
  if (node.linkKind === "self") return inspectSelfNode(node, ctx);
  if (!isInspectablePeer(node, ctx.selfServerId)) return node;
  const serverId = node.serverId!;
  const peer = await inspectPeer(ctx.paseo, serverId, ctx.includeCapabilities, ctx.includeLoad);
  recordPeerResult(serverId, peer, ctx);
  return peer.capabilities ? { ...node, capabilities: peer.capabilities } : node;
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

  const scanCtx: ScanNodeContext = {
    paseo,
    selfServerId,
    includeCapabilities,
    includeLoad,
    issues,
    observations,
    loadByServerId,
    identityMismatchedServerIds,
  };
  const inspectedNodes = await Promise.all(selectedDaemon.map(node => inspectDaemonNode(node, scanCtx)));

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
