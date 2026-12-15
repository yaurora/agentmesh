import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const lessonKinds = ["decision", "fix", "test", "recovery", "incident"] as const;
export const lessonDays = 30;
export const lessonLifetime = lessonDays * 86_400_000;
export const maxClaim = 480;
const project = z.strictObject({ runId: z.uuid(), projectId: z.string().regex(/^[\w-][\w.-]{0,127}$/) });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const command = z.discriminatedUnion("action", [
  project.extend({ action: z.literal("inspect") }),
  project.extend({ action: z.literal("propose"), kind: z.enum(lessonKinds),
    claim: z.string().trim().min(1).max(maxClaim), digest, expiresAt: z.int().positive().max(8_640_000_000_000_000) }),
  project.extend({ action: z.enum(["approve", "revoke"]), id: z.uuid(), version: z.int().positive() }),
]);
const snapshot = z.object({
  source: z.object({ digest, head: z.string() }).nullable(),
  lessons: z.array(z.object({
    id: z.uuid(), kind: z.string(), claim: z.string(), version: z.int(), status: z.string(),
    reviewer: z.string().optional(), reviewedAt: z.int().optional(), expiresAt: z.int(),
    revisions: z.array(z.string()), sources: z.array(z.object({ id: z.string(), digest })),
  })),
  metrics: z.array(z.object({
    id: z.string(), name: z.string(), unit: z.string(), value: z.number().nullable(), event: z.string(),
    numerator: z.number().nullable(), denominator: z.number(), missing: z.number(), changeIds: z.array(z.string()),
  })),
  observedAt: z.int(), from: z.int(), windowMs: z.int(),
});
export type KnowledgeCommand = z.output<typeof command>;
export const knowledgeRpc = defineRpc({ name: "mesh.knowledge", input: command, output: snapshot });
