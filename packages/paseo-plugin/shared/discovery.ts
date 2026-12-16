import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const unavailable = z.object({
  ready: z.literal(false),
  error: z.object({ code: z.string(), message: z.string(), status: z.number().int().optional() }),
});
const ready = z.object({ ready: z.literal(true), localPeerId: z.string() });

export const statusRpc = defineRpc({
  name: "mesh.status",
  input: z.strictObject({}),
  output: z.discriminatedUnion("ready", [
    ready.extend({
      zone: z.enum(["public", "mesh", "both", "offline"]).optional(),
      orgLocked: z.boolean().optional(),
      providerCount: z.int().nonnegative().optional(),
      meshModelCount: z.int().nonnegative().optional(),
      zoneError: unavailable.shape.error.optional(),
    }), unavailable,
  ]),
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
  output: z.discriminatedUnion("ready", [
    ready.extend({ peers: z.array(peer) }),
    unavailable.extend({ peers: z.tuple([]) }),
  ]),
});

export type Peer = z.output<typeof peer>;
export const workerRpc = defineRpc({
  name: "mesh.worker",
  input: z.strictObject({ peerId: z.string().min(1), service: z.string().min(1) }),
  output: z.object({
    peerId: z.string(), runtime: z.string(), supportsNativePairing: z.boolean(),
    allowlistedProjects: z.array(z.object({ projectId: z.string(), name: z.string() })),
    placement: z.object({ providers: z.array(z.object({ id: z.string() })) }).optional(),
  }),
});
