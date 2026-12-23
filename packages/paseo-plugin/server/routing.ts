import { join } from "node:path";
import {
  DEFAULT_ROUTING_POLICY_DEFAULTS,
  SERVER_ID_RE,
  normalizeRoutingPolicyStore,
  planRoute,
  routingPolicyStoreAnySchema,
  type HostLoadObservation,
  type HostRole,
  type HostRoutingPolicy,
  type PaseoNodeEntry,
  type RoutingPolicyStoreV2,
} from "@agentmesh/core";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { CAPABILITY_TIMEOUT_MS } from "../shared/paseo-capabilities";
import { nodeTagsRpc } from "../shared/paseo-nodes";
import {
  planRouteRpc,
  routingPolicyRpc,
  type HostRoutingPatch,
  type RoutePlanInput,
  type RoutePlanOutput,
} from "../shared/routing";
import { agentMeshV2Dir, readJsonStore, writeJsonStore, type BlockStore } from "./blocks";
import { readPaseoNodes } from "./paseo-nodes";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function isSafeKey(value: string): boolean {
  return !FORBIDDEN_KEYS.has(value) && !Object.hasOwn(Object.prototype, value);
}

function isEmptyHostPolicy(cfg: HostRoutingPolicy): boolean {
  return cfg.role === undefined &&
    cfg.os === undefined &&
    cfg.arch === undefined &&
    cfg.maxConcurrent === undefined &&
    cfg.drain === undefined &&
    (!cfg.tags || cfg.tags.length === 0);
}

function applyHostPatch(existing: HostRoutingPolicy | undefined, patch: HostRoutingPatch): HostRoutingPolicy {
  const next: HostRoutingPolicy = { ...(existing ?? {}) };
  if (patch.role !== undefined) {
    if (patch.role === null) delete next.role;
    else next.role = patch.role;
  }
  if (patch.os !== undefined) {
    if (patch.os === null) delete next.os;
    else next.os = patch.os;
  }
  if (patch.arch !== undefined) {
    if (patch.arch === null) delete next.arch;
    else next.arch = patch.arch;
  }
  if (patch.maxConcurrent !== undefined) {
    if (patch.maxConcurrent === null) delete next.maxConcurrent;
    else next.maxConcurrent = patch.maxConcurrent;
  }
  if (patch.drain !== undefined) {
    if (patch.drain === null) delete next.drain;
    else next.drain = patch.drain;
  }
  if (patch.tags !== undefined) {
    const unique = [...new Set(patch.tags)].slice(0, 12);
    if (unique.length === 0) delete next.tags;
    else next.tags = unique;
  }
  return next;
}

function summarizeLoadFromEntries(
  serverId: string,
  entries: readonly unknown[],
  hasMore: boolean,
): HostLoadObservation {
  let activeCount = 0;
  let runningCount = 0;
  let waitingPermissionCount = 0;
  for (const raw of entries) {
    const agent = (raw as { agent?: Record<string, unknown> } | undefined)?.agent;
    if (!agent || typeof agent.id !== "string" || !agent.id || agent.archivedAt != null) continue;
    const isRunning = agent.status === "running" || agent.status === "initializing";
    const isWaitingPermission = agent.attentionReason === "permission";
    if (isRunning) runningCount++;
    if (isWaitingPermission) waitingPermissionCount++;
    if (isRunning || isWaitingPermission) activeCount++;
  }
  return {
    serverId,
    activeCount,
    runningCount,
    waitingPermissionCount,
    hasMore,
    unavailable: false,
  };
}

function unavailableLoad(serverId: string): HostLoadObservation {
  return {
    serverId,
    activeCount: 0,
    runningCount: 0,
    waitingPermissionCount: 0,
    hasMore: false,
    unavailable: true,
  };
}

export function getEffectiveHostCapacity(
  policy: RoutingPolicyStoreV2,
  serverId: string,
  isSelf: boolean,
): { effectiveRole: HostRole; maxConcurrent: number; drain: boolean } {
  const defaults = { ...DEFAULT_ROUTING_POLICY_DEFAULTS, ...policy.defaults };
  const hostPolicy = Object.hasOwn(policy.hostsByServerId, serverId)
    ? policy.hostsByServerId[serverId]
    : undefined;
  const effectiveRole: HostRole = hostPolicy?.role ?? (isSelf ? "coordinator" : "worker");
  const maxConcurrent = hostPolicy?.maxConcurrent ?? (
    effectiveRole === "reserved"
      ? 0
      : effectiveRole === "coordinator"
        ? defaults.coordinatorMaxConcurrent
        : defaults.workerMaxConcurrent
  );
  return { effectiveRole, maxConcurrent, drain: hostPolicy?.drain === true };
}

