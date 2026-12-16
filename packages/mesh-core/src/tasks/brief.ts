import { z } from "zod";

const secret = /(?:bearer\s+\S|\b(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|password|secret)["']?\s*[:=]\s*\S|-----BEGIN [^-]*PRIVATE KEY|\b(?:gh[pousr]_|github_pat_|AKIA|sk-|amw_(?:llm|proxy)_)[a-z0-9_-]{8,}|:\/\/[^\s/]+:[^\s/]+@)/i;
export function plainText(text: string) {
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && !secret.test(text)
    && Buffer.from(text).toString("utf8") === text;
}

// A bounded, explicit worker handoff. No transcript, permission or session fields.
const note = z.string().trim().min(1).max(320).regex(/^[^\x00-\x1f]+$/).refine(plainText);
const notes = z.array(note).max(12);
const id = z.string().regex(/^[\w-][\w.-]{0,127}$/).refine(plainText);
export const briefNotes = z.strictObject({
  decisions: z.array(z.strictObject({ decision: note, rationale: note })).max(12),
  inputs: notes, checks: z.array(z.strictObject({ input: note, result: note })).max(12),
  questions: notes, effects: notes, nextAction: note, omissions: notes,
});
export const intent = z.strictObject({
  goal: note, task: note, criteria: z.array(note).max(32),
});
export const handoffBrief = z.strictObject({
  ...intent.shape, ...briefNotes.shape,
  coordinator: id, source: id, repositoryId: id, projectId: id,
  assignment: z.strictObject({ runId: z.uuid(), taskId: id, revision: z.int().positive() }),
  attempt: id, capturedAt: z.iso.datetime(), seq: z.int().nonnegative(),
  milestones: z.array(id).max(32),
});
export type HandoffBrief = z.infer<typeof handoffBrief>;
