import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const scope = z.strictObject({ runId: z.uuid(), revision: z.int().positive(), previous: id });
const brief = scope.extend({
  next: id, goal: z.string().max(120),
  assignments: z.array(z.object({
    id, title: z.string(), role: z.string(), peer: id, attempt: id.optional(), state: z.string(),
    acceptedHead: z.string().optional(), waiting: z.array(id), questions: z.array(z.string()),
    decision: z.string().optional(), nextAction: z.string(),
  })).max(128),
});

export const leadRpc = defineRpc({
  name: "mesh.lead",
  input: z.discriminatedUnion("action", [
    scope.extend({ action: z.literal("candidates") }),
    scope.extend({ action: z.literal("review"), next: id }),
    scope.extend({ action: z.literal("confirm"), confirmation: z.uuid() }),
  ]),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("candidates"), candidates: z.array(z.object({ id, title: z.string() })) }),
    z.object({ status: z.literal("reviewed"), brief, confirmation: z.uuid() }),
    z.object({ status: z.literal("changed"), lead: id, delivered: z.boolean() }),
    z.object({ status: z.literal("blocked"), reason: z.string() }),
  ]),
});
export type LeadAction = z.input<typeof leadRpc.input>;
