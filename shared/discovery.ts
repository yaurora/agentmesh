import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { paseoNodeEntrySchema, paseoNodesRpc } from "./paseo-nodes";

const unavailable = z.object({
  ready: z.literal(false),
  runtime: z.literal("paseo"),
  error: z.object({ code: z.string(), message: z.string() }),
});

const native = z.object({
  ready: z.literal(true),
  runtime: z.literal("paseo"),
  self: paseoNodeEntrySchema,
});

export const statusRpc = defineRpc({
  name: "mesh.status",
  input: z.strictObject({}),
  output: z.union([native, unavailable]),
});

export const peersRpc = defineRpc({
  name: "mesh.peers",
  input: z.strictObject({ includeCapabilities: z.boolean().default(false) }),
  output: z.union([
    paseoNodesRpc.output.extend({ ...native.shape }),
    unavailable,
  ]),
});
