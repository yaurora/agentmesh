import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const paseoNodeStatusSchema = z.enum(["online", "offline", "connecting", "disabled", "error"]);
export const paseoNodeLinkKindSchema = z.enum(["self", "daemon-linked", "app-only"]);

export const paseoProviderCapabilitySchema = z.strictObject({
  id: z.string().regex(/^[\w.-]{1,64}$/),
  ready: z.boolean(),
  models: z.array(z.string().regex(/^[\w.:/-]{1,128}$/)).max(128),
  modes: z.array(z.string().regex(/^[\w.-]{1,64}$/)).max(32),
  defaultModel: z.string().regex(/^[\w.:/-]{1,128}$/).optional(),
});

export const paseoNodeCapabilitiesSchema = z.strictObject({
  os: z.string().regex(/^[\w.-]{1,64}$/).optional(),
  arch: z.string().regex(/^[\w.-]{1,64}$/).optional(),
  providers: z.array(paseoProviderCapabilitySchema).max(64),
  projectCount: z.number().int().nonnegative().max(10_000),
  observedAt: z.number().int().nonnegative(),
  error: z.string().min(1).max(240).optional(),
});

export const paseoNodeEntrySchema = z.strictObject({
  serverId: z.string().regex(/^[\w-][\w.-]{0,127}$/).nullable(),
  registrationId: z.string().min(1).max(128).optional(),
  hostId: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(80),
  status: paseoNodeStatusSchema,
  enabled: z.boolean(),
  linkKind: paseoNodeLinkKindSchema,
  capabilities: paseoNodeCapabilitiesSchema.optional(),
});

export type PaseoNodeStatus = z.infer<typeof paseoNodeStatusSchema>;
export type PaseoNodeLinkKind = z.infer<typeof paseoNodeLinkKindSchema>;
export type PaseoProviderCapability = z.infer<typeof paseoProviderCapabilitySchema>;
export type PaseoNodeCapabilities = z.infer<typeof paseoNodeCapabilitiesSchema>;
export type PaseoNodeEntry = z.infer<typeof paseoNodeEntrySchema>;

export const paseoNodesRpc = defineRpc({
  name: "mesh.paseo-nodes",
  input: z.strictObject({ includeCapabilities: z.boolean().default(true) }),
  output: z.strictObject({
    observedAt: z.number().int().nonnegative(),
    total: z.number().int().nonnegative().optional(),
    self: paseoNodeEntrySchema,
    nodes: z.array(paseoNodeEntrySchema).max(129),
  }),
});

export function sanitizeClientPaseoHostName(label: string | null | undefined, fallback: string): string {
  if (!label || /\p{Cc}/u.test(label)) return fallback;
  const name = label.trim();
  return name.length <= 80 && /^[\p{L}\p{M}\p{N} _()·-]+$/u.test(name) ? name : fallback;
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

function selectRoutes(hosts: readonly PaseoNodeEntry[], linkKind: "daemon-linked" | "app-only") {
  const routes = new Map<string | symbol, PaseoNodeEntry>();
  for (const host of hosts) {
    // A registration only identifies repeated unresolved observations within its own source.
    const key = host.serverId ?? (host.registrationId ? ":" + host.registrationId : Symbol());
    const candidate = { ...host, linkKind };
    const prior = routes.get(key);
    if (!prior || compareRoutes(candidate, prior) < 0) routes.set(key, candidate);
  }
  return routes;
}

export function mergeClientPaseoNodes(input: {
  self: PaseoNodeEntry;
  daemonHosts: readonly PaseoNodeEntry[];
  appHosts?: readonly PaseoNodeEntry[];
}): PaseoNodeEntry[] {
  const self: PaseoNodeEntry = { ...input.self, linkKind: "self", status: "online", enabled: true };
  const daemon = selectRoutes(input.daemonHosts, "daemon-linked");
  const app = selectRoutes(input.appHosts ?? [], "app-only");
  if (self.serverId !== null) daemon.delete(self.serverId);

  const peers = [...daemon.values()];
  for (const host of app.values()) {
    const target = host.serverId === null ? undefined :
      host.serverId === self.serverId ? self : daemon.get(host.serverId);
    if (!target) {
      peers.push(host);
      continue;
    }
    if (host.hostId) target.hostId = host.hostId;
    target.name ||= host.name;
  }

  peers.sort((a, b) => statusPriority[b.status] - statusPriority[a.status] ||
    Number(a.linkKind === "app-only") - Number(b.linkKind === "app-only") ||
    a.name.localeCompare(b.name) ||
    (a.serverId ?? a.registrationId ?? "").localeCompare(b.serverId ?? b.registrationId ?? "") ||
    textOrder(a.serverId ?? undefined, b.serverId ?? undefined) || compareRoutes(a, b));
  return [self, ...peers];
}
