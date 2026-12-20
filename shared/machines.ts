import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const peerId = z.string().regex(/^[\w-]{1,128}$/);
const serviceName = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const serverId = z.string().regex(/^[\w-][\w.-]{0,127}$/);

export const meshMachineSchema = z.strictObject({
  local: peerId,
  peerId,
  serverId: serverId.optional(),
  name: z.string().min(1).max(128),
  service: serviceName,
  introducedAt: z.number().int().nonnegative(),
  introducedBy: z.enum(["registry", "notification", "migrated"]),
  disconnected: z.boolean().optional(),
  projects: z.array(z.string().regex(/^[\w.-]{1,128}$/)).max(256).optional(),
  executionProjects: z.array(z.string().regex(/^[\w.-]{1,128}$/)).max(256).optional(),
  skills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).optional(),
  verifiedAt: z.number().int().nonnegative().optional(),
});

export const removedMachineSchema = z.strictObject({
  local: peerId,
  peerId,
  removedAt: z.number().int().nonnegative(),
  by: peerId,
});

export const introNotificationSchema = z.strictObject({
  local: peerId,
  peerId,
  serverId: serverId.optional(),
  name: z.string().min(1).max(128),
  service: serviceName,
  requestId: z.uuid(),
  receivedAt: z.number().int().nonnegative(),
});

export type MeshMachine = z.output<typeof meshMachineSchema>;
export type RemovedMachine = z.output<typeof removedMachineSchema>;
export type PendingIntro = z.output<typeof introNotificationSchema>;

export const paseoHostLimit = 128;

// A label may contain an endpoint. Never display that or a target description.
export function paseoDisplayName(label: string | null | undefined, fallback: string) {
  const name = label?.trim();
  return name && name.length <= 80 && /^[\p{L}\p{M}\p{N} _()-]+$/u.test(name) ? name : fallback;
}

// Read-only observations. No peer, server, route, grant or registration IDs cross the wire.
export const paseoHostsRpc = defineRpc({
  name: "mesh.paseo-hosts",
  input: z.strictObject({}),
  output: z.strictObject({
    observedAt: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    hosts: z.array(z.strictObject({
      key: z.string().length(64),
      name: z.string().min(1).max(80),
      status: z.enum(["online", "offline", "connecting", "disabled", "error"]),
    })).max(paseoHostLimit),
  }),
});

export const machinesRpc = defineRpc({
  name: "mesh.machines",
  input: z.strictObject({ local: peerId }),
  output: z.strictObject({
    localPeerId: peerId,
    machines: z.array(meshMachineSchema),
    removed: z.array(removedMachineSchema),
    pendingIntros: z.array(introNotificationSchema),
  }),
});

/** Strict schema ensures credentials, daemon passwords, relay keys, or pairing URLs are never accepted. */
export const introduceMachineRpc = defineRpc({
  name: "mesh.introduce-machine",
  input: z.strictObject({
    local: peerId,
    peerId,
    serverId: serverId.optional(),
    name: z.string().min(1).max(128).optional(),
    service: serviceName.optional(),
    method: z.enum(["registry", "notification", "migrated"]).default("registry"),
  }),
  output: meshMachineSchema,
});

export const requestIntroRpc = defineRpc({
  name: "mesh.request-intro",
  input: z.strictObject({
    local: peerId,
    peerId,
    serverId,
    name: z.string().min(1).max(128).optional(),
    service: serviceName.optional(),
  }),
  output: z.strictObject({ peerId, requestId: z.uuid() }),
});

export const acceptIntroRpc = defineRpc({
  name: "mesh.accept-intro",
  input: z.strictObject({
    local: peerId,
    peerId,
    requestId: z.uuid(),
  }),
  output: meshMachineSchema,
});

export const removeMachineRpc = defineRpc({
  name: "mesh.remove-machine",
  input: z.strictObject({
    local: peerId,
    peerId,
  }),
  output: removedMachineSchema,
});

export const manifestRpc = defineRpc({
  name: "mesh.manifest",
  input: z.strictObject({}),
  output: z.strictObject({
    peerId,
    os: z.string(),
    arch: z.string(),
    hardware: z.array(z.string()),
    providers: z.array(z.strictObject({
      id: z.string(),
      ready: z.boolean(),
      models: z.array(z.string()),
      modes: z.array(z.string()),
      defaultModel: z.string().optional(),
    })),
    tools: z.array(z.string()),
    skills: z.array(z.string()),
    repositories: z.array(z.string()),
    load: z.strictObject({ active: z.number().int().min(0), max: z.number().int().min(1) }),
    allowClone: z.boolean(),
    updatedAt: z.number().int().nonnegative(),
  }),
});

export const configureMachineRpc = defineRpc({
  name: "mesh.configure-machine",
  input: meshMachineSchema.pick({ local: true, peerId: true, projects: true, executionProjects: true, skills: true, disconnected: true }),
  output: z.strictObject({ saved: z.literal(true) }),
});
