import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const respondPermissionRpc = defineRpc({
  name: "mesh.respond-permission",
  input: z.object({ meshTaskId: z.string(), permissionId: z.string(), decision: z.enum(["allow","deny"]), reason: z.string().optional() }),
  output: z.object({ ok: z.boolean() }),
});
