import { briefNotes } from "./brief.js";
import { workScope } from "../delivery/scope.js";
import { createHash, randomUUID } from "node:crypto";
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
  exchanges: z.array(z.strictObject({ direction: z.enum(["to-lead","to-worker"]), at: z.iso.datetime() })).max(2).optional(),
  asOf: z.iso.datetime(), provider: teamId.optional(),
});
export type Relayed = z.output<typeof relayedSchema>;
export type Assignment = z.output<typeof assignmentSchema>;
export type Progress = z.output<typeof progressSchema>;
const member = z.strictObject({
  id: teamId, rosterId: teamId.optional(), role: label, peerId: teamId, provider: teamId.optional(), service: teamId.optional(),
});
const job = z.strictObject({
  id: teamId, memberId: teamId, title: label, projectId: teamId, parentId: teamId.optional(),
  baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  criteria: z.array(label).max(32).optional(),
  requiredOS: teamId.optional(),
  workReceipts: workScope.shape.workReceipts.optional(),
  writes: workScope.shape.writes.optional(),
  contracts: workScope.shape.contracts.optional(),
  requires: z.array(teamId).max(64).default([]),
});

export const teamPlan = z.strictObject({
  team: z.strictObject({ id: teamId, name: label, leadMemberId: teamId, revision: z.string().min(1).max(128) }).optional(),
  schedule: z.strictObject({
    proposal: z.literal(true).optional(),
    source: label, digest: z.string().regex(/^[a-f0-9]{64}$/), maxParallel: z.int().min(1).max(16),
    requirements: z.array(z.strictObject({ id: teamId, text: label, criteria: z.array(label).min(1).max(32) })).min(1).max(64),
  }).optional(),
  title: label, members: z.array(member).min(1).max(64), tasks: z.array(job).max(128),
});
export type TeamPlan = z.output<typeof teamPlan>;
const integration = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/), head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
});
export const runSchema = teamPlan.extend({
  // Only persisted runs may carry this retired marker. Never dispatch them as ordinary work.
  schedule: teamPlan.shape.schedule.unwrap().extend({
    delivery: z.strictObject({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), teamId, leadMemberId: teamId.optional(),
      revision: z.string().min(1).max(128) }).optional(),
  }).optional(),
  integrated: z.array(integration).max(128).optional(),
  leadHistory: z.array(z.strictObject({
    previous: teamId, next: teamId, changedAt: z.iso.datetime(),
  })).optional(),
  placementHistory: z.array(z.strictObject({
    taskId: teamId, from: teamId, to: teamId, provider: teamId, revision: z.int().positive(),
  })).optional(),
  cancelRequested: z.boolean().optional(),
  approvalDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  approval: z.enum(["pending", "approved", "paused"]).optional(), expiresAt: z.int().optional(),
  id: z.uuid(), lead: teamId, owner: teamId, workspaceId: teamId.nullable(), revision: z.int().positive(),
});
export type TeamRun = z.output<typeof runSchema>;

// Retain the assigning session for audit without treating a former lead as active.
export function assignedByLead(run: TeamRun, caller: string | undefined) {
  return run.lead === caller || !!run.leadHistory?.some(change => change.previous === caller);
}

