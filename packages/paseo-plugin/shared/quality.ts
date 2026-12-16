import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const inspectionCell = "inspection";
const runId = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const previewFiles = 100;
export const previewBytes = 32768;
export const changesRpc = defineRpc({
  name: "mesh.review-changes",
  input: z.strictObject({ runId, revision: z.int().positive(), candidateDigest: digest, projectId: z.string().min(1).max(128) }),
  output: z.object({
    base: commit, head: commit, patch: z.string().max(previewBytes), files: z.int().min(0).max(previewFiles),
    omitted: z.boolean(), truncated: z.boolean(),
  }),
});
export const combineRpc = defineRpc({
  name: "mesh.combine",
  input: z.strictObject({ runId, revision: z.int().positive(), digest }),
  output: z.object({ head: commit }),
});
export const acceptOutputRpc = defineRpc({
  name: "mesh.accept-output",
  input: z.strictObject({ runId, revision: z.int().positive(), taskId: z.string(), meshTaskId: z.string(),
    head: commit, reviewDigest: digest }),
  output: z.object({ accepted: z.literal(true) }),
});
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
        id: digest, title: z.string(), status: z.string(), invalidated: z.boolean().optional(),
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

export const resultRpc = defineRpc({
  name: "mesh.run-result",
  input: z.strictObject({ runId, revision: z.int().positive() }),
  output: z.object({
    runId, revision: z.int().positive(), goal: z.string(), lead: z.string(), owner: z.string(),
    verified: z.boolean(), next: z.string(), releaseAuthorized: z.literal(false), candidateDigest: digest.optional(),
    cost: z.object({ amount: z.number().nonnegative(), currency: z.string() }).nullable(),
    risks: z.array(z.string()), decisions: z.array(z.string()),
    attempts: z.array(z.object({ taskId: z.string(), id: z.string(), peer: z.string(), state: z.string() })),
    criteria: z.array(z.object({
      title: z.string(), taskId: z.string(), projectId: z.string(), attempt: z.string().optional(),
      head: z.string().optional(), base: z.string().optional(), verdict: z.string(), receipt: z.string().optional(),
      invalidated: z.boolean().optional(),
      artifacts: z.array(z.object({ kind: z.string(), id: z.string(), digest, size: z.int().nonnegative().optional() })),
    })),
  }),
});
