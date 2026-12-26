import { z } from "zod";
import { checkTargetRoute, projectRefSchema, resolveTargetProject } from "./dispatch.js";
import {
  paseoProjectSummarySchema,
  paseoRouteKindSchema,
  serverIdSchema,
  type PaseoNodeCapabilities,
  type PaseoNodeEntry,
  type PaseoProjectSummary,
  type PaseoRouteKind,
} from "./paseo-nodes.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function safeKey(value: string): boolean {
  return !FORBIDDEN_KEYS.has(value) && !Object.hasOwn(Object.prototype, value);
}

const selectorSchema = z.string().regex(/^[\w.-]{1,64}$/);

export const nodeTagSchema = z.string().regex(/^[\w.:-]{1,32}$/);
export const hostRoleSchema = z.enum(["coordinator", "worker", "reserved"]);
export const hostOsSchema = z.enum(["darwin", "win32", "linux"]);
export const hostArchSchema = z.enum(["arm64", "x64"]);

export type HostRole = z.infer<typeof hostRoleSchema>;
export type HostOs = z.infer<typeof hostOsSchema>;
export type HostArch = z.infer<typeof hostArchSchema>;

export const hostRoutingPolicySchema = z.strictObject({
  role: hostRoleSchema.optional(),
  os: hostOsSchema.optional(),
  arch: hostArchSchema.optional(),
  maxConcurrent: z.number().int().min(0).max(32).optional(),
  drain: z.boolean().optional(),
  tags: z.array(nodeTagSchema).max(12).optional(),
});
export type HostRoutingPolicy = z.infer<typeof hostRoutingPolicySchema>;

export const routingPolicyDefaultsSchema = z.strictObject({
  coordinatorMaxConcurrent: z.number().int().min(0).max(32).default(2),
  workerMaxConcurrent: z.number().int().min(0).max(32).default(3),
  preferOffload: z.boolean().default(true),
});
export type RoutingPolicyDefaults = z.infer<typeof routingPolicyDefaultsSchema>;

export const DEFAULT_ROUTING_POLICY_DEFAULTS: RoutingPolicyDefaults = {
  coordinatorMaxConcurrent: 2,
  workerMaxConcurrent: 3,
  preferOffload: true,
};

export const routingPolicyStoreV1Schema = z.strictObject({
  version: z.literal(1),
  tagsByServerId: z.record(serverIdSchema.refine(safeKey, "Reserved identifier."), z.array(nodeTagSchema).max(12)),
});

export const routingPolicyStoreV2Schema = z.strictObject({
  version: z.literal(2),
  defaults: routingPolicyDefaultsSchema,
  hostsByServerId: z.record(serverIdSchema.refine(safeKey, "Reserved identifier."), hostRoutingPolicySchema),
  projectAffinity: z.record(
    projectRefSchema.refine(safeKey, "Reserved identifier."),
    z.array(serverIdSchema).max(32),
  ),
});
export type RoutingPolicyStoreV2 = z.infer<typeof routingPolicyStoreV2Schema>;

export const routingPolicyStoreAnySchema = z.union([
  routingPolicyStoreV2Schema,
  routingPolicyStoreV1Schema,
]);

export function emptyRoutingPolicyStore(): RoutingPolicyStoreV2 {
  return {
    version: 2,
    defaults: { ...DEFAULT_ROUTING_POLICY_DEFAULTS },
    hostsByServerId: {},
    projectAffinity: {},
  };
}

