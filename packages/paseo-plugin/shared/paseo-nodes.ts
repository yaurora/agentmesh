import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const SERVER_ID_RE = /^[\w-][\w.-]{0,127}$/;
export const serverIdSchema = z.string().regex(SERVER_ID_RE);

export const paseoNodeStatusSchema = z.enum(["online", "offline", "connecting", "disabled", "error"]);
export const paseoNodeLinkKindSchema = z.enum(["self", "daemon-linked", "peer-observed", "app-only"]);
export const paseoEdgeStatusSchema = z.enum(["online", "offline", "connecting", "disabled", "error", "missing", "unknown"]);
export const paseoRouteKindSchema = z.enum(["relay", "tailscale", "direct", "unknown"]);
export const paseoEdgeSourceSchema = z.enum(["daemon", "app"]);

export const paseoProviderCapabilitySchema = z.strictObject({
  id: z.string().regex(/^[\w.-]{1,64}$/),
  ready: z.boolean(),
  models: z.array(z.string().regex(/^[\w.:/-]{1,128}$/)).max(128),
  modes: z.array(z.string().regex(/^[\w.-]{1,64}$/)).max(32),
  defaultModel: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
});

export const paseoProjectKindSchema = z.enum(["directory", "git", "non_git"]);

export const paseoProjectSummarySchema = z.strictObject({
  projectId: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  rootPath: z.string().min(1).max(1024),
  kind: paseoProjectKindSchema,
});

export const paseoNodeCapabilitiesSchema = z.strictObject({
  os: z.string().regex(/^[\w.-]{1,64}$/).optional(),
  arch: z.string().regex(/^[\w.-]{1,64}$/).optional(),
  providers: z.array(paseoProviderCapabilitySchema).max(64),
  projectCount: z.number().int().nonnegative().max(10_000),
  projects: z.array(paseoProjectSummarySchema).max(200).optional(),
  observedAt: z.number().int().nonnegative(),
  error: z.string().min(1).max(240).optional(),
});

export const paseoHostErrorCodeSchema = z.enum([
  "server_id_mismatch",
  "duplicate_host",
  "authentication_failed",
  "other",
]);

export const nodeTagSchema = z.string().regex(/^[\w.:-]{1,32}$/);

export const paseoNodeEntrySchema = z.strictObject({
  serverId: serverIdSchema.nullable(),
  registrationId: z.string().min(1).max(128).optional(),
  hostId: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(80),
  status: paseoNodeStatusSchema,
  enabled: z.boolean(),
  linkKind: paseoNodeLinkKindSchema,
  routeKind: paseoRouteKindSchema.optional(),
  errorCode: paseoHostErrorCodeSchema.optional(),
  tags: z.array(nodeTagSchema).max(12).optional(),
  capabilities: paseoNodeCapabilitiesSchema.optional(),
});

export const nodeTagsRpc = defineRpc({
  name: "mesh.node-tags",
  input: z.strictObject({
    serverId: serverIdSchema,
    tags: z.array(nodeTagSchema).max(12),
  }),
  output: z.strictObject({
    serverId: serverIdSchema,
    tags: z.array(nodeTagSchema).max(12),
  }),
});

export const paseoDirectoryLinkSchema = z.strictObject({
  targetServerId: serverIdSchema.nullable(),
  label: z.string().min(1).max(80),
  status: paseoNodeStatusSchema,
  enabled: z.boolean(),
  routeKind: paseoRouteKindSchema,
  errorCode: paseoHostErrorCodeSchema.optional(),
});

export const paseoHostIssueSchema = z.strictObject({
  sourceServerId: serverIdSchema,
  registrationId: z.string().min(1).max(128).optional(),
  targetServerId: serverIdSchema.nullable(),
  label: z.string().min(1).max(80),
  errorCode: paseoHostErrorCodeSchema,
});

export const paseoDirectoryObservationSchema = z.strictObject({
  sourceServerId: serverIdSchema,
  observedVia: paseoEdgeSourceSchema,
  links: z.array(paseoDirectoryLinkSchema).max(128),
});

export const paseoMeshEdgeSchema = z.strictObject({
  from: serverIdSchema,
  to: serverIdSchema,
  status: paseoEdgeStatusSchema,
  routeKind: paseoRouteKindSchema,
  observedVia: paseoEdgeSourceSchema.optional(),
});

