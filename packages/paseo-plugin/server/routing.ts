import { join } from "node:path";
import {
  DEFAULT_ROUTING_POLICY_DEFAULTS,
  normalizeRoutingPolicyStore,
  planRoute,
  resolveTargetProject,
  routingPolicyStoreAnySchema,
  summarizeHostLoadEntries,
  unavailableHostLoad,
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
import { readPaseoNodesForRouting } from "./paseo-nodes";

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
    cfg.reposRoot === undefined &&
    cfg.registerProvisionedRepos === undefined &&
    (!cfg.tags || cfg.tags.length === 0);
}

function applyNullableField<K extends keyof Omit<HostRoutingPolicy, "tags">>(
  target: HostRoutingPolicy,
  patch: HostRoutingPatch,
  key: K,
): void {
  const val = patch[key];
  if (val === undefined) return;
  if (val === null) delete target[key];
  else target[key] = val as HostRoutingPolicy[K];
}

function applyHostPatch(existing: HostRoutingPolicy | undefined, patch: HostRoutingPatch): HostRoutingPolicy {
  const next: HostRoutingPolicy = { ...(existing ?? {}) };
  applyNullableField(next, patch, "role");
  applyNullableField(next, patch, "os");
  applyNullableField(next, patch, "arch");
  applyNullableField(next, patch, "maxConcurrent");
  applyNullableField(next, patch, "drain");
  applyNullableField(next, patch, "reposRoot");
  applyNullableField(next, patch, "registerProvisionedRepos");
  if (patch.tags !== undefined) {
    const unique = [...new Set(patch.tags)].slice(0, 12);
    if (unique.length === 0) delete next.tags;
    else next.tags = unique;
  }
  return next;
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
  if (typeof target.agents?.list !== "function") return unavailableHostLoad(serverId);
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = (async (): Promise<HostLoadObservation> => {
    const listed = await target.agents.list({});
    if (cancelled) return unavailableHostLoad(serverId);
    if (!listed || typeof listed !== "object" || !Array.isArray(listed.entries)) {
      return unavailableHostLoad(serverId);
    }
    const hasMore = listed.pageInfo?.hasMore === true;
    return summarizeHostLoadEntries(serverId, listed.entries, hasMore);
  })().catch(() => unavailableHostLoad(serverId));

  const timeout = new Promise<HostLoadObservation>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      resolve(unavailableHostLoad(serverId));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class HostDirectoryUnavailableError extends Error {
  constructor() {
    super("Paseo host directory unavailable.");
    this.name = "HostDirectoryUnavailableError";
  }
}

export interface RoutingStore {
  getAllTags(): Promise<Map<string, string[]>>;
  getPolicy(): Promise<RoutingPolicyStoreV2>;
  plan(input: RoutePlanInput, paseo: PaseoApi, options?: { throwOnDirectoryError?: boolean }): Promise<RoutePlanOutput>;
}

function resolveSourceProjectRefsForPlan(
  input: RoutePlanInput,
  selfServerId: string | null,
  nodes: readonly PaseoNodeEntry[],
): string[] | undefined {
  if (!input.provisionRepo || input.provisionRepo === "never" || !input.project) return undefined;
  const sourceServerId = input.provisionOptions?.sourceServerId ?? selfServerId;
  const sourceNode = nodes.find(n => n.serverId === sourceServerId);
  const resolvedSource = resolveTargetProject(input.project, sourceNode?.capabilities?.projects ?? []);
  if (!resolvedSource.ok || resolvedSource.project.kind !== "git") return undefined;
  return [resolvedSource.project.projectId, resolvedSource.project.name, resolvedSource.project.rootPath];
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

  const plan: RoutingStore["plan"] = async (rawInput, paseo, planOptions) => {
    const input = planRouteRpc.input.parse(rawInput);
    const [policy, blocked] = await Promise.all([
      load(),
      blocks ? blocks.list() : Promise.resolve([]),
    ]);
    const tagsByServerId = new Map<string, string[]>();
    for (const [serverId, cfg] of Object.entries(policy.hostsByServerId)) {
      if (cfg.tags && cfg.tags.length > 0) tagsByServerId.set(serverId, [...cfg.tags]);
    }

    let scan;
    try {
      scan = await readPaseoNodesForRouting(paseo, tagsByServerId);
    } catch {
      if (planOptions?.throwOnDirectoryError) throw new HostDirectoryUnavailableError();
      return planRouteRpc.output.parse({
        action: "blocked",
        reasonCode: input.targetServerId ? "EXPLICIT_TARGET_UNAVAILABLE" : "NO_ELIGIBLE_HOST",
        reason: "Paseo host directory unavailable. Reconnect to the coordinator daemon and retry.",
        trustBoundary: "coordinator-local-policy",
        candidates: [],
      });
    }

    const { directory, loadByServerId, identityMismatchedServerIds } = scan;
    const sourceProjectRefs = resolveSourceProjectRefsForPlan(input, directory.self.serverId, directory.nodes);

    const result = planRoute({
      request: input,
      selfServerId: directory.self.serverId,
      nodes: directory.nodes,
      policy,
      loadByServerId,
      blockedProjects: blocked,
      identityMismatchedServerIds,
      ...(sourceProjectRefs ? { sourceProjectRefs } : {}),
    });
    return planRouteRpc.output.parse(result);
  };

  server.handle(planRouteRpc, (input, { paseo }) => plan(input, paseo));

  return { getAllTags, getPolicy, plan };
}

export type RoutingPlanRpcInput = z.output<typeof planRouteRpc.input>;
