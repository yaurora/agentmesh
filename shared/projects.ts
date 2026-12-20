import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-]{1,128}$/);
const path = z.string().trim().min(1).max(4096).regex(/^[^\0\r\n]+$/);
const repository = z.strictObject({
  projectId: id, path, name: z.string(), branch: z.string().optional(), remote: z.string().optional(),
});
export const bindProjectRpc = defineRpc({
  name: "mesh.bind-project",
  input: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("link"), path }),
    z.strictObject({ action: z.literal("create"), path }),
    z.strictObject({ action: z.literal("clone"), path, url: z.url().max(2048).refine(value => {
      let url: URL;
      try { url = new URL(value); } catch { return false; }
      return url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname !== "/";
    }) }),
  ]),
  output: repository,
});
export const repositoryRpc = defineRpc({
  name: "mesh.repository", input: z.strictObject({ projectId: id }), output: repository,
});
export const grant = z.enum(["none", "read", "run"]);
export type Grant = z.infer<typeof grant>;
export const projectAccessRpc = defineRpc({
  name: "mesh.project-access",
  input: z.strictObject({
    local: id, projectId: id, edits: z.array(z.strictObject({ peerId: id, before: grant, after: grant })).min(1).max(257),
  }),
  output: z.strictObject({ ok: z.literal(true) }),
});
