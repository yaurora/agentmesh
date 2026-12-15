import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Paseo 0.21.3 restricts RPC names to lowercase identifiers.
export const respondPermissionRpc = defineRpc({
  name: "mesh.respond-permission",
  input: z.strictObject({
    meshTaskId: z.string().min(1).max(256),
    permissionId: z.string().min(1).max(256),
    decision: z.enum(["allow", "deny"]),
    reason: z.string().min(1).max(4000).optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true) }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});
