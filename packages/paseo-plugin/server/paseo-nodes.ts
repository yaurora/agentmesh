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

async function readProviders(api: PaseoApi): Promise<PaseoProviderCapability[]> {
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

  if (typeof providerApi.listAvailable !== "function") {
    if (snapshotFailed) throw new Error("Provider snapshot unavailable.");
    return [];
  }

  const available = await providerApi.listAvailable();
  const rows = Array.isArray(available?.providers) ? available.providers.slice(0, 64) : [];
  const results = await Promise.all(rows.map(async row => {
    const ready = row.available === true;
    const [modelsRes, modesRes] = ready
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

function withTimeout<T>(work: () => Promise<T>, ms: number, onLate?: (value: T) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const promise = work();
  const race = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("Timed out"));
    }, ms);
    timer.unref?.();
    promise.then(
      value => {
        if (timedOut) onLate?.(value);
        else resolve(value);
      },
      error => {
        if (!timedOut) reject(error);
      },
    );
  });
  return race.finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function inspectCapabilities(api: PaseoApi, isSelf: boolean): Promise<PaseoNodeCapabilities> {
  try {
    const [providers, projectCount] = await withTimeout(
      () => Promise.all([readProviders(api), readProjectCount(api)]),
      CAPABILITY_TIMEOUT_MS,
    );
    return {
      ...(isSelf ? selfPlatformFields() : {}),
      providers,
      projectCount,
      observedAt: Date.now(),
    };
  } catch {
    return unavailableCapabilities(isSelf);
  }
}

async function inspectRemoteHost(paseo: PaseoApi, serverId: string): Promise<PaseoNodeCapabilities> {
  if (typeof paseo.hosts.client !== "function") return unavailableCapabilities(false);
  let remote: PaseoApi | undefined;
  try {
    remote = await withTimeout(
      () => paseo.hosts.client(serverId),
      CAPABILITY_TIMEOUT_MS,
      late => { void late.dispose().catch(() => {}); },
    );
    return await inspectCapabilities(remote, false);
  } catch {
    return unavailableCapabilities(false);
  } finally {
    if (remote) await remote.dispose().catch(() => {});
  }
}

function normalizeServerId(value: unknown): string | null {
  return typeof value === "string" && SERVER_ID_RE.test(value) ? value : null;
}

export function registerPaseoNodes(server: PluginServerContext) {
  server.handle(paseoNodesRpc, async ({ includeCapabilities }, { paseo }) => {
    let directory;
    try {
      directory = await paseo.hosts.list();
    } catch {
      throw new Error("Paseo host directory unavailable.");
    }

    const rawSelf = directory?.self;
    const selfServerId = normalizeServerId(rawSelf?.serverId);
    const selfName = sanitizePaseoHostName(
      typeof rawSelf?.label === "string" ? rawSelf.label : null,
      "This Paseo host",
    );
    const allHosts = Array.isArray(directory?.hosts) ? directory.hosts : [];
    const rawHosts = allHosts.slice(0, paseoHostLimit);

    const [selfCapabilities, daemonHosts] = await Promise.all([
      includeCapabilities ? inspectCapabilities(paseo, true) : Promise.resolve(undefined),
      Promise.all(rawHosts.map(async (host): Promise<PaseoNodeEntry> => {
        const serverId = normalizeServerId(host.serverId);
        const registrationId = typeof host.registrationId === "string" && host.registrationId.length > 0 && host.registrationId.length <= 128
          ? host.registrationId
          : undefined;
        const fallbackId = (serverId ?? registrationId ?? "node").slice(0, 6);
        const name = sanitizePaseoHostName(host.label, "Paseo host " + fallbackId);
        const statusResult = paseoNodeStatusSchema.safeParse(host.status);
        const status = statusResult.success ? statusResult.data : "error";
        const enabled = host.enabled === true;
        const shouldInspect = includeCapabilities && enabled && status === "online" && serverId !== null && serverId !== selfServerId;
        const capabilities = shouldInspect ? await inspectRemoteHost(paseo, serverId) : undefined;
        return {
          serverId,
          ...(registrationId ? { registrationId } : {}),
          name,
          status,
          enabled,
          linkKind: "daemon-linked",
          ...(capabilities ? { capabilities } : {}),
        };
      })),
    ]);

    const self: PaseoNodeEntry = {
      serverId: selfServerId,
      name: selfName,
      status: "online",
      enabled: true,
      linkKind: "self",
      ...(selfCapabilities ? { capabilities: selfCapabilities } : {}),
    };

    const merged = mergePaseoNodes({ self, daemonHosts });
    return paseoNodesRpc.output.parse({
      observedAt: Date.now(),
      total: allHosts.length,
      self: merged[0]!,
      nodes: merged,
    });
  });
}