export const paseoMeshPairSchema = z.strictObject({
  from: serverIdSchema,
  to: serverIdSchema,
});

export const paseoMeshInactiveLinkSchema = z.strictObject({
  from: serverIdSchema,
  to: serverIdSchema,
  status: paseoNodeStatusSchema,
});

export const paseoMeshVerdictSchema = z.enum([
  "single-node",
  "two-node-link",
  "full-mesh",
  "redundant",
  "partial-spof",
  "incomplete",
  "disconnected",
]);

export const paseoMeshTopologySchema = z.strictObject({
  verdict: paseoMeshVerdictSchema,
  vertices: z.array(serverIdSchema).max(256),
  fullMesh: z.boolean(),
  survivesAnySingleLoss: z.boolean(),
  singlePointsOfFailure: z.array(serverIdSchema).max(256),
  missingLinks: z.array(paseoMeshPairSchema).max(2048),
  asymmetricLinks: z.array(paseoMeshPairSchema).max(2048),
  inactiveLinks: z.array(paseoMeshInactiveLinkSchema).max(2048),
  unverifiedSources: z.array(serverIdSchema).max(256),
  appOnlyNodes: z.array(serverIdSchema).max(256),
  relayEdgeCount: z.number().int().nonnegative(),
});

export const paseoHostLimit = 128;

export type PaseoNodeStatus = z.infer<typeof paseoNodeStatusSchema>;
export type PaseoNodeLinkKind = z.infer<typeof paseoNodeLinkKindSchema>;
export type PaseoEdgeStatus = z.infer<typeof paseoEdgeStatusSchema>;
export type PaseoRouteKind = z.infer<typeof paseoRouteKindSchema>;
export type PaseoEdgeSource = z.infer<typeof paseoEdgeSourceSchema>;
export type PaseoHostErrorCode = z.infer<typeof paseoHostErrorCodeSchema>;
export type PaseoHostIssue = z.infer<typeof paseoHostIssueSchema>;
export type PaseoProviderCapability = z.infer<typeof paseoProviderCapabilitySchema>;
export type PaseoProjectKind = z.infer<typeof paseoProjectKindSchema>;
export type PaseoProjectSummary = z.infer<typeof paseoProjectSummarySchema>;
export type PaseoNodeCapabilities = z.infer<typeof paseoNodeCapabilitiesSchema>;
export type PaseoNodeEntry = z.infer<typeof paseoNodeEntrySchema>;
export type PaseoDirectoryLink = z.infer<typeof paseoDirectoryLinkSchema>;
export type PaseoDirectoryObservation = z.infer<typeof paseoDirectoryObservationSchema>;
export type PaseoMeshEdge = z.infer<typeof paseoMeshEdgeSchema>;
export type PaseoMeshVerdict = z.infer<typeof paseoMeshVerdictSchema>;
export type PaseoMeshTopology = z.infer<typeof paseoMeshTopologySchema>;

export const paseoNodesRpc = defineRpc({
  name: "mesh.paseo-nodes",
  input: z.strictObject({ includeCapabilities: z.boolean().default(true) }),
  output: z.strictObject({
    observedAt: z.number().int().nonnegative(),
    total: z.number().int().nonnegative().optional(),
    self: paseoNodeEntrySchema,
    nodes: z.array(paseoNodeEntrySchema).max(256),
    observations: z.array(paseoDirectoryObservationSchema).max(129),
    edges: z.array(paseoMeshEdgeSchema).max(2048),
    topology: paseoMeshTopologySchema,
    issues: z.array(paseoHostIssueSchema).max(128).optional(),
  }),
});

export const hostAgentStatusSchema = z.enum(["initializing", "idle", "running", "error", "closed"]);
export const hostAgentSummarySchema = z.strictObject({
  id: z.string().min(1).max(128),
  title: z.string().max(120),
  provider: z.string().min(1).max(64),
  model: z.string().max(128).optional(),
  status: hostAgentStatusSchema,
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  updatedAt: z.string().max(64).optional(),
});

export const hostWorkspaceStatusSchema = z.enum(["running", "needs_input", "attention", "failed", "waiting", "done"]);
export const hostWorkspaceSummarySchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  projectId: z.string().min(1).max(128),
  projectName: z.string().min(1).max(120),
  projectKind: paseoProjectKindSchema,
  workspaceKind: z.enum(["directory", "worktree", "checkout", "local_checkout"]),
  branch: z.string().max(120).optional(),
  status: hostWorkspaceStatusSchema,
  diffStat: z.strictObject({
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }).optional(),
  updatedAt: z.string().max(64).optional(),
});

