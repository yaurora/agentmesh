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

function preferSnapshot(next: PaseoNodeCapabilities, prior: PaseoNodeCapabilities | undefined): boolean {
  if (!prior) return true;
  const count = next.providers.length;
  const previousCount = prior.providers.length;
  if ((count > 0) !== (previousCount > 0)) return count > 0;
  return next.observedAt > prior.observedAt || (next.observedAt === prior.observedAt && count > previousCount);
}

export function mergeClientPaseoNodes(input: {
  self: PaseoNodeEntry;
  daemonHosts: readonly PaseoNodeEntry[];
  appHosts?: readonly PaseoNodeEntry[];
}): PaseoNodeEntry[] {
  const self: PaseoNodeEntry = { ...input.self, linkKind: "self", status: "online", enabled: true };
  const peers: PaseoNodeEntry[] = [];
  const servers = new Map<string, PaseoNodeEntry>();
  const registrations = new Map<string, PaseoNodeEntry>();
  if (self.serverId !== null) servers.set(self.serverId, self);

  function add(host: PaseoNodeEntry, linkKind: "daemon-linked" | "app-only") {
    // Registration IDs only deduplicate repeated observations of an unresolved registration.
    const index = host.serverId === null ? registrations : servers;
    const key = host.serverId ?? host.registrationId;
    const prior = key === undefined ? undefined : index.get(key);
    if (!prior) {
      const entry = { ...host, linkKind };
      peers.push(entry);
      if (key !== undefined) index.set(key, entry);
      return;
    }

    prior.name ||= host.name;
    if (host.hostId && (linkKind === "app-only" || !prior.hostId)) prior.hostId = host.hostId;
    if (host.capabilities && preferSnapshot(host.capabilities, prior.capabilities)) prior.capabilities = host.capabilities;
    if (prior === self) return;
    if (linkKind === "daemon-linked" && host.registrationId) prior.registrationId ??= host.registrationId;
    if (statusPriority[host.status] > statusPriority[prior.status]) prior.status = host.status;
    prior.enabled ||= host.enabled;
  }

  // Daemon records own the link, registration and display name. App records can enrich them.
  for (const host of input.daemonHosts) add(host, "daemon-linked");
  for (const host of input.appHosts ?? []) add(host, "app-only");

  peers.sort((a, b) => statusPriority[b.status] - statusPriority[a.status] ||
    Number(a.linkKind === "app-only") - Number(b.linkKind === "app-only") ||
    a.name.localeCompare(b.name) ||
    (a.serverId ?? a.registrationId ?? "").localeCompare(b.serverId ?? b.registrationId ?? ""));
  return [self, ...peers];
}
