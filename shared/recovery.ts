import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const task = z.strictObject({ runId: z.uuid(), revision: z.int().positive(), taskId: id, meshTaskId: id });
export const destination = z.strictObject({ peerId: id, projectId: id, provider: id });
const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const note = z.string().min(1).max(320);
const notes = z.array(note).max(12);
const brief = z.object({
  goal: note, task: note, criteria: z.array(note).max(32),
  decisions: z.array(z.object({ decision: note, rationale: note })).max(12),
  checks: z.array(z.object({ input: note, result: note })).max(12),
  inputs: notes, questions: notes, effects: notes, omissions: notes,
  nextAction: note, milestones: z.array(id).max(32),
});
const checkpoint = z.object({
  capturedAt: z.iso.datetime().optional(), acknowledgedAt: z.iso.datetime().optional(), omissions: notes.optional(),
  base: commit, tree: commit, digest: z.string().regex(/^[0-9a-f]{64}$/), availability: z.enum(["local", "portable"]),
});
export const recoveryRpc = defineRpc({
  name: "mesh.recovery",
  input: z.discriminatedUnion("action", [
    task.extend({ action: z.literal("capture") }),
    task.extend({ action: z.literal("inspect") }),
    task.extend({ action: z.literal("destinations") }),
    task.extend({ action: z.literal("prepare"), destination }),
    task.extend({ action: z.literal("confirm"), destination, planId: z.uuid(), effectsResolved: z.literal(true) }),
  ]),
  output: z.discriminatedUnion("status", [
    checkpoint.extend({ status: z.literal("saved") }),
    checkpoint.extend({ status: z.literal("inspected"), brief }),
    z.object({ status: z.literal("eligible"), destinations: z.array(destination),
      issues: z.array(z.enum(["denied", "unavailable"])) }),
    checkpoint.extend({ status: z.literal("prepared"), destination, planId: z.uuid(), previousPeer: id,
      remainingChecks: z.array(note).max(32), effects: notes, uncovered: z.boolean() }),
    z.object({ status: z.literal("started"), meshTaskId: id }),
    z.object({ status: z.literal("blocked"), reason: z.string() }),
  ]),
});
export type RecoveryAction = z.output<typeof recoveryRpc.input>;