/** Read live active agent load on an already-verified handle with fail-closed timeout & hasMore reporting. */
export async function readHostLoadFromHandle(
  target: PaseoApi,
  serverId: string,
  timeoutMs = CAPABILITY_TIMEOUT_MS,
): Promise<HostLoadObservation> {
  if (typeof target.agents?.list !== "function") return unavailableLoad(serverId);
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = (async (): Promise<HostLoadObservation> => {
    const listed = await target.agents.list({});
    if (cancelled) return unavailableLoad(serverId);
    if (!listed || typeof listed !== "object" || !Array.isArray(listed.entries)) {
      return unavailableLoad(serverId);
    }
    const hasMore = listed.pageInfo?.hasMore === true;
    return summarizeLoadFromEntries(serverId, listed.entries, hasMore);
  })().catch(() => unavailableLoad(serverId));

  const timeout = new Promise<HostLoadObservation>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      resolve(unavailableLoad(serverId));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function disposeSafe(target: PaseoApi | undefined) {
  if (!target || typeof target.dispose !== "function") return;
  try {
    void Promise.resolve(target.dispose()).catch(() => {});
  } catch {
    // Ignore disposal errors.
  }
}

async function observeHostLoad(
  paseo: PaseoApi,
  serverId: string,
  isSelf: boolean,
): Promise<{ load: HostLoadObservation; identityMismatch: boolean }> {
  if (!isSelf && typeof paseo.hosts?.client !== "function") {
    return { load: unavailableLoad(serverId), identityMismatch: false };
  }

  let cancelled = false;
  let disposed = false;
  let remote: PaseoApi | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const disposeRemote = (target: PaseoApi | undefined) => {
    if (disposed) return;
    disposed = true;
    disposeSafe(target);
  };

  const work = (async (): Promise<{ load: HostLoadObservation; identityMismatch: boolean }> => {
    const target = isSelf ? paseo : (remote = await paseo.hosts.client(serverId));
    if (cancelled) return { load: unavailableLoad(serverId), identityMismatch: false };

    if (!isSelf) {
      const remoteDir = await target.hosts.list();
      if (cancelled) return { load: unavailableLoad(serverId), identityMismatch: false };
      const verifiedId = typeof remoteDir?.self?.serverId === "string" && SERVER_ID_RE.test(remoteDir.self.serverId)
        ? remoteDir.self.serverId
        : null;
      if (verifiedId !== serverId) {
        return { load: unavailableLoad(serverId), identityMismatch: true };
      }
    }

    if (typeof target.agents?.list !== "function") {
      return { load: unavailableLoad(serverId), identityMismatch: false };
    }

    const listed = await target.agents.list({});
    if (cancelled) return { load: unavailableLoad(serverId), identityMismatch: false };
    const entries = Array.isArray(listed?.entries) ? listed.entries : [];
    const hasMore = listed?.pageInfo?.hasMore === true;
    return {
      load: summarizeLoadFromEntries(serverId, entries, hasMore),
      identityMismatch: false,
    };
  })()
    .catch(() => ({ load: unavailableLoad(serverId), identityMismatch: false }))
    .finally(() => disposeRemote(remote));

  const timeout = new Promise<{ load: HostLoadObservation; identityMismatch: boolean }>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      disposeRemote(remote);
      resolve({ load: unavailableLoad(serverId), identityMismatch: false });
    }, CAPABILITY_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function observeFleetLoad(
  paseo: PaseoApi,
  nodes: readonly PaseoNodeEntry[],
  selfServerId: string | null,
): Promise<{
  loadByServerId: Map<string, HostLoadObservation>;
  identityMismatchedServerIds: Set<string>;
}> {
  const targets = nodes.filter(node =>
    node.serverId !== null && (
      node.linkKind === "self" ||
      (node.linkKind === "daemon-linked" && node.enabled === true && node.status === "online")
    ));

  const results = await Promise.all(targets.map(async node => {
    const serverId = node.serverId!;
    const isSelf = node.linkKind === "self" || (selfServerId !== null && serverId === selfServerId);
    const res = await observeHostLoad(paseo, serverId, isSelf);
    return { serverId, ...res };
  }));

  const loadByServerId = new Map<string, HostLoadObservation>();
  const identityMismatchedServerIds = new Set<string>();
  for (const res of results) {
    loadByServerId.set(res.serverId, res.load);
    if (res.identityMismatch) identityMismatchedServerIds.add(res.serverId);
  }
  return { loadByServerId, identityMismatchedServerIds };
}

export interface RoutingStore {
  getAllTags(): Promise<Map<string, string[]>>;
  getPolicy(): Promise<RoutingPolicyStoreV2>;
  plan(input: RoutePlanInput, paseo: PaseoApi): Promise<RoutePlanOutput>;
}

export function registerRouting(
  server: PluginServerContext,
  blocks?: BlockStore,
  options?: { storePath?: string },
): RoutingStore {
  const storePath = options?.storePath ?? join(agentMeshV2Dir(), "routing.json");
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function load(): Promise<RoutingPolicyStoreV2> {
    const raw = await readJsonStore(storePath, routingPolicyStoreAnySchema);
    return normalizeRoutingPolicyStore(raw);
  }

  async function getAllTags(): Promise<Map<string, string[]>> {
    const store = await load();
    const map = new Map<string, string[]>();
    for (const [serverId, cfg] of Object.entries(store.hostsByServerId)) {
      if (cfg.tags && cfg.tags.length > 0) map.set(serverId, [...cfg.tags]);
    }
    return map;
  }

  async function getPolicy(): Promise<RoutingPolicyStoreV2> {
    return load();
  }

  // Backward-compatible tags-only RPC: mutates only tags without wiping role/os/arch/maxConcurrent/drain.
  server.handle(nodeTagsRpc, input => serialized(async () => {
    const unique = [...new Set(input.tags)].slice(0, 12);
    const store = await load();
    const existing = Object.hasOwn(store.hostsByServerId, input.serverId)
      ? store.hostsByServerId[input.serverId]
      : undefined;
    const next = applyHostPatch(existing, { tags: unique });
    if (isEmptyHostPolicy(next)) delete store.hostsByServerId[input.serverId];
    else store.hostsByServerId[input.serverId] = next;
    await writeJsonStore(storePath, store);
    return { serverId: input.serverId, tags: unique };
  }));

  server.handle(routingPolicyRpc, input => serialized(async () => {
    const store = await load();
    if (input.action === "get") {
      return { trustBoundary: "coordinator-local-policy" as const, policy: store };
    }
    if (input.action === "setHost") {
      if (!isSafeKey(input.serverId)) throw new Error("Invalid serverId.");
      const existing = Object.hasOwn(store.hostsByServerId, input.serverId)
        ? store.hostsByServerId[input.serverId]
        : undefined;
      const next = applyHostPatch(existing, input.patch);
      if (isEmptyHostPolicy(next)) delete store.hostsByServerId[input.serverId];
      else store.hostsByServerId[input.serverId] = next;
      await writeJsonStore(storePath, store);
      return { trustBoundary: "coordinator-local-policy" as const, policy: store };
    }
    if (input.action === "setDefaults") {
      store.defaults = {
        ...store.defaults,
        ...(input.defaults.coordinatorMaxConcurrent !== undefined
          ? { coordinatorMaxConcurrent: input.defaults.coordinatorMaxConcurrent }
          : {}),
        ...(input.defaults.workerMaxConcurrent !== undefined
          ? { workerMaxConcurrent: input.defaults.workerMaxConcurrent }
          : {}),
        ...(input.defaults.preferOffload !== undefined
          ? { preferOffload: input.defaults.preferOffload }
          : {}),
      };
      await writeJsonStore(storePath, store);
      return { trustBoundary: "coordinator-local-policy" as const, policy: store };
    }
    if (!isSafeKey(input.project)) throw new Error("Invalid project key.");
    const uniqueIds = [...new Set(input.serverIds)].slice(0, 32);
    if (uniqueIds.length === 0) delete store.projectAffinity[input.project];
    else store.projectAffinity[input.project] = uniqueIds;
    await writeJsonStore(storePath, store);
    return { trustBoundary: "coordinator-local-policy" as const, policy: store };
  }));

  const plan: RoutingStore["plan"] = async (rawInput, paseo) => {
    const input = planRouteRpc.input.parse(rawInput);
    const [policy, blocked] = await Promise.all([
      load(),
      blocks ? blocks.list() : Promise.resolve([]),
    ]);
    const tagsByServerId = new Map<string, string[]>();
    for (const [serverId, cfg] of Object.entries(policy.hostsByServerId)) {
      if (cfg.tags && cfg.tags.length > 0) tagsByServerId.set(serverId, [...cfg.tags]);
    }

    let directory;
    try {
      directory = await readPaseoNodes(paseo, true, tagsByServerId);
    } catch {
      return planRouteRpc.output.parse({
        action: "blocked",
        reasonCode: input.targetServerId ? "EXPLICIT_TARGET_UNAVAILABLE" : "NO_ELIGIBLE_HOST",
        reason: "Paseo host directory unavailable. Reconnect to the coordinator daemon and retry.",
        trustBoundary: "coordinator-local-policy",
        candidates: [],
      });
    }

    const { loadByServerId, identityMismatchedServerIds } = await observeFleetLoad(
      paseo,
      directory.nodes,
      directory.self.serverId,
    );

    const result = planRoute({
      request: input,
      selfServerId: directory.self.serverId,
      nodes: directory.nodes,
      policy,
      loadByServerId,
      blockedProjects: blocked,
      identityMismatchedServerIds,
    });
    return planRouteRpc.output.parse(result);
  };

  server.handle(planRouteRpc, (input, { paseo }) => plan(input, paseo));

  return { getAllTags, getPolicy, plan };
}

export type RoutingPlanRpcInput = z.output<typeof planRouteRpc.input>;