/** Lift a v1 tags-only routing.json seamlessly into v2 in memory without losing tags. */
export function normalizeRoutingPolicyStore(raw: unknown): RoutingPolicyStoreV2 {
  if (raw === undefined || raw === null) return emptyRoutingPolicyStore();
  const parsed = routingPolicyStoreAnySchema.parse(raw);
  if (parsed.version === 2) {
    return {
      version: 2,
      defaults: { ...DEFAULT_ROUTING_POLICY_DEFAULTS, ...parsed.defaults },
      hostsByServerId: Object.fromEntries(
        Object.entries(parsed.hostsByServerId).map(([id, cfg]) => [
          id,
          { ...cfg, ...(cfg.tags ? { tags: [...new Set(cfg.tags)].slice(0, 12) } : {}) },
        ]),
      ),
      projectAffinity: Object.fromEntries(
        Object.entries(parsed.projectAffinity).map(([proj, ids]) => [
          proj,
          [...new Set(ids)].slice(0, 32),
        ]),
      ),
    };
  }
  const hostsByServerId: Record<string, HostRoutingPolicy> = {};
  for (const [serverId, tags] of Object.entries(parsed.tagsByServerId)) {
    const unique = [...new Set(tags)].slice(0, 12);
    if (unique.length > 0) hostsByServerId[serverId] = { tags: unique };
  }
  return {
    version: 2,
    defaults: { ...DEFAULT_ROUTING_POLICY_DEFAULTS },
    hostsByServerId,
    projectAffinity: {},
  };
}

export const routeExecutionHintSchema = z.enum(["local", "offload", "any"]);
export type RouteExecutionHint = z.infer<typeof routeExecutionHintSchema>;

export const routePlanRequestSchema = z.strictObject({
  project: projectRefSchema.optional(),
  executionHint: routeExecutionHintSchema.optional(),
  requiresLocalState: z.boolean().optional(),
  targetServerId: serverIdSchema.refine(safeKey, "Reserved identifier.").optional(),
  requiredOs: hostOsSchema.optional(),
  requiredArch: hostArchSchema.optional(),
  requiredTags: z.array(nodeTagSchema).max(12).optional(),
  preferredTags: z.array(nodeTagSchema).max(12).optional(),
  provider: selectorSchema.optional(),
  model: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
  modeId: selectorSchema.optional(),
  allowSelfDispatch: z.boolean().optional(),
  excludeServerIds: z.array(serverIdSchema.refine(safeKey, "Reserved identifier.")).max(32).optional(),
});
export type RoutePlanRequest = z.infer<typeof routePlanRequestSchema>;

export const hostLoadObservationSchema = z.strictObject({
  serverId: serverIdSchema,
  activeCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  waitingPermissionCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  unavailable: z.boolean(),
});
export type HostLoadObservation = z.infer<typeof hostLoadObservationSchema>;

export function unavailableHostLoad(serverId: string): HostLoadObservation {
  return {
    serverId,
    activeCount: 0,
    runningCount: 0,
    waitingPermissionCount: 0,
    hasMore: false,
    unavailable: true,
  };
}

