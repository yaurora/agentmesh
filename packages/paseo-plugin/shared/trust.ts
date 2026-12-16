import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const local = z.string().regex(/^[\w-]{1,128}$/);
const service = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const link = z.object({
  peerId: local, service, state: z.enum(["connected", "denied", "offline", "trusted"]), at: z.number(), validFor: z.number().min(0).max(30000),
  projects: z.array(local), phase: z.enum(["none", "incoming", "outgoing", "accepted", "mutual"]), name: z.string(),
  requestId: z.uuid().optional(), history: z.array(z.object({ event: z.string(), at: z.number() })),
});
export const linksRpc = defineRpc({
  name: "mesh.links", input: z.strictObject({ local }), output: z.object({ links: z.array(link), projects: z.array(local) }),
});
export const trustRpc = defineRpc({
  name: "mesh.trust", input: z.strictObject({ local, peerId: local, service, action: z.enum(["check", "request", "approve", "decline", "revoke", "access"]), requestId: z.uuid().optional(), projects: z.array(local).optional() }), output: link,
});
export type Link = z.output<typeof link>;
