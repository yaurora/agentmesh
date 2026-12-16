import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const releasePreview = defineRpc({
  name: "mesh.release-preview",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive() }),
  output: z.strictObject({
    status: z.enum(["unverified", "blocked", "verified"]),
    drafts: z.array(z.strictObject({
      projectId: z.string(), title: z.string(), branch: z.string(), body: z.string(),
      base: commit, head: commit, candidateDigest: z.string().regex(/^[a-f0-9]{64}$/), ready: z.boolean(),
    })),
  }),
});
