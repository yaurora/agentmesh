import { briefNotes } from "./brief.js";
import { workScope } from "../delivery/scope.js";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";

export const teamId = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const label = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f]+$/);
export const assignmentSchema = z.strictObject({
  runId: z.uuid(), taskId: teamId, revision: z.int().positive(),
});
export const progressSchema = z.strictObject({
  brief: briefNotes.optional(), handoff: z.boolean().optional(),
  phase: label, shareWith: teamId.optional(),
  milestones: z.array(z.strictObject({ id: teamId, done: z.boolean() })).max(32)
    .refine(items => new Set(items.map(item => item.id)).size === items.length),
});
export const relayedSchema = z.strictObject({
  peerId: teamId, role: label, phase: label, seq: z.int().positive(), state: teamId,
  asOf: z.iso.datetime(), provider: teamId.optional(),
});
export type Relayed = z.output<typeof relayedSchema>;
export type Assignment = z.output<typeof assignmentSchema>;
export type Progress = z.output<typeof progressSchema>;
const member = z.strictObject({
  id: teamId, role: label, peerId: teamId, provider: teamId.optional(), service: teamId.optional(),
});
const job = z.strictObject({
  id: teamId, memberId: teamId, title: label, projectId: teamId, parentId: teamId.optional(),
  baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  criteria: z.array(label).max(32).optional(),
  workReceipts: workScope.shape.workReceipts.optional(),
  writes: workScope.shape.writes.optional(),
  contracts: workScope.shape.contracts.optional(),
  requires: z.array(teamId).max(64).default([]),
});

export const teamPlan = z.strictObject({
  schedule: z.strictObject({
    source: label, digest: z.string().regex(/^[a-f0-9]{64}$/), maxParallel: z.int().min(1).max(16),
    requirements: z.array(z.strictObject({ id: teamId, text: label, criteria: z.array(label).min(1).max(32) })).min(1).max(64),
  }).optional(),
  title: label, members: z.array(member).min(1).max(64), tasks: z.array(job).max(128),
});
export type TeamPlan = z.output<typeof teamPlan>;
const runSchema = teamPlan.extend({
  approval: z.enum(["pending", "approved", "paused"]).optional(), expiresAt: z.int().optional(),
  id: z.uuid(), lead: teamId, owner: teamId, workspaceId: teamId.nullable(), revision: z.int().positive(),
});
export type TeamRun = z.output<typeof runSchema>;

function validate(run: TeamRun) {
  const members = new Set(run.members.map(item => item.id));
  const tasks = new Map(run.tasks.map(item => [item.id, item]));
  const bad = () => { throw new MeshError("INVALID_RESPONSE", "Check team members, unique IDs and task dependencies."); };
  if (members.size !== run.members.length || tasks.size !== run.tasks.length) bad();
  for (const edges of [(t: TeamPlan["tasks"][number]) => t.requires,
                       (t: TeamPlan["tasks"][number]) => t.parentId ? [t.parentId] : []]) {
    const done = new Set<string>(), path = new Set<string>();
    function visit(id: string) {
      if (done.has(id)) return;
      const task = tasks.get(id);
      if (!task || path.has(id) || !members.has(task.memberId)) return bad();
      path.add(id);
      for (const next of edges(task)) visit(next);
      path.delete(id);
      done.add(id);
    }
    for (const id of tasks.keys()) visit(id);
  }
  if (!run.schedule) return;
  const requirements = run.schedule.requirements;
  const criteria = new Set(requirements.flatMap(r => r.criteria));
  if (new Set(requirements.map(r => r.id)).size !== requirements.length ||
      [...criteria].some(c => !run.tasks.some(t => t.criteria?.includes(c)))) bad();
  function depends(task: TeamRun["tasks"][number], id: string, seen = new Set<string>()): boolean {
    if (seen.has(task.id)) return false;
    seen.add(task.id);
    return task.requires.some(key => key === id || depends(tasks.get(key)!, id, seen));
  }
  for (const [index, task] of run.tasks.entries()) {
    if (!task.baseCommit || !task.criteria?.length || task.criteria.some(c => !criteria.has(c)) ||
        !run.members.find(m => m.id === task.memberId)?.provider) bad();
    for (const other of run.tasks.slice(0, index)) {
      const same = task.projectId === other.projectId;
      if (same && task.baseCommit !== other.baseCommit) bad();
      const conflict = task.contracts?.some(c => other.contracts?.includes(c)) ||
        (same && (!task.writes?.length || !other.writes?.length || task.writes.some(a =>
          other.writes!.some(b => a === b || a.startsWith(b + "/") || b.startsWith(a + "/")))));
      if (conflict && !depends(task, other.id) && !depends(other, task.id))
        throw new MeshError("FORBIDDEN", "Order overlapping changes with a prerequisite or assign one owner.");
    }
  }
}

// Serialize plans independently of task callbacks. An uncommitted plan cannot dispatch work.
export class RunBook {
  private runs: TeamRun[] = [];
  private pending = Promise.resolve();
  private listeners = new Set<() => void>();
  private constructor(private readonly path: string) {}

  static async open(dir: string) {
    const book = new RunBook(join(dir, "runs.json"));
    const data = await readFile(book.path, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    book.runs = z.array(runSchema).parse(JSON.parse(data));
    book.runs.forEach(validate);
    return book;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(owner: string) { return structuredClone(this.runs.filter(run => run.owner === owner)); }

  create(owner: string, lead: string, workspaceId: string | null, plan: TeamPlan) {
    const run = runSchema.parse({ ...teamPlan.parse(plan), ...(plan.schedule ? { approval: "pending" } : {}), id: randomUUID(), revision: 1, lead, owner, workspaceId });
    return this.commit(() => run);
  }

  review(owner: string, id: string, revision: number, decision: "approve" | "pause") {
    return this.commit(() => {
      const run = this.runs.find(r => r.owner === owner && r.id === id);
      if (!run?.schedule || run.revision !== revision)
        throw new MeshError("FORBIDDEN", "Plan changed. Review the latest assignment and limits.");
      return runSchema.parse({ ...run, revision: revision + 1,
        approval: decision === "approve" ? "approved" : "paused",
        expiresAt: decision === "approve" ? Date.now() + 3600_000 : 0 });
    });
  }

  private commit(change: () => TeamRun) {
    const write = this.pending.then(async () => {
      const run = change();
      validate(run);
      const next = [...this.runs.filter(r => r.id !== run.id), run];
      const tmp = this.path + "." + randomUUID();
      try {
        await writeFile(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
        await rename(tmp, this.path);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
      this.runs = next;
      for (const listener of this.listeners) listener();
      return structuredClone(run);
    });
    this.pending = write.then(() => {}, () => {});
    return write;
  }
}