/** Summarize active agent load from a Paseo agents.list() payload, counting running/initializing and permission waits. */
export function summarizeHostLoadEntries(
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
    const isWaitingPermission = agent.attentionReason === "permission" ||
      (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0);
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

export const routeDisqualificationCodeSchema = z.enum([
  "EXPLICIT_TARGET_MISMATCH",
  "NODE_OFFLINE",
  "NODE_APP_ONLY_UNAVAILABLE",
  "NODE_IDENTITY_MISMATCH",
  "HOST_RESERVED",
  "HOST_DRAINING",
  "PROJECT_NOT_FOUND",
  "PROJECT_AMBIGUOUS",
  "PROJECT_BLOCKED",
  "CAPABILITY_UNAVAILABLE",
  "OS_MISMATCH",
  "ARCH_MISMATCH",
  "TAG_MISMATCH",
  "LOAD_UNAVAILABLE",
  "AT_CAPACITY",
  "SELF_DISPATCH_DISABLED",
  "HOST_EXCLUDED",
]);
export type RouteDisqualificationCode = z.infer<typeof routeDisqualificationCodeSchema>;

export const routeCandidateEvaluationSchema = z.strictObject({
  serverId: serverIdSchema,
  hostName: z.string().min(1).max(80),
  eligible: z.boolean(),
  disqualifications: z.array(routeDisqualificationCodeSchema).max(17),
  effectiveRole: hostRoleSchema,
  effectiveOs: hostOsSchema.optional(),
  effectiveArch: hostArchSchema.optional(),
  routeKind: paseoRouteKindSchema.optional(),
  activeCount: z.number().int().nonnegative().optional(),
  maxConcurrent: z.number().int().min(0).max(32),
  utilizationRatio: z.number().min(0).max(1).optional(),
  projectAffinityRank: z.number().int().nonnegative().optional(),
  preferredTagMatches: z.number().int().nonnegative(),
  resolvedProject: paseoProjectSummarySchema.optional(),
});
export type RouteCandidateEvaluation = z.infer<typeof routeCandidateEvaluationSchema>;

export const routePlanResultSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("stay_in_session"),
    reasonCode: z.enum(["LOCAL_STATE_REQUIRED", "LOCAL_EXECUTION_HINT"]),
    reason: z.string().min(1).max(320),
    trustBoundary: z.literal("coordinator-local-policy"),
    candidates: z.array(routeCandidateEvaluationSchema).max(256),
  }),
  z.strictObject({
    action: z.literal("dispatch"),
    selectedServerId: serverIdSchema,
    selectedHostName: z.string().min(1).max(80),
    isSelf: z.boolean(),
    resolvedProject: paseoProjectSummarySchema,
    matchedRules: z.array(z.string().min(1).max(160)).max(16),
    trustBoundary: z.literal("coordinator-local-policy"),
    candidates: z.array(routeCandidateEvaluationSchema).max(256),
  }),
  z.strictObject({
    action: z.literal("blocked"),
    reasonCode: z.enum([
      "LOCAL_STATE_CONFLICT",
      "EXPLICIT_TARGET_UNAVAILABLE",
      "PROJECT_REQUIRED",
      "NO_ELIGIBLE_HOST",
    ]),
    reason: z.string().min(1).max(320),
    trustBoundary: z.literal("coordinator-local-policy"),
    candidates: z.array(routeCandidateEvaluationSchema).max(256),
  }),
]);
export type RoutePlanResult = z.infer<typeof routePlanResultSchema>;

export interface BlockedProjectEntry {
  serverId: string;
  project: string;
}

export interface PlanRouteInput {
  request: RoutePlanRequest;
  selfServerId: string | null;
  nodes: readonly PaseoNodeEntry[];
  policy: RoutingPolicyStoreV2;
  loadByServerId: ReadonlyMap<string, HostLoadObservation>;
  blockedProjects?: readonly BlockedProjectEntry[];
  identityMismatchedServerIds?: ReadonlySet<string>;
}

function parseHostOs(value: string | undefined): HostOs | undefined {
  const res = hostOsSchema.safeParse(value);
  return res.success ? res.data : undefined;
}

function parseHostArch(value: string | undefined): HostArch | undefined {
  const res = hostArchSchema.safeParse(value);
  return res.success ? res.data : undefined;
}

function normalizeRef(value: string): string {
  return value.trim().toLowerCase();
}

function isProjectBlocked(
  serverId: string,
  refs: readonly (string | undefined)[],
  blockedProjects: readonly BlockedProjectEntry[] | undefined,
): boolean {
  if (!blockedProjects || blockedProjects.length === 0) return false;
  const keys = new Set(refs.filter((r): r is string => !!r && r.trim().length > 0).map(normalizeRef));
  if (keys.size === 0) return false;
  return blockedProjects.some(rule => rule.serverId === serverId && keys.has(normalizeRef(rule.project)));
}

export function matchesProviderCapability(
  capabilities: PaseoNodeCapabilities | undefined,
  req: Pick<RoutePlanRequest, "provider" | "model" | "modeId">,
): boolean {
  if (!capabilities || capabilities.error) return false;
  const { provider, model, modeId } = req;
  if (provider) {
    const selected = capabilities.providers.find(candidate => candidate.id === provider);
    if (!selected || selected.ready !== true) return false;
    if (model && !selected.models.includes(model)) return false;
    if (modeId && !selected.modes.includes(modeId)) return false;
    return true;
  }
  return capabilities.providers.some(candidate =>
    candidate.ready === true &&
    (!model || candidate.models.includes(model)) &&
    (!modeId || candidate.modes.includes(modeId)),
  );
}

