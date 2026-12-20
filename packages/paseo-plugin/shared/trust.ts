import { meshMachineSchema } from "./machines";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { grant } from "./projects";

const local = z.string().regex(/^[\w-]{1,128}$/);
const service = z.string().regex(/^[\w-][\w.-]{0,127}$/);
export const trustLevels = ["approval", "unattended"] as const;
const level = z.enum(trustLevels);
const link = z.object({
  peerId: local, service, state: z.enum(["connected", "denied", "offline", "trusted"]), at: z.number(), validFor: z.number().min(0).max(30000),
  projects: z.array(local), level, phase: z.enum(["none", "incoming", "outgoing", "accepted", "mutual"]), name: z.string(),
  requestId: z.uuid().optional(), history: z.array(z.object({ event: z.string(), at: z.number() })),
  /** Local projects whose Git remote matches one of the requester's projects. */
  suggested: z.array(local),
});
const project = z.object({ id: local, name: z.string() });
export const linksRpc = defineRpc({
  name: "mesh.links", input: z.strictObject({ local }),
  output: z.object({ members: z.array(meshMachineSchema).optional(), removed: z.array(local).optional(),
    localAccess: z.record(local, grant).optional(),
    approved: z.array(z.string()).optional(), links: z.array(link), projects: z.array(project), projectsUnavailable: z.boolean(), unattended: z.boolean() }),
});
export const trustRpc = defineRpc({
  name: "mesh.trust",
  input: z.strictObject({
    local, peerId: local, service, action: z.enum(["connect", "check", "request", "approve", "decline", "revoke", "access"]),
    requestId: z.uuid().optional(), projects: z.array(local).max(256).optional(), level: level.optional(),
  }),
  output: link,
});
export type Link = z.output<typeof link>;
export type SharedProject = z.output<typeof project>;
export type TrustLevel = z.output<typeof level>;