export function validate(run: TeamRun) {
  const members = new Set(run.members.map(item => item.id));
  const tasks = new Map(run.tasks.map(item => [item.id, item]));
  const bad = () => { throw new MeshError("INVALID_RESPONSE", "Check team members, unique IDs and task dependencies."); };
  const history = run.leadHistory ?? [];
  if (history.some((change, index) => change.next !== (history[index + 1]?.previous ?? run.lead)) ||
      new Set([run.lead, ...history.map(change => change.previous)]).size !== history.length + 1) bad();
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

function firstAttemptDigest(run: TeamRun, operator: string) {
  return createHash("sha256").update(JSON.stringify([
    "first-attempt", operator, run.owner, run.id, run.lead, run.workspaceId, run.revision,
    run.expiresAt, run.title, run.schedule, run.tasks, run.members,
  ])).digest("hex");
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

  create(owner: string, lead: string, workspaceId: string | null, plan: TeamPlan, id: string = randomUUID()) {
    const run = runSchema.parse({ ...teamPlan.parse(plan), ...(plan.schedule ? { approval: "pending" } : {}), id, revision: 1, lead, owner, workspaceId });
    return this.commit(() => {
      if (this.runs.some(item => item.id === id)) throw new MeshError("FORBIDDEN", "This plan has already been saved.");
      return run;
    });
  }

  reviseProposal(owner: string, id: string, revision: number, lead: string, workspaceId: string | null, plan: TeamPlan) {
    return this.commit(() => {
      const current = this.runs.find(r => r.owner === owner && r.id === id);
      if (!current?.schedule?.proposal || current.approval !== "pending" || current.revision !== revision ||
          current.lead !== lead || current.workspaceId !== workspaceId || current.title !== plan.title ||
          !plan.schedule?.proposal || current.tasks.length !== plan.tasks.length ||
          current.tasks.some(t => !plan.tasks.some(next => next.id === t.id && next.projectId === t.projectId &&
            next.baseCommit === t.baseCommit && next.requiredOS === t.requiredOS)))
        throw new MeshError("FORBIDDEN", "Review the current pending proposal.");
      return runSchema.parse({ ...current, ...teamPlan.parse(plan), revision: revision + 1 });
    });
  }

  recordIntegration(owner: string, id: string, revision: number, digest: string, head: string) {
    return this.commit(() => {
      const run = this.runs.find(r => r.id === id && r.owner === owner && r.revision === revision);
      if (!run || run.approval !== "approved" || run.cancelRequested || run.integrated?.some(i => i.digest === digest))
        throw new MeshError("FORBIDDEN", "Review the current plan and inputs.");
      return runSchema.parse({ ...run, integrated: [...(run.integrated ?? []), { digest, head }] });
    });
  }

  approved(owner: string, id: string, revision: number, operator: string) {
    const run = this.runs.find(r => r.owner === owner && r.id === id);
    return !!run?.schedule && run.revision === revision && run.approval === "approved" &&
      (run.expiresAt ?? 0) > Date.now() && run.approvalDigest === firstAttemptDigest(run, operator);
  }

  move(owner: string, id: string, revision: number, operator: string, taskId: string, peerId: string, provider: string) {
    return this.commit(() => {
      const current = this.runs.find(r => r.owner === owner && r.id === id);
      const task = current?.tasks.find(t => t.id === taskId);
      const member = current?.members.find(m => m.id === task?.memberId);
      if (!current?.schedule?.proposal || !member || !this.approved(owner, id, revision, operator) ||
          current.tasks.filter(t => t.memberId === member.id).length !== 1)
        throw new MeshError("FORBIDDEN", "Review current assignment and limits.");
      const next = runSchema.parse({ ...current, revision: revision + 1,
        members: current.members.map(m => m === member ? { ...member, peerId, provider } : m),
        placementHistory: [...(current.placementHistory ?? []), {
          taskId, from: member.peerId, to: peerId, provider, revision: revision + 1,
        }],
      });
      next.approvalDigest = firstAttemptDigest(next, operator);
      return next;
    });
  }

  review(owner: string, id: string, revision: number, decision: "approve" | "pause" | "cancel", operator: string) {
    return this.commit(() => {
      const run = this.runs.find(r => r.owner === owner && r.id === id);
      if (!run?.schedule || run.revision !== revision || (run.cancelRequested && decision !== "cancel"))
        throw new MeshError("FORBIDDEN", "Plan changed. Review the latest assignment and limits.");
      const next = runSchema.parse({ ...run, revision: revision + 1,
        approval: decision === "approve" ? "approved" : "paused",
        expiresAt: decision === "approve" ? Date.now() + 3600_000 : 0 });
      if (decision === "cancel") next.cancelRequested = true;
      if (decision === "approve") next.approvalDigest = firstAttemptDigest(next, operator);
      else delete next.approvalDigest;
      return next;
    });
  }

  replaceLead(owner: string, id: string, revision: number, previous: string, next: string) {
    return this.commit(() => {
      const run = this.runs.find(r => r.owner === owner && r.id === id);
      if (!run || run.cancelRequested || run.revision !== revision || run.lead !== previous || assignedByLead(run, next))
        throw new MeshError("FORBIDDEN", "Lead changed. Review the current team.");
      const transition = { previous, next, changedAt: new Date().toISOString() };
      const updated = runSchema.parse({ ...run, revision: revision + 1, lead: next, leadHistory: [...(run.leadHistory ?? []), transition] });
      if (updated.approval === "approved") {
        updated.approval = "paused";
        delete updated.approvalDigest;
        delete updated.expiresAt;
      }
      return updated;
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
