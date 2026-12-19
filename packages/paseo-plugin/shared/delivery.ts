import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.strictObject({ projectId: id, workspaceId: id });
const source = z.object({ path: z.string(), lines: z.array(z.int().positive()) });
const record = source.extend({ revision: z.string(), id, digest });
export const deliveryRpc = defineRpc({
  name: "mesh.delivery", input: scope,
  output: z.object({
    project: z.string(), revision: z.string(), fingerprint: digest, scannedAt: z.number(),
    documents: z.array(z.object({ path: z.string(), headings: z.array(z.object({ line: z.number(), title: z.string() })) })),
    items: z.array(z.object({ id, name: z.string(), destination: z.string(), verdict: z.string(),
      sources: z.array(source), state: z.enum(["linked", "review", "present", "missing"]), previous: record.optional() })),
    history: z.array(record),
  }),
});
export type DeliveryScan = z.output<typeof deliveryRpc.output>;
export const linkSourceRpc = defineRpc({
  name: "mesh.link-source",
  input: scope.extend({ fingerprint: digest, id, path: z.string().max(512), lines: z.array(z.int().positive()).max(64) }),
  output: z.object({ saved: z.boolean() }),
});
export const draftMilestonesRpc = defineRpc({
  name: "mesh.draft-milestones",
  input: scope.extend({ fingerprint: digest, teamId: id, revision: z.string().min(1).max(128), lead: id, ids: z.array(id).min(1).max(6) }),
  output: z.object({ runId: z.uuid() }),
});