export type HostAgentSummary = z.infer<typeof hostAgentSummarySchema>;
export type HostWorkspaceSummary = z.infer<typeof hostWorkspaceSummarySchema>;

export const inspectHostRpc = defineRpc({
  name: "mesh.inspect-host",
  input: z.strictObject({ serverId: serverIdSchema }),
  output: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      serverId: serverIdSchema,
      observedAt: z.number().int().nonnegative(),
      agents: z.array(hostAgentSummarySchema).max(30),
      agentsTotal: z.number().int().nonnegative(),
      agentsHasMore: z.boolean(),
      agentsUnavailable: z.boolean().optional(),
      workspaces: z.array(hostWorkspaceSummarySchema).max(30),
      workspacesTotal: z.number().int().nonnegative(),
      workspacesHasMore: z.boolean(),
      workspacesUnavailable: z.boolean().optional(),
    }),
    z.strictObject({
      ok: z.literal(false),
      serverId: serverIdSchema,
      errorCode: z.enum(["NODE_OFFLINE", "NODE_IDENTITY_MISMATCH", "INSPECT_UNAVAILABLE"]),
      reason: z.string().min(1).max(200),
    }),
  ]),
});

export const timelineEntryKindSchema = z.enum(["tool", "edit", "assistant", "permission", "done", "error"]);
export const timelineEventEntrySchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: timelineEntryKindSchema,
  label: z.string().min(1).max(160),
  at: z.number().int().nonnegative(),
});

export const fleetLiveAgentSchema = z.strictObject({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(120),
  provider: z.string().min(1).max(64),
  model: z.string().max(128).optional(),
  status: hostAgentStatusSchema,
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  startedAt: z.string().max(64).optional(),
  updatedAt: z.string().max(64).optional(),
  lastStep: z.string().max(140).optional(),
});

export const fleetLiveEventSchema = z.strictObject({
  type: z.literal("host"),
  serverId: serverIdSchema,
  observedAt: z.number().int().nonnegative(),
  unavailable: z.boolean().optional(),
  agents: z.array(fleetLiveAgentSchema).max(20),
  runningCount: z.number().int().nonnegative(),
  waitingCount: z.number().int().nonnegative(),
});

export const fleetLiveSub = defineSubscription({
  name: "mesh.fleet-live",
  input: z.strictObject({}),
  event: fleetLiveEventSchema,
});

export const agentStreamEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("reset"),
    serverId: serverIdSchema,
    agentId: z.string().min(1).max(128),
    entries: z.array(timelineEventEntrySchema).max(24),
    unavailable: z.boolean().optional(),
    usage: z.strictObject({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
    }).optional(),
  }),
  z.strictObject({
    type: z.literal("append"),
    serverId: serverIdSchema,
    agentId: z.string().min(1).max(128),
    entry: timelineEventEntrySchema,
  }),
]);

export const agentStreamSub = defineSubscription({
  name: "mesh.agent-stream",
  input: z.strictObject({
    serverId: serverIdSchema,
    agentId: z.string().min(1).max(128),
  }),
  event: agentStreamEventSchema,
});

export type TimelineEventEntry = z.infer<typeof timelineEventEntrySchema>;
export type FleetLiveAgent = z.infer<typeof fleetLiveAgentSchema>;
export type FleetLiveEvent = z.infer<typeof fleetLiveEventSchema>;
export type AgentStreamEvent = z.infer<typeof agentStreamEventSchema>;

export function sanitizeClientPaseoHostName(label: string | null | undefined, fallback: string): string {
  if (!label || /\p{Cc}/u.test(label)) return fallback;
  const name = label.trim();
  return name.length <= 80 && /^[\p{L}\p{M}\p{N} _()·-]+$/u.test(name) ? name : fallback;
}

function isTailscaleIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  return a === 100 && b >= 64 && b <= 127 && c <= 255 && d <= 255;
}

