import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

// Read old journals only to keep unconfirmed external writes fenced after an upgrade.
const id = z.string().regex(/^[\w-][\w.-]{0,255}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const kind = z.enum(["push", "pr", "merge", "deploy", "rollback"]);
const receiptSchema = z.strictObject({ operationId: digest, id, status: z.enum(["accepted", "rejected"]) });
const sample = z.object({
  operationId: digest, sequence: z.int().positive(), evidenceId: id, environment: id, artifactDigest: digest,
  since: z.int().positive(), observedAt: z.int().positive(), status: z.enum(["healthy", "regression", "unknown"]),
  symptom: z.enum(["latency", "unavailable", "errors", "other"]).optional(),
});
const reproduction = z.object({
  operationId: digest, readOnly: z.literal(true), isolated: z.literal(true),
  criterionId: id, evidenceId: id, correctiveRunId: id.optional(), confirmed: z.boolean(),
});
const recordSchema = z.strictObject({
  operationId: digest, runId: id, actionId: id, projectId: id, candidateDigest: digest, operatorId: id,
  kind, environment: id.optional(), actionDigest: digest, approvalDigest: digest, approvedAt: z.int().positive(),
  receipt: receiptSchema.optional(), observation: sample.optional(), reproduction: reproduction.optional(),
}).refine(r => !r.receipt || r.receipt.operationId === r.operationId);
type RecordEntry = z.infer<typeof recordSchema>;

export class PendingEffects {
  private constructor(private readonly history: RecordEntry[]) {}

  pendingEffect(runId: string, projectId: string) {
    const row = this.history.find(r => r.runId === runId && r.projectId === projectId);
    if (row) return { operationId: row.operationId, kind: row.kind, owner: row.operatorId, projectId };
  }

  static async open(dir: string) {
    const text = await readFile(join(dir, "releases.json"), "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    return new PendingEffects(z.array(recordSchema).parse(JSON.parse(text)).filter(row => !row.receipt));
  }
}
