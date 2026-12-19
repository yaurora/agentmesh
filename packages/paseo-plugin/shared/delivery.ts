import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
export const isDeliveryReview = (taskId: string) => taskId.startsWith("review.");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.strictObject({ projectId: id, workspaceId: id });
const source = z.object({ path: z.string(), lines: z.array(z.int().positive()) });
const record = source.extend({ revision: z.string(), id, digest });
const decision = z.enum(["approved", "changes-requested", "passed", "failed"]);
const note = z.string().trim().min(1).max(500);
export const reviewRecord = z.strictObject({
  id, decision, note, evidence: digest, fingerprint: digest, revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), at: z.int().positive(),
});
export const reviewMilestoneRpc = defineRpc({
  name: "mesh.review-milestone",
  input: scope.extend({ fingerprint: digest, id, decision, note }),
  output: z.object({ saved: z.boolean() }),
});
export const deliveryWorkspaceRpc = defineRpc({
  name: "mesh.delivery-workspace",
  input: z.strictObject({ projectId: id, preferred: id.optional() }),
  output: z.strictObject({ workspaceId: id.optional() }),
});
export const deliveryRpc = defineRpc({
  name: "mesh.delivery", input: scope,
  output: z.object({
    ready: z.boolean(), custom: z.boolean(), standardPath: z.string().optional(), dirty: z.boolean(),
    project: z.string(), revision: z.string(), fingerprint: digest, scannedAt: z.number(),
    documents: z.array(z.object({ path: z.string(), headings: z.array(z.object({ line: z.number(), title: z.string() })) })),
    items: z.array(z.object({ id, name: z.string(), destination: z.string(), verdict: z.string(),
      reviewTask: z.object({ id: id.refine(isDeliveryReview), path: z.string() }),
      kind: z.enum(["document", "tests"]), role: z.string(), criteria: z.array(z.string()), issues: z.array(z.string()),
      implementation: z.array(z.string()), dependsOn: z.array(id),
      traces: z.array(z.object({ id: z.string(), implementation: z.array(z.string()), tests: z.array(z.string()) })),
      review: reviewRecord.optional(), previousReview: reviewRecord.optional(),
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
  input: scope.extend({ fingerprint: digest, teamId: id, revision: z.string().min(1).max(128), lead: id, ids: z.array(id).min(1).max(24) }),
  output: z.object({ runId: z.uuid() }),
});

// Client previews and dispatch must choose the same team member for the pinned roster.
export function specialist<T extends { role?: string; requiredSkills: string[] }>(members: T[], role: string) {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/[-_]+/g, " ");
  const wanted = normalize(role);
  const exact = members.find(m => normalize(m.role ?? "") === wanted);
  const aliases: Record<string, RegExp> = {
    "business analyst": /^(business analyst|analyst|ba)$/,
    "product manager": /^(product owner|product manager|pm)$/,
    architect: /\barchitect(?:ure)?\b/,
    engineer: /\b(engineer|developer|implementation)\b/,
    qa: /\b(qa|test|testing|tester|quality assurance|verification)\b/,
  };
  const match = (value: string) => normalize(value) === wanted || aliases[wanted]?.test(normalize(value)) === true;
  return exact ?? members.find(m => m.requiredSkills.some(match)) ?? members.find(m =>
    match(m.role ?? "") && !(wanted === "engineer" && aliases.qa!.test(normalize(m.role ?? ""))));
}
