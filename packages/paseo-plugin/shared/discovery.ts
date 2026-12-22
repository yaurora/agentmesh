import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { paseoNodeEntrySchema, paseoNodesRpc } from "./paseo-nodes";

const unavailable = z.object({
  ready: z.literal(false),
  runtime: z.literal("paseo").optional(),
  error: z.object({ code: z.string(), message: z.string(), status: z.number().int().optional() }),
});
const ready = z.object({ ready: z.literal(true), localPeerId: z.string(), runtime: z.literal("private").optional() });
const native = z.object({ ready: z.literal(true), runtime: z.literal("paseo"), self: paseoNodeEntrySchema });

export const statusRpc = defineRpc({
  name: "mesh.status",
  input: z.strictObject({}),
  output: z.union([native, ready, unavailable]),
});

const type = z.enum(["mcp", "a2a", "acp", "inference", "egress"]);
const labels = z.record(z.string(), z.string());
const peer = z.object({
  peerId: z.string(),
  labels,
  services: z.array(z.object({ name: z.string(), type })),
});

export const peersRpc = defineRpc({
  name: "mesh.peers",
  input: z.strictObject({
    type: type.optional(),
    labels: labels.optional().describe("Require every label to match exactly."),
  }),
  output: z.union([
    // A Paseo server ID is not a Google peer ID or an advertised service.
    paseoNodesRpc.output.extend({ ...native.shape, peers: z.tuple([]) }),
    ready.extend({ peers: z.array(peer) }),
    unavailable.extend({ peers: z.tuple([]) }),
  ]),
});

export type Peer = z.output<typeof peer>;
const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const mode = z.enum(["local", "portable"]);
export const workerInfo = z.object({
  peerId: id, runtime: id, supportsNativePairing: z.boolean(),
  providers: z.array(id).optional(), executionProjects: z.array(id).optional(),
  allowlistedProjects: z.array(z.object({ projectId: id, name: z.string().max(512) })),
  placement: z.object({
    bases: z.record(id, z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)).optional(),
    providers: z.array(z.object({ id, freeSlots: z.int().nonnegative().optional() })).max(256),
    tools: z.array(id).max(256).optional(), isolation: z.boolean().optional(), enforcesSpendLimit: z.boolean().optional(),
  }).optional(),
});
export const remoteInfo = workerInfo.extend({
  handoffs: z.array(z.object({ projectId: id, repositoryId: id, mode })).max(64).optional(),
});
export const workerRpc = defineRpc({
  name: "mesh.worker",
  input: z.strictObject({ peerId: id, service: id, includeBases: z.boolean().optional() }),
  output: z.union([z.object({ denied: z.literal(true) }), workerInfo.extend({
    handoffs: z.array(z.object({ projectId: id, remote: mode.optional(), local: mode.optional(), matched: z.boolean() })).optional(),
  })]),
});
export const matchWorkersRpc = defineRpc({
  name: "mesh.match-workers",
  input: z.strictObject({ serviceName: id, projectId: id, provider: id, tools: z.array(id).max(64).optional(),
    labels: z.record(id, z.string().max(256)).optional() }),
  output: z.object({
    workers: z.array(z.object({ peerId: id, provider: id, freeSlots: z.int().positive() })),
    excluded: z.array(z.object({ peerId: id, reason: z.string() })),
  }),
});

export type InspectedWorker = Exclude<z.output<typeof workerRpc.output>, { denied: true }>;
