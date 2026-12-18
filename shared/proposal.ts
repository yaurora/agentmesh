import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { commitId, writePaths } from "./events";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const text = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f]+$/);
const role = z.strictObject({
  id, role: text, title: text, check: text, os: id.optional(), writes: writePaths.min(1),
  peerId: id.optional(), provider: id.optional(), requires: z.array(id).max(32),
});
export type ProposedRole = z.output<typeof role>;
export const objective = z.strictObject({ title: text, projectId: id, baseCommit: commitId });
export const proposeRunRpc = defineRpc({
  name: "mesh.propose-run",
  input: objective.extend({ lead: id, runId: z.uuid().optional(), revision: z.int().positive().optional(), save: z.boolean().optional(),
    roles: z.array(role).min(1).max(32).optional() }),
  output: z.object({ runId: z.uuid(), blockers: z.array(z.string()),
    roles: z.array(role.extend({ reason: z.string() })) }),
});
