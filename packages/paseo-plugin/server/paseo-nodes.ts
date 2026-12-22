import { arch, platform } from "node:os";
import { mergePaseoNodes, sanitizePaseoHostName } from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { paseoHostLimit } from "../shared/machines";
import {
  paseoNodesRpc, paseoNodeStatusSchema, paseoProviderCapabilitySchema,
  type PaseoNodeCapabilities, type PaseoNodeEntry, type PaseoProviderCapability,
} from "../shared/paseo-nodes";

const CAPABILITY_TIMEOUT_MS = 5_000;
const SERVER_ID_RE = /^[\w-][\w.-]{0,127}$/;
const PROVIDER_ID_RE = /^[\w.-]{1,64}$/;
const MODEL_ID_RE = /^[\w.:/-]{1,128}$/;
const MODE_ID_RE = /^[\w.-]{1,64}$/;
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

function sanitizeProvider(input: {
  id: string;
  ready: boolean;
  models: Array<{ id: string; isSelectable?: boolean; isDefault?: boolean }>;
  modes: Array<{ id: string }>;
}): PaseoProviderCapability | undefined {
  if (!PROVIDER_ID_RE.test(input.id)) return undefined;
  const models: string[] = [];
  const seenModels = new Set<string>();
  let defaultModel: string | undefined;
  for (const model of input.models) {
    if (model.isSelectable === false || !MODEL_ID_RE.test(model.id)) continue;
    if (!seenModels.has(model.id) && models.length < 128) {
      seenModels.add(model.id);
      models.push(model.id);
    }
    if (!defaultModel && model.isDefault === true) defaultModel = model.id;
  }
  const modes: string[] = [];
  const seenModes = new Set<string>();
  for (const mode of input.modes) {
    if (!MODE_ID_RE.test(mode.id) || seenModes.has(mode.id) || modes.length >= 32) continue;
    seenModes.add(mode.id);
    modes.push(mode.id);
  }
  const parsed = paseoProviderCapabilitySchema.safeParse({
    id: input.id,
    ready: input.ready,
    models,
    modes,
    ...(defaultModel ? { defaultModel } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

async function readProviders(api: PaseoApi, isCancelled: () => boolean = () => false): Promise<PaseoProviderCapability[]> {
  const providerApi = api.providers;
  if (!providerApi) return [];

  let snapshotFailed = false;
  if (typeof providerApi.snapshot === "function") {
    try {
      const snapshot = await providerApi.snapshot();
      const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
      const providers: PaseoProviderCapability[] = [];
      for (const entry of entries) {
        if (providers.length >= 64) break;
        const normalized = sanitizeProvider({
          id: entry.provider,
          ready: entry.enabled === true && entry.status === "ready",
          models: Array.isArray(entry.models) ? entry.models : [],
          modes: Array.isArray(entry.modes) ? entry.modes : [],
        });
        if (normalized) providers.push(normalized);
      }
      return providers;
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

async function readProjectCount(api: PaseoApi): Promise<number> {
  if (typeof api.projects?.list !== "function") return 0;
  try {
    const res = await api.projects.list();
    return Array.isArray(res?.projects) ? Math.min(10_000, Math.max(0, res.projects.length)) : 0;
  } catch {
    return 0;
  }
}

async function inspectCapabilities(paseo: PaseoApi, serverId?: string): Promise<PaseoNodeCapabilities> {
  const isSelf = serverId === undefined;
  if (!isSelf && typeof paseo.hosts.client !== "function") return unavailableCapabilities(false);

  let cancelled = false;
  let disposed = false;
  let remote: PaseoApi | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const disposeRemote = (target: PaseoApi | undefined) => {
    if (isSelf || disposed || !target || typeof target.dispose !== "function") return;
    disposed = true;
    try {
      void Promise.resolve(target.dispose()).catch(() => {});
    } catch {
      // Disposal failures must never hold or break node discovery.
    }
  };

  const work = (async (): Promise<PaseoNodeCapabilities> => {
    const target = isSelf ? paseo : await paseo.hosts.client(serverId);
    if (!isSelf) {
      remote = target;
      if (cancelled) return unavailableCapabilities(false);
    }
    const [providers, projectCount] = await Promise.all([
      readProviders(target, () => cancelled),
      readProjectCount(target),
    ]);
    return {
      ...(isSelf ? selfPlatformFields() : {}),
      providers,
      projectCount,
      observedAt: Date.now(),
    };
  })()
    .catch(() => unavailableCapabilities(isSelf))
    .finally(() => disposeRemote(remote));

  const timeout = new Promise<PaseoNodeCapabilities>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      disposeRemote(remote);
      resolve(unavailableCapabilities(isSelf));
    }, CAPABILITY_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeServerId(value: unknown): string | null {
  return typeof value === "string" && SERVER_ID_RE.test(value) ? value : null;
}

export function registerPaseoNodes(server: PluginServerContext) {
  server.handle(paseoNodesRpc, ({ includeCapabilities }, { paseo }) => readPaseoNodes(paseo, includeCapabilities));
}

export async function readPaseoNodes(paseo: PaseoApi, includeCapabilities: boolean) {
  let directory;
  try {
    directory = await paseo.hosts.list();
  } catch {
    throw new Error("Paseo host directory unavailable.");
  }

  if (!Array.isArray(directory?.hosts)) throw new Error("Paseo host directory unavailable.");
  const rawSelf = directory.self;
  const selfServerId = normalizeServerId(rawSelf?.serverId);
  const selfName = sanitizePaseoHostName(
    typeof rawSelf?.label === "string" ? rawSelf.label : null,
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
    const statusResult = paseoNodeStatusSchema.safeParse(host.status);
    const status = host.error?.code === "server_id_mismatch" || !statusResult.success ? "error" : statusResult.data;
    const enabled = host.enabled === true;
    return {
      serverId,
      ...(registrationId ? { registrationId } : {}),
      name,
      status,
      enabled,
      linkKind: "daemon-linked",
    };
  });

  const selected = mergePaseoNodes({ self: baseSelf, daemonHosts: baseDaemonHosts });
  const nodes = await Promise.all(selected.map(async (node): Promise<PaseoNodeEntry> => {
    if (!includeCapabilities) return node;
    if (node.linkKind === "self") return { ...node, capabilities: await inspectCapabilities(paseo) };
    const { serverId } = node;
    if (node.linkKind !== "daemon-linked" || !node.enabled || node.status !== "online" ||
        serverId === null || serverId === selfServerId) {
      return node;
    }
    return { ...node, capabilities: await inspectCapabilities(paseo, serverId) };
  }));

  const self = nodes[0] ?? baseSelf;
  return paseoNodesRpc.output.parse({
    observedAt: Date.now(),
    total: allHosts.length,
    self,
    nodes,
  });
}

// Service filters belong to the optional Google catalog. Do not return
// unfiltered hosts as matches or grant any execution capability here.
export async function nativeDiscovery(paseo: PaseoApi, filter: { type?: string; labels?: Record<string, string> } = {}) {
  const runtime = "paseo" as const;
  const peers: [] = [];
  if (filter.type || Object.keys(filter.labels ?? {}).length) {
    return { ready: false as const, runtime, peers, error: {
      code: "UNSUPPORTED_FILTER", message: "Paseo hosts have no Google AgentMesh service catalog. Use {} to list hosts.",
    } };
  }
  try {
    const directory = await readPaseoNodes(paseo, false);
    return { ready: true as const, runtime, peers, ...directory };
  } catch {
    return { ready: false as const, runtime, peers, error: {
      code: "PASEO_HOSTS_UNAVAILABLE", message: "Paseo host directory unavailable. Reconnect to the selected daemon and retry.",
    } };
  }
}