function extractHost(target: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try {
      return new URL(target).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    } catch {
      return undefined;
    }
  }
  const stripped = target.includes("@") ? target.slice(target.lastIndexOf("@") + 1) : target;
  const noPath = stripped.split(/[/?#]/, 1)[0] ?? "";
  if (noPath.startsWith("[")) {
    const end = noPath.indexOf("]");
    return end > 1 ? noPath.slice(1, end).toLowerCase() : undefined;
  }
  return noPath.split(":", 1)[0]?.toLowerCase() || undefined;
}

export function classifyClientRouteKind(targetDescription: string | null | undefined): PaseoRouteKind {
  if (typeof targetDescription !== "string") return "unknown";
  const raw = targetDescription.trim();
  if (!raw) return "unknown";
  if (/^relay:\/\//i.test(raw)) return "relay";
  const host = extractHost(raw);
  if (!host) return raw.startsWith("/") ? "direct" : "unknown";
  if (host === "relay.paseo.sh" || host.endsWith(".relay.paseo.sh")) return "relay";
  if (host.endsWith(".ts.net") || isTailscaleIpv4(host)) return "tailscale";
  return "direct";
}

const statusPriority: Record<PaseoNodeStatus, number> = {
  online: 4,
  connecting: 3,
  offline: 2,
  error: 1,
  disabled: 0,
};

const snapshotKeys = [
  ...Object.keys(paseoNodeCapabilitiesSchema.shape),
  ...Object.keys(paseoProviderCapabilitySchema.shape),
].sort();

function textOrder(a?: string, b?: string): number {
  if (a === b) return 0;
  if (!a || !b) return a ? -1 : 1;
  return a < b ? -1 : 1;
}

function compareRoutes(a: PaseoNodeEntry, b: PaseoNodeEntry): number {
  const daemon = a.linkKind === "daemon-linked";
  const enabled = Number(a.enabled) - Number(b.enabled);
  const status = statusPriority[a.status] - statusPriority[b.status];
  const registration = textOrder(a.registrationId, b.registrationId);
  const host = textOrder(a.hostId, b.hostId);
  const route = daemon ? enabled || status || registration || host : -status || -enabled || host || registration;
  if (route) return route;

  const left = a.capabilities;
  const right = b.capabilities;
  const l = left?.providers.length ?? 0;
  const r = right?.providers.length ?? 0;
  return Number(r > 0) - Number(l > 0) ||
    (right?.observedAt ?? -1) - (left?.observedAt ?? -1) ||
    r - l || textOrder(a.name, b.name) ||
    textOrder(JSON.stringify(left, snapshotKeys), JSON.stringify(right, snapshotKeys));
}

function selectRoutes(hosts: readonly PaseoNodeEntry[], linkKind: "daemon-linked" | "peer-observed" | "app-only") {
  const hasNonDuplicate = new Set<string>();
  for (const host of hosts) {
    if (host.serverId !== null && host.errorCode !== "duplicate_host") {
      hasNonDuplicate.add(host.serverId);
    }
  }
  const routes = new Map<string | symbol, PaseoNodeEntry>();
  for (const host of hosts) {
    if (host.serverId !== null && host.errorCode === "duplicate_host" && hasNonDuplicate.has(host.serverId)) {
      continue;
    }
    const key = host.serverId ?? (host.registrationId ? ":" + host.registrationId : Symbol());
    const candidate: PaseoNodeEntry = { ...host, linkKind };
    const prior = routes.get(key);
    if (!prior || compareRoutes(candidate, prior) < 0) routes.set(key, candidate);
  }
  return routes;
}

const linkKindOrder: Record<PaseoNodeLinkKind, number> = {
  self: 0,
  "daemon-linked": 1,
  "peer-observed": 2,
  "app-only": 3,
};

export function mergeClientPaseoNodes(input: {
  self: PaseoNodeEntry;
  daemonHosts: readonly PaseoNodeEntry[];
  peerObservedHosts?: readonly PaseoNodeEntry[];
  appHosts?: readonly PaseoNodeEntry[];
}): PaseoNodeEntry[] {
  const self: PaseoNodeEntry = { ...input.self, linkKind: "self", status: "online", enabled: true };
  const daemon = selectRoutes(input.daemonHosts, "daemon-linked");
  const peerObserved = selectRoutes(input.peerObservedHosts ?? [], "peer-observed");
  const app = selectRoutes(input.appHosts ?? [], "app-only");
  if (self.serverId !== null) {
    daemon.delete(self.serverId);
    peerObserved.delete(self.serverId);
  }

  const peers = new Map<string | symbol, PaseoNodeEntry>(daemon);
  for (const [key, host] of peerObserved) {
    if (host.serverId === null || daemon.has(host.serverId)) continue;
    peers.set(key, host);
  }
  for (const host of app.values()) {
    const target = host.serverId === null ? undefined :
      host.serverId === self.serverId ? self :
        daemon.get(host.serverId) ?? peerObserved.get(host.serverId);
    if (!target) {
      peers.set(host.serverId ?? Symbol(), host);
      continue;
    }
    if (host.hostId) target.hostId = host.hostId;
    target.name ||= host.name;
  }

  const sorted = [...peers.values()].sort((a, b) =>
    linkKindOrder[a.linkKind] - linkKindOrder[b.linkKind] ||
    statusPriority[b.status] - statusPriority[a.status] ||
    a.name.localeCompare(b.name) ||
    (a.serverId ?? a.registrationId ?? "").localeCompare(b.serverId ?? b.registrationId ?? "") ||
    textOrder(a.serverId ?? undefined, b.serverId ?? undefined) ||
    compareRoutes(a, b));
  return [self, ...sorted];
}

function selectWorstLink(links: readonly PaseoDirectoryLink[]): PaseoDirectoryLink {
  const active = links.filter(link => link.errorCode !== "duplicate_host");
  const pool = active.length > 0 ? active : links;
  let chosen = pool[0]!;
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i]!;
    const aDisabled = !candidate.enabled;
    const bDisabled = !chosen.enabled;
    if (aDisabled !== bDisabled) {
      if (aDisabled) chosen = candidate;
      continue;
    }
    if (candidate.errorCode === "server_id_mismatch" && chosen.errorCode !== "server_id_mismatch") {
      chosen = candidate;
      continue;
    }
    if (statusPriority[candidate.status] < statusPriority[chosen.status]) {
      chosen = candidate;
    }
  }
  return chosen;
}

