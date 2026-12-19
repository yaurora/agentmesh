import { z } from "zod";
import { scopePath } from "./scope.js";

const label = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f]+$/);
const key = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const documentPath = /\.(mdx?|rst|adoc|txt)$/i;
export const codePath = /\.(?:[cm]?[jt]sx?|go|py|rb|java|cs|rs|swift|kt|feature|cpp|c|h|php|vue)$/i;
const item = z.strictObject({
  id: key, name: label, role: label, kind: z.enum(["document", "tests"]).default("document"),
  path: scopePath.max(96), criteria: z.array(label).min(1).max(10),
  implementation: z.array(scopePath).max(32).default([]),
  dependsOn: z.array(key).max(24).default([]),
});
export const deliveryStandard = z.strictObject({
  version: z.literal(1), milestones: z.array(item).min(1).max(24),
}).refine(({ milestones }) => {
  const ids = new Set(milestones.map(m => m.id));
  const outputs = new Set(milestones.map(m => m.path.toLowerCase()));
  if (ids.size !== milestones.length || outputs.size !== milestones.length) return false;
  const done = new Set<string>();
  for (const m of milestones) {
    if (!(m.kind === "document" ? documentPath : codePath).test(m.path) ||
        m.path.startsWith(".agents/reviews/") || m.implementation.some(p => !codePath.test(p))) return false;
  }
  for (let i = 0; i < milestones.length; i++)
    for (const m of milestones) if (m.dependsOn.every(id => done.has(id))) done.add(m.id);
  return done.size === milestones.length;
}, "Invalid milestone paths or dependencies.");

export const defaultStandard = deliveryStandard.parse({ version: 1, milestones: [
  { id: "brd", name: "Business requirements", path: "docs/brd.md", role: "Business analyst",
    criteria: ["Identify stakeholders, business outcomes, scope and measurable success criteria."] },
  { id: "prd", name: "Product requirements", path: "docs/prd.md", role: "Product manager", dependsOn: ["brd"],
    criteria: ["Connect each user need to acceptance criteria and identify exclusions."] },
  { id: "hld", name: "High-level design", path: "docs/hld.md", role: "Architect", dependsOn: ["prd"],
    criteria: ["Map product requirements to components, interfaces and failure handling."] },
  { id: "architecture", name: "Architecture", path: "docs/architecture.md", role: "Architect", dependsOn: ["hld"],
    criteria: ["Check system boundaries, constraints and tradeoffs against the implementation."] },
  { id: "features", name: "Feature specs", path: "docs/features.md", role: "Engineer", dependsOn: ["prd", "architecture"],
    criteria: ["Trace features to requirements, implementation paths and observable acceptance checks."] },
  { id: "tests", name: "Automated tests", kind: "tests", path: "tests/acceptance.test.ts", role: "QA", dependsOn: ["features"],
    criteria: ["Exercise expected outcomes, failure paths and regressions for the specified requirements."] },
] });

export type RequirementTrace = { id: string; implementation: string[]; tests: string[] };
export function requirements(text: string) {
  return [...new Set(text.match(/\bREQ-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\b/g) ?? [])];
}

// A literal disagreement is a reason to inspect the sources, never proof of a defect.
export function conflicts(policy: string, implementations: Map<string, string>) {
  const issues = new Set<string>();
  const facts = new Map<string, string>();
  for (const [, name, expected] of policy.matchAll(/\b([A-Za-z_]\w*)\s*[:=]\s*(\d+(?:\.\d+)?)\b/g)) {
    facts.set(name!, expected!);
  }
  for (const [path, body] of implementations) {
    for (const [, name, found] of body.matchAll(/\b([A-Za-z_]\w*)\s*[:=]\s*(\d+(?:\.\d+)?)\b/g)) {
      const expected = facts.get(name!);
      if (expected && Number(found) !== Number(expected)) issues.add(name + " · expected " + expected + ", found " + found + " in " + path);
    }
  }
  return [...issues];
}