function lookupProjectAffinityRank(
  serverId: string,
  projectRef: string | undefined,
  resolvedProject: PaseoProjectSummary | undefined,
  projectAffinity: Readonly<Record<string, readonly string[]>>,
): number | undefined {
  const candidates: string[] = [];
  if (resolvedProject) {
    candidates.push(resolvedProject.projectId, resolvedProject.name, normalizeRef(resolvedProject.name));
  }
  if (projectRef) {
    const trimmed = projectRef.trim();
    candidates.push(trimmed, normalizeRef(trimmed));
  }
  const seen = new Set<string>();
  const entries = Object.entries(projectAffinity);
  for (const key of candidates) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const exact = Object.hasOwn(projectAffinity, key) ? projectAffinity[key] : undefined;
    if (exact) {
      const idx = exact.indexOf(serverId);
      if (idx >= 0) return idx;
      return undefined;
    }
    const lower = normalizeRef(key);
    const ci = entries.find(([k]) => normalizeRef(k) === lower)?.[1];
    if (ci) {
      const idx = ci.indexOf(serverId);
      if (idx >= 0) return idx;
      return undefined;
    }
  }
  return undefined;
}

function routeQualityRank(isSelf: boolean, routeKind: PaseoRouteKind | undefined): number {
  if (isSelf) return 0;
  if (routeKind === "direct") return 1;
  if (routeKind === "tailscale") return 2;
  if (routeKind === "relay") return 3;
  return 4;
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveHostTags(hostPolicy: HostRoutingPolicy | undefined): string[] {
  const raw = hostPolicy?.tags ?? [];
  return [...new Set(raw)];
}

function resolveEffectivePlatform(
  node: PaseoNodeEntry | undefined,
  isSelf: boolean,
  hostPolicy: HostRoutingPolicy | undefined,
): { os?: HostOs; arch?: HostArch } {
  // Paseo exposes os/arch only for self; remote hosts must declare os/arch explicitly in routing.json.
  const os = isSelf ? (hostPolicy?.os ?? parseHostOs(node?.capabilities?.os)) : hostPolicy?.os;
  const arch = isSelf ? (hostPolicy?.arch ?? parseHostArch(node?.capabilities?.arch)) : hostPolicy?.arch;
  return { ...(os ? { os } : {}), ...(arch ? { arch } : {}) };
}

interface InternalCandidate {
  eval: RouteCandidateEvaluation;
  isSelf: boolean;
  activeCount: number;
}

function evaluateCandidates(input: PlanRouteInput, req: RoutePlanRequest): InternalCandidate[] {
  const { selfServerId, policy, loadByServerId, blockedProjects, identityMismatchedServerIds } = input;
  const defaults = { ...DEFAULT_ROUTING_POLICY_DEFAULTS, ...policy.defaults };
  const requiredTags = req.requiredTags ? [...new Set(req.requiredTags)] : [];
  const preferredTags = req.preferredTags ? [...new Set(req.preferredTags)] : [];
  const excludedServerIds = new Set(req.excludeServerIds ?? []);

  // Deduplicate and deterministically sort nodes by serverId so input order never affects output.
  const byServerId = new Map<string, PaseoNodeEntry>();
  for (const node of input.nodes) {
    if (!node.serverId) continue;
    if (!byServerId.has(node.serverId)) byServerId.set(node.serverId, node);
  }
  const sortedNodes = [...byServerId.values()].sort((a, b) => codeUnitCompare(a.serverId!, b.serverId!));

  const results: InternalCandidate[] = [];

  for (const node of sortedNodes) {
    const serverId = node.serverId!;
    const isSelf = selfServerId !== null && serverId === selfServerId;
    const hostPolicy = Object.hasOwn(policy.hostsByServerId, serverId) ? policy.hostsByServerId[serverId] : undefined;
    const effectiveRole: HostRole = hostPolicy?.role ?? (isSelf ? "coordinator" : "worker");
    const maxConcurrent = hostPolicy?.maxConcurrent ?? (
      effectiveRole === "reserved"
        ? 0
        : effectiveRole === "coordinator"
          ? defaults.coordinatorMaxConcurrent
          : defaults.workerMaxConcurrent
    );
    const { os: effectiveOs, arch: effectiveArch } = resolveEffectivePlatform(node, isSelf, hostPolicy);
    const hostTags = resolveHostTags(hostPolicy);
    const disqualifications: RouteDisqualificationCode[] = [];
    const addDisq = (code: RouteDisqualificationCode) => {
      if (!disqualifications.includes(code)) disqualifications.push(code);
    };

    // 1. Explicit target pin & failover exclusions
    if (req.targetServerId && serverId !== req.targetServerId) {
      addDisq("EXPLICIT_TARGET_MISMATCH");
    }
    if (excludedServerIds.has(serverId)) {
      addDisq("HOST_EXCLUDED");
    }

    // 2. Identity & daemon liveness
    if (identityMismatchedServerIds?.has(serverId) || node.errorCode === "server_id_mismatch") {
      addDisq("NODE_IDENTITY_MISMATCH");
    }
    if (node.linkKind === "app-only" || node.linkKind === "peer-observed") {
      addDisq("NODE_APP_ONLY_UNAVAILABLE");
    } else {
      const route = checkTargetRoute({ selfServerId, targetServerId: serverId, node });
      if (!route.ok) addDisq(route.errorCode);
    }

    // 3. Self-dispatch gate
    if (isSelf && req.allowSelfDispatch === false && req.targetServerId !== serverId) {
      addDisq("SELF_DISPATCH_DISABLED");
    }

    // 4. Role, reserve & drain
    if (effectiveRole === "reserved" || maxConcurrent === 0) {
      addDisq("HOST_RESERVED");
    }
    if (hostPolicy?.drain === true) {
      addDisq("HOST_DRAINING");
    }

    // 5. Live project match & blocklist guardrail
    let resolvedProject: PaseoProjectSummary | undefined;
    if (req.project) {
      const resolved = resolveTargetProject(req.project, node.capabilities?.projects ?? []);
      if (resolved.ok) {
        resolvedProject = resolved.project;
        if (isProjectBlocked(serverId, [req.project, resolved.project.projectId, resolved.project.name, resolved.project.rootPath], blockedProjects)) {
          addDisq("PROJECT_BLOCKED");
        }
      } else {
        addDisq(resolved.errorCode);
        if (isProjectBlocked(serverId, [req.project], blockedProjects)) {
          addDisq("PROJECT_BLOCKED");
        }
      }
    }

    // 6. Ready provider/model/mode capability
    if (!matchesProviderCapability(node.capabilities, req)) {
      addDisq("CAPABILITY_UNAVAILABLE");
    }

    // 7. Platform & required tags
    if (req.requiredOs && effectiveOs !== req.requiredOs) {
      addDisq("OS_MISMATCH");
    }
    if (req.requiredArch && effectiveArch !== req.requiredArch) {
      addDisq("ARCH_MISMATCH");
    }
    if (requiredTags.length > 0 && requiredTags.some(tag => !hostTags.includes(tag))) {
      addDisq("TAG_MISMATCH");
    }

    // 8. Live load & fail-closed pagination guard
    const load = loadByServerId.get(serverId);
    const loadKnown = !!load && !load.unavailable && !load.hasMore;
    if (!loadKnown) {
      addDisq("LOAD_UNAVAILABLE");
    } else if (maxConcurrent > 0 && load.activeCount >= maxConcurrent) {
      addDisq("AT_CAPACITY");
    }

    const eligible = disqualifications.length === 0;
    const projectAffinityRank = lookupProjectAffinityRank(serverId, req.project, resolvedProject, policy.projectAffinity);
    const preferredTagMatches = preferredTags.filter(tag => hostTags.includes(tag)).length;

    results.push({
      isSelf,
      activeCount: loadKnown ? load.activeCount : 0,
      eval: {
        serverId,
        hostName: node.name,
        eligible,
        disqualifications,
        effectiveRole,
        ...(effectiveOs ? { effectiveOs } : {}),
        ...(effectiveArch ? { effectiveArch } : {}),
        ...(node.routeKind ? { routeKind: node.routeKind } : {}),
        ...(loadKnown ? { activeCount: load.activeCount } : {}),
        maxConcurrent,
        ...(eligible && loadKnown && maxConcurrent > 0 ? { utilizationRatio: load.activeCount / maxConcurrent } : {}),
        ...(projectAffinityRank !== undefined ? { projectAffinityRank } : {}),
        preferredTagMatches,
        ...(resolvedProject ? { resolvedProject } : {}),
      },
    });
  }

  // Synthesize missing pinned host entry so EXPLICIT_TARGET_UNAVAILABLE always includes the requested serverId.
  if (req.targetServerId && !byServerId.has(req.targetServerId)) {
    const serverId = req.targetServerId;
    const hostPolicy = Object.hasOwn(policy.hostsByServerId, serverId) ? policy.hostsByServerId[serverId] : undefined;
    const effectiveRole: HostRole = hostPolicy?.role ?? "worker";
    const maxConcurrent = hostPolicy?.maxConcurrent ?? (effectiveRole === "reserved" ? 0 : defaults.workerMaxConcurrent);
    const disqualifications: RouteDisqualificationCode[] = ["NODE_OFFLINE", "LOAD_UNAVAILABLE"];
    if (effectiveRole === "reserved" || maxConcurrent === 0) disqualifications.push("HOST_RESERVED");
    if (hostPolicy?.drain === true) disqualifications.push("HOST_DRAINING");
    results.push({
      isSelf: false,
      activeCount: 0,
      eval: {
        serverId,
        hostName: serverId,
        eligible: false,
        disqualifications,
        effectiveRole,
        ...(hostPolicy?.os ? { effectiveOs: hostPolicy.os } : {}),
        ...(hostPolicy?.arch ? { effectiveArch: hostPolicy.arch } : {}),
        maxConcurrent,
        preferredTagMatches: 0,
      },
    });
    results.sort((a, b) => codeUnitCompare(a.eval.serverId, b.eval.serverId));
  }

  return results;
}

function compareEligible(a: InternalCandidate, b: InternalCandidate, preferOffload: boolean): number {
  // 1. Project affinity
  const aAff = a.eval.projectAffinityRank ?? Number.POSITIVE_INFINITY;
  const bAff = b.eval.projectAffinityRank ?? Number.POSITIVE_INFINITY;
  if (aAff !== bAff) return aAff - bAff;

  // 2. Offload vs local coordinator bias
  if (preferOffload) {
    const aSelf = a.isSelf ? 1 : 0;
    const bSelf = b.isSelf ? 1 : 0;
    if (aSelf !== bSelf) return aSelf - bSelf;
  } else {
    const aSelf = a.isSelf ? 0 : 1;
    const bSelf = b.isSelf ? 0 : 1;
    if (aSelf !== bSelf) return aSelf - bSelf;
  }

  // 3. Preferred tag matches (more is better)
  if (a.eval.preferredTagMatches !== b.eval.preferredTagMatches) {
    return b.eval.preferredTagMatches - a.eval.preferredTagMatches;
  }

  // 4. Lowest utilization ratio via exact integer cross-multiplication
  const ratioDiff = a.activeCount * b.eval.maxConcurrent - b.activeCount * a.eval.maxConcurrent;
  if (ratioDiff !== 0) return ratioDiff;

  // 5. Lowest absolute active count
  if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;

  // 6. Route quality (self < direct < tailscale < relay < unknown)
  const routeDiff = routeQualityRank(a.isSelf, a.eval.routeKind) - routeQualityRank(b.isSelf, b.eval.routeKind);
  if (routeDiff !== 0) return routeDiff;

  // 7. Lexicographic ascending serverId
  return codeUnitCompare(a.eval.serverId, b.eval.serverId);
}

function explainWinner(
  winner: InternalCandidate,
  runnerUp: InternalCandidate | undefined,
  req: RoutePlanRequest,
  preferOffload: boolean,
): string[] {
  const rules: string[] = [];
  if (req.targetServerId) {
    rules.push("Explicit target pin");
  } else if (!runnerUp) {
    rules.push("Only eligible host");
  } else {
    const wAff = winner.eval.projectAffinityRank ?? Number.POSITIVE_INFINITY;
    const rAff = runnerUp.eval.projectAffinityRank ?? Number.POSITIVE_INFINITY;
    if (wAff < rAff) {
      rules.push(`Project affinity (#${wAff + 1})`);
    } else if (preferOffload && !winner.isSelf && runnerUp.isSelf) {
      rules.push("Offload bias (keep coordinator free)");
    } else if (!preferOffload && winner.isSelf && !runnerUp.isSelf) {
      rules.push("Local coordinator preference");
    } else if (winner.eval.preferredTagMatches > runnerUp.eval.preferredTagMatches) {
      rules.push(`Preferred tags (${winner.eval.preferredTagMatches} vs ${runnerUp.eval.preferredTagMatches})`);
    } else if (winner.activeCount * runnerUp.eval.maxConcurrent < runnerUp.activeCount * winner.eval.maxConcurrent) {
      rules.push(`Lower utilization (${winner.activeCount}/${winner.eval.maxConcurrent} vs ${runnerUp.activeCount}/${runnerUp.eval.maxConcurrent})`);
    } else if (winner.activeCount < runnerUp.activeCount) {
      rules.push(`Fewer active agents (${winner.activeCount} vs ${runnerUp.activeCount})`);
    } else if (routeQualityRank(winner.isSelf, winner.eval.routeKind) < routeQualityRank(runnerUp.isSelf, runnerUp.eval.routeKind)) {
      const wRoute = winner.isSelf ? "self" : (winner.eval.routeKind ?? "unknown");
      const rRoute = runnerUp.isSelf ? "self" : (runnerUp.eval.routeKind ?? "unknown");
      rules.push(`Better route (${wRoute} vs ${rRoute})`);
    } else {
      rules.push("Stable serverId tie-break");
    }
  }
  if (req.requiredOs) rules.push(`OS=${req.requiredOs}`);
  if (req.requiredArch) rules.push(`Arch=${req.requiredArch}`);
  rules.push(`Load ${winner.activeCount}/${winner.eval.maxConcurrent}`);
  return rules;
}

export function planRoute(input: PlanRouteInput): RoutePlanResult {
  const req = routePlanRequestSchema.parse(input.request);
  const policy = normalizeRoutingPolicyStore(input.policy);
  const normalizedInput: PlanRouteInput = { ...input, policy };
  const selfNode = input.selfServerId
    ? input.nodes.find(n => n.serverId === input.selfServerId)
    : input.nodes.find(n => n.linkKind === "self");
  const selfPolicy = input.selfServerId && Object.hasOwn(policy.hostsByServerId, input.selfServerId)
    ? policy.hostsByServerId[input.selfServerId]
    : undefined;
  const selfPlatform = resolveEffectivePlatform(selfNode, true, selfPolicy);
  const selfTags = resolveHostTags(selfPolicy);

  const selfCannotSatisfyConstraints = (): string | null => {
    if (req.targetServerId && req.targetServerId !== input.selfServerId) {
      return "Unpushed local state cannot be accessed on another host. Commit and push changes before targeting a remote host.";
    }
    if (req.requiredOs && selfPlatform.os !== req.requiredOs) {
      return `Task requires OS "${req.requiredOs}", which conflicts with local host OS "${selfPlatform.os ?? "unknown"}". Commit and push changes before offloading.`;
    }
    if (req.requiredArch && selfPlatform.arch !== req.requiredArch) {
      return `Task requires architecture "${req.requiredArch}", which conflicts with local host "${selfPlatform.arch ?? "unknown"}". Commit and push changes before offloading.`;
    }
    if (req.requiredTags && req.requiredTags.some(tag => !selfTags.includes(tag))) {
      return "Task requires host tags not present on the local host. Commit and push changes before offloading.";
    }
    if ((req.provider || req.model || req.modeId) && !matchesProviderCapability(selfNode?.capabilities, req)) {
      return "Task requires a provider/model/mode unavailable on the local host. Commit and push changes before offloading.";
    }
    return null;
  };

  // Stage 0 — Local session vs remote conflict check
  if (req.requiresLocalState === true) {
    const conflict = selfCannotSatisfyConstraints();
    const candidates = evaluateCandidates(normalizedInput, req).map(c => c.eval);
    if (conflict) {
      return routePlanResultSchema.parse({
        action: "blocked",
        reasonCode: "LOCAL_STATE_CONFLICT",
        reason: conflict,
        trustBoundary: "coordinator-local-policy",
        candidates,
      });
    }
    return routePlanResultSchema.parse({
      action: "stay_in_session",
      reasonCode: "LOCAL_STATE_REQUIRED",
      reason: "Stay in the current local session — task depends on uncommitted or unpushed local files.",
      trustBoundary: "coordinator-local-policy",
      candidates,
    });
  }

  if (req.executionHint === "local" && !req.targetServerId && selfCannotSatisfyConstraints() === null) {
    const candidates = evaluateCandidates(normalizedInput, req).map(c => c.eval);
    return routePlanResultSchema.parse({
      action: "stay_in_session",
      reasonCode: "LOCAL_EXECUTION_HINT",
      reason: "Stay in the current local session — executionHint is local and no remote-only constraint applies.",
      trustBoundary: "coordinator-local-policy",
      candidates,
    });
  }

  if (!req.project) {
    const candidates = evaluateCandidates(normalizedInput, req).map(c => c.eval);
    return routePlanResultSchema.parse({
      action: "blocked",
      reasonCode: "PROJECT_REQUIRED",
      reason: "A project reference is required to route a dispatchable task.",
      trustBoundary: "coordinator-local-policy",
      candidates,
    });
  }

  // Stage 1 — Hard eligibility filters
  const evaluated = evaluateCandidates(normalizedInput, req);
  const eligible = evaluated.filter(c => c.eval.eligible);
  const disqualified = evaluated.filter(c => !c.eval.eligible);

  if (eligible.length === 0) {
    if (req.targetServerId) {
      const targetEval = evaluated.find(c => c.eval.serverId === req.targetServerId)?.eval;
      const codes = targetEval?.disqualifications.join(", ") || "NODE_OFFLINE";
      return routePlanResultSchema.parse({
        action: "blocked",
        reasonCode: "EXPLICIT_TARGET_UNAVAILABLE",
        reason: `Explicit target host "${targetEval?.hostName ?? req.targetServerId}" is ineligible (${codes}). Never silently substituting another host.`,
        trustBoundary: "coordinator-local-policy",
        candidates: evaluated.map(c => c.eval),
      });
    }
    return routePlanResultSchema.parse({
      action: "blocked",
      reasonCode: "NO_ELIGIBLE_HOST",
      reason: `No host satisfies all routing constraints for project "${req.project}".`,
      trustBoundary: "coordinator-local-policy",
      candidates: evaluated.map(c => c.eval),
    });
  }

  // Stage 2 — Deterministic 7-step soft ranking
  const preferOffload = req.executionHint === "offload"
    ? true
    : req.executionHint === "local"
      ? false
      : policy.defaults.preferOffload;

  eligible.sort((a, b) => compareEligible(a, b, preferOffload));
  const winner = eligible[0]!;
  const runnerUp = eligible[1];
  const matchedRules = explainWinner(winner, runnerUp, req, preferOffload);

  return routePlanResultSchema.parse({
    action: "dispatch",
    selectedServerId: winner.eval.serverId,
    selectedHostName: winner.eval.hostName,
    isSelf: winner.isSelf,
    resolvedProject: winner.eval.resolvedProject!,
    matchedRules,
    trustBoundary: "coordinator-local-policy",
    candidates: [...eligible, ...disqualified].map(c => c.eval),
  });
}