function reachablePairs(vertices: readonly string[], adjacency: Map<string, string[]>, excluded?: string): Set<string> {
  const reach = new Set<string>();
  for (const start of vertices) {
    if (start === excluded) continue;
    const visited = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of adjacency.get(current) ?? []) {
        if (next === excluded || visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
        reach.add(`${start}\0${next}`);
      }
    }
  }
  return reach;
}

function isStronglyConnected(vertices: readonly string[], adjacency: Map<string, string[]>, excluded?: string): boolean {
  const active = excluded ? vertices.filter(v => v !== excluded) : vertices;
  if (active.length <= 1) return true;
  return reachablePairs(active, adjacency, excluded).size === active.length * (active.length - 1);
}

export function analyzeClientMeshTopology(input: {
  selfServerId: string | null;
  observations: readonly PaseoDirectoryObservation[];
  knownNodes?: readonly string[];
  appOnlyNodes?: readonly string[];
}): { edges: PaseoMeshEdge[]; topology: PaseoMeshTopology } {
  const bySource = new Map<string, PaseoDirectoryObservation>();
  for (const obs of input.observations) {
    const prior = bySource.get(obs.sourceServerId);
    if (!prior || (prior.observedVia === "app" && obs.observedVia === "daemon")) {
      bySource.set(obs.sourceServerId, obs);
    }
  }

  const vertexSet = new Set<string>();
  if (input.selfServerId) vertexSet.add(input.selfServerId);
  for (const id of input.knownNodes ?? []) if (id) vertexSet.add(id);
  for (const id of input.appOnlyNodes ?? []) if (id) vertexSet.add(id);
  for (const obs of bySource.values()) {
    vertexSet.add(obs.sourceServerId);
    for (const link of obs.links) {
      if (link.targetServerId) vertexSet.add(link.targetServerId);
    }
  }

  const vertices = [...vertexSet].sort();
  const appOnlyNodes = [...new Set((input.appOnlyNodes ?? []).filter(id => id && id !== input.selfServerId))].sort();
  const unverifiedSources = vertices.filter(id => !bySource.has(id));

  const edges: PaseoMeshEdge[] = [];
  const edgeMap = new Map<string, PaseoMeshEdge>();
  const adjacency = new Map<string, string[]>();
  const missingLinks: Array<{ from: string; to: string }> = [];
  const inactiveLinks: Array<{ from: string; to: string; status: PaseoNodeStatus }> = [];
  let relayEdgeCount = 0;

  for (const from of vertices) {
    const obs = bySource.get(from);
    const out: string[] = [];
    adjacency.set(from, out);

    const grouped = new Map<string, PaseoDirectoryLink[]>();
    if (obs) {
      for (const link of obs.links) {
        if (!link.targetServerId || link.targetServerId === from) continue;
        const list = grouped.get(link.targetServerId);
        if (list) list.push(link);
        else grouped.set(link.targetServerId, [link]);
      }
    }

    for (const to of vertices) {
      if (from === to) continue;
      let edge: PaseoMeshEdge;
      if (!obs) {
        edge = { from, to, status: "unknown", routeKind: "unknown" };
      } else {
        const matches = grouped.get(to);
        if (!matches || matches.length === 0) {
          edge = { from, to, status: "missing", routeKind: "unknown", observedVia: obs.observedVia };
          missingLinks.push({ from, to });
        } else {
          const chosen = selectWorstLink(matches);
          const status: PaseoEdgeStatus = !chosen.enabled ? "disabled" :
            chosen.errorCode === "server_id_mismatch" || chosen.errorCode === "authentication_failed" ? "error" : chosen.status;
          edge = { from, to, status, routeKind: chosen.routeKind, observedVia: obs.observedVia };
          if (status === "online") {
            out.push(to);
            if (chosen.routeKind === "relay") relayEdgeCount++;
          } else {
            inactiveLinks.push({ from, to, status });
          }
        }
      }
      if (edges.length < 2048) edges.push(edge);
      edgeMap.set(`${from}\0${to}`, edge);
    }
  }

  const asymmetricLinks: Array<{ from: string; to: string }> = [];
  for (const edge of edges) {
    if (edge.status !== "online") continue;
    const reverse = edgeMap.get(`${edge.to}\0${edge.from}`);
    if (!reverse || reverse.status !== "online") asymmetricLinks.push({ from: edge.from, to: edge.to });
  }

  const singlePointsOfFailure: string[] = [];
  if (vertices.length >= 3) {
    const baseline = reachablePairs(vertices, adjacency);
    for (const candidate of vertices) {
      const remaining = reachablePairs(vertices, adjacency, candidate);
      let breaksPath = false;
      for (const pair of baseline) {
        const sep = pair.indexOf("\0");
        const a = pair.slice(0, sep);
        const b = pair.slice(sep + 1);
        if (a === candidate || b === candidate) continue;
        if (!remaining.has(pair)) {
          breaksPath = true;
          break;
        }
      }
      if (breaksPath) singlePointsOfFailure.push(candidate);
    }
  }

  const noUnverified = unverifiedSources.length === 0 && appOnlyNodes.length === 0;
  const fullMesh = vertices.length >= 2 && noUnverified && missingLinks.length === 0 && inactiveLinks.length === 0;
  const survivesAnySingleLoss =
    vertices.length >= 3 &&
    noUnverified &&
    vertices.every(candidate => isStronglyConnected(vertices, adjacency, candidate));
  const hasAnyOnline = [...adjacency.values()].some(list => list.length > 0);

  let verdict: PaseoMeshTopology["verdict"];
  if (fullMesh && vertices.length >= 3) verdict = "full-mesh";
  else if (fullMesh && vertices.length === 2) verdict = "two-node-link";
  else if (survivesAnySingleLoss) verdict = "redundant";
  else if (singlePointsOfFailure.length > 0) verdict = "partial-spof";
  else if (vertices.length <= 1 && appOnlyNodes.length === 0) verdict = "single-node";
  else if (vertices.length >= 2 && !hasAnyOnline && unverifiedSources.length < vertices.length) verdict = "disconnected";
  else verdict = "incomplete";

  return {
    edges,
    topology: {
      verdict,
      vertices: vertices.slice(0, 256),
      fullMesh,
      survivesAnySingleLoss,
      singlePointsOfFailure: singlePointsOfFailure.slice(0, 256),
      missingLinks: missingLinks.slice(0, 2048),
      asymmetricLinks: asymmetricLinks.slice(0, 2048),
      inactiveLinks: inactiveLinks.slice(0, 2048),
      unverifiedSources: unverifiedSources.slice(0, 256),
      appOnlyNodes: appOnlyNodes.slice(0, 256),
      relayEdgeCount,
    },
  };
}
