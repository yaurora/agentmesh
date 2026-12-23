import { z } from "zod";

export const SERVER_ID_RE = /^[\w-][\w.-]{0,127}$/;
export const serverIdSchema = z.string().regex(SERVER_ID_RE);

export const paseoNodeStatusSchema = z.enum(["online", "offline", "connecting", "disabled", "error"]);
export const paseoNodeLinkKindSchema = z.enum(["self", "daemon-linked", "peer-observed", "app-only"]);
export const paseoEdgeStatusSchema = z.enum(["online", "offline", "connecting", "disabled", "error", "missing", "unknown"]);
export const paseoRouteKindSchema = z.enum(["relay", "tailscale", "direct", "unknown"]);
export const paseoEdgeSourceSchema = z.enum(["daemon", "app"]);

export const providerCapabilitySchema = z.strictObject({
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
  providers: z.array(providerCapabilitySchema).max(64),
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
  capabilities: paseoNodeCapabilitiesSchema.optional(),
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

export type PaseoNodeStatus = z.infer<typeof paseoNodeStatusSchema>;
export type PaseoNodeLinkKind = z.infer<typeof paseoNodeLinkKindSchema>;
export type PaseoEdgeStatus = z.infer<typeof paseoEdgeStatusSchema>;
export type PaseoRouteKind = z.infer<typeof paseoRouteKindSchema>;
export type PaseoEdgeSource = z.infer<typeof paseoEdgeSourceSchema>;
export type PaseoHostErrorCode = z.infer<typeof paseoHostErrorCodeSchema>;
export type PaseoHostIssue = z.infer<typeof paseoHostIssueSchema>;
export type ProviderCapability = z.infer<typeof providerCapabilitySchema>;
export type PaseoProjectKind = z.infer<typeof paseoProjectKindSchema>;
export type PaseoProjectSummary = z.infer<typeof paseoProjectSummarySchema>;
export type PaseoNodeCapabilities = z.infer<typeof paseoNodeCapabilitiesSchema>;
export type PaseoNodeEntry = z.infer<typeof paseoNodeEntrySchema>;
export type PaseoDirectoryLink = z.infer<typeof paseoDirectoryLinkSchema>;
export type PaseoDirectoryObservation = z.infer<typeof paseoDirectoryObservationSchema>;
export type PaseoMeshEdge = z.infer<typeof paseoMeshEdgeSchema>;
export type PaseoMeshVerdict = z.infer<typeof paseoMeshVerdictSchema>;
export type PaseoMeshTopology = z.infer<typeof paseoMeshTopologySchema>;

export function sanitizePaseoHostName(label: string | null | undefined, fallback: string): string {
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

/** Classify a Paseo target description without ever retaining or returning the address. */
export function classifyRouteKind(targetDescription: string | null | undefined): PaseoRouteKind {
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
  ...Object.keys(providerCapabilitySchema.shape),
].sort();

function textOrder(a?: string, b?: string): number {
  if (a === b) return 0;
  if (!a || !b) return a ? -1 : 1;
  return a < b ? -1 : 1;
}

// Select a whole source record. Never pair a registration with another route's availability or snapshot.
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
  // Ignore duplicate_host shadow registrations when a non-duplicate registration owns the same serverId.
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
    // A registration only identifies repeated unresolved observations within its own source.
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

export function mergePaseoNodes(input: {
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
