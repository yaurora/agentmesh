import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const inspectionCell = "inspection";
const runId = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const verdict = z.strictObject({
  runId, candidateDigest: digest, revision: z.int().positive(), criterionId: digest,
  action: z.enum(["passed", "failed"]),
});
export const qualityRpc = defineRpc({
  name: "mesh.quality",
  input: z.union([z.strictObject({ action: z.literal("inspect"), runId }), verdict]),
  output: z.union([
    z.object({ ready: z.literal(false), reason: z.string() }),
    z.object({
      ready: z.boolean(), candidateDigest: digest, revision: z.int().positive(),
      repositories: z.array(z.object({ projectId: z.string(), base: z.string(), head: z.string() })),
      criteria: z.array(z.object({
        id: digest, title: z.string(), status: z.string(),
        cells: z.array(z.object({
          id: z.string(), peerId: z.string(), checkId: z.string(), status: z.string(),
          result: z.object({ executionId: z.string(), finishedAt: z.number().optional(),
            artifacts: z.array(z.object({ id: z.string(), kind: z.string(), size: z.number(), digest })).optional(),
          }).optional(),
        })),
      })),
    }),
  ]),
});
export type QualityRequest = z.output<typeof qualityRpc.input>;
