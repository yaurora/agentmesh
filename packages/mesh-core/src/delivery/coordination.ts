import { workScope } from "./scope.js";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { assignmentSchema, teamId } from "../tasks/runs.js";

const mapping = z.strictObject({ peerId: teamId, projectId: teamId, repositoryId: teamId });
export const coordinationPolicy = z.strictObject({
  authority: teamId, projects: z.array(mapping).min(1).max(256),
}).refine(v => new Set(v.projects.map(p => p.peerId + ":" + p.projectId)).size === v.projects.length);
export type CoordinationPolicy = z.infer<typeof coordinationPolicy>;

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const workClaim = workScope.extend({
  attempt: teamId, worker: teamId, projectId: teamId, repositoryId: teamId, authority: teamId,
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/), goalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  caller: teamId, session: teamId, base: sha, assignment: assignmentSchema.optional(),
});
export type WorkClaim = z.infer<typeof workClaim>;
const disposition = z.enum(["queue", "split", "consolidate", "release"]);
export const workDecision = z.strictObject({
  attempt: teamId, version: z.uuid(), action: disposition, base: sha.optional(),
});
export type WorkDecision = z.infer<typeof workDecision>;
export const transfer = z.strictObject({
  replacement: teamId, destination: teamId, projectId: teamId, digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const receipt = z.strictObject({
  transfer: transfer.optional(),
  attempt: teamId, version: z.uuid(), state: z.enum(["stopped", "unused", "drift"]), head: sha.optional(),
});
const record = z.strictObject({
  transfer: transfer.optional(), claim: workClaim, version: z.uuid(), created: z.iso.datetime(),
  state: z.enum(["active", "blocked", "stopped", "released", "drift", "unused"]),
  drifted: z.boolean().optional(), decidedBy: teamId.optional(), blockedBy: z.array(teamId), decision: disposition.optional(), base: sha.optional(),
  head: sha.optional(), updated: z.iso.datetime(), priorVersion: z.uuid().optional(),
});
type Entry = z.infer<typeof record>;

function refuse(): never {
  throw new MeshError("FORBIDDEN", "Check work ownership, approved scope and repository mapping.", 403);
}

export function overlaps(a: string, b: string) {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
}

function conflicts(a: WorkClaim, b: WorkClaim) {
  return a.contracts.some(c => b.contracts.includes(c)) ||
    (a.repositoryId === b.repositoryId && (!a.writes.length || !b.writes.length ||
      a.writes.some(x => b.writes.some(y => overlaps(x, y)))));
}

function mapped(policy: CoordinationPolicy, claim: WorkClaim) {
  return claim.authority === policy.authority && policy.projects.some(p =>
    p.peerId === claim.worker && p.projectId === claim.projectId && p.repositoryId === claim.repositoryId);
}

function checkMapping(policy: CoordinationPolicy, worker: string, claim: WorkClaim) {
  if (worker !== claim.worker || !mapped(policy, claim)) refuse();
}

// One authoritative plugin writer serializes all protected scopes in one durable decision.
export class WorkRegistry {
  private pending = Promise.resolve();
  private listeners = new Set<() => void>();

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private constructor(private readonly file: string, private rows: Entry[]) {}

  static async open(directory: string) {
    const file = join(directory, "coordination.json");
    const data = await readFile(file, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const rows = z.array(record).parse(JSON.parse(data));
    if (new Set(rows.map(r => r.claim.attempt)).size !== rows.length) refuse();
    return new WorkRegistry(file, rows);
  }

  private update(change: (next: Entry[]) => Entry) {
    const write = this.pending.then(async () => {
      const next = structuredClone(this.rows);
      const row = change(next);
      if (isDeepStrictEqual(next, this.rows)) return { version: row.version, state: row.state, claim: structuredClone(row.claim) };
      const temp = this.file + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        await rename(temp, this.file);
        this.rows = next;
        for (const listener of this.listeners) listener();
      } finally { await rm(temp, { force: true }); }
      return { version: row.version, state: row.state, claim: structuredClone(row.claim) };
    });
    this.pending = write.then(() => {}, () => {});
    return write;
  }

  similarGoal(policy: CoordinationPolicy, worker: string | undefined, project: string, digest: string) {
    const clone = policy.projects.find(p => p.peerId === worker && p.projectId === project);
    return !!clone && this.rows.some(row => ["active", "drift"].includes(row.state) &&
      mapped(policy, row.claim) && row.claim.repositoryId === clone.repositoryId && row.claim.goalDigest === digest);
  }

  list(policy: CoordinationPolicy) {
    const visible = this.rows.filter(row => mapped(policy, row.claim));
    const ids = new Set(visible.map(row => row.claim.attempt));
    return visible.map(({ claim, version, state, updated, blockedBy, decision, head, base, decidedBy, drifted }) => {
      const { requestDigest, goalDigest, ...scope } = claim;
      const related = visible.filter(other => other.claim.attempt !== claim.attempt &&
        other.claim.repositoryId === claim.repositoryId && other.claim.goalDigest === goalDigest &&
        ["active", "drift"].includes(other.state)).map(other => other.claim.attempt);
      return { ...structuredClone(scope), version, state, updated, decision, head, decidedBy, drifted, acceptedBase: base, related,
        blockedBy: blockedBy.filter(id => ids.has(id)) };
    });
  }

  async replace(policy: CoordinationPolicy, worker: string, input: unknown) {
    const request = transfer.extend({ prior: teamId, caller: teamId, base: sha, assignment: assignmentSchema }).parse(input);
    const { prior, caller, base, assignment, ...target } = request;
    return this.update(rows => {
      const old = rows.find(r => r.claim.attempt === prior);
      if (!old || old.drifted || old.state !== "stopped" || !mapped(policy, old.claim) || old.claim.caller !== caller ||
          !isDeepStrictEqual(old.transfer, target) || !isDeepStrictEqual(old.claim.assignment, assignment) ||
          rows.some(r => r.claim.attempt === target.replacement)) refuse();
      const claim = workClaim.parse({ ...old.claim, attempt: target.replacement, worker: target.destination,
        projectId: target.projectId, base });
      checkMapping(policy, worker, claim);
      const now = new Date().toISOString();
      old.state = "released";
      old.base = base;
      old.version = randomUUID();
      old.updated = now;
      const next = record.parse({ claim, version: randomUUID(), created: now, updated: now,
        state: "active", blockedBy: [] });
      rows.push(next);
      return next;
    });
  }

  async reserve(policy: CoordinationPolicy, worker: string, input: unknown) {
    const claim = workClaim.parse(input);
    checkMapping(policy, worker, claim);
    return this.update(rows => {
      const existing = rows.find(r => r.claim.attempt === claim.attempt);
      if (existing) {
        if (!isDeepStrictEqual(existing.claim, claim)) refuse();
        return existing;
      }
      // Edges can only point at already accepted outputs. A waiting proposal never owns resources.
      const prerequisites = new Set<string>();
      for (const version of claim.workReceipts) {
        const prior = rows.find(r => r.version === version);
        if (!prior || !mapped(policy, prior.claim)) refuse();
        if (prior.state === "released" && prior.decision === "release") {
          if (prior.claim.repositoryId === claim.repositoryId && prior.base !== claim.base) refuse();
          continue;
        }
        if (prior.state !== "blocked" || !prior.decision || prior.claim.caller !== claim.caller ||
            prior.claim.session !== claim.session || prior.claim.repositoryId !== claim.repositoryId ||
            rows.some(r => r.claim.workReceipts.includes(version) && !["blocked", "unused"].includes(r.state))) refuse();
        if (prior.decision === "queue") for (const id of prior.blockedBy) {
          const producer = rows.find(r => r.claim.attempt === id);
          if (!producer || producer.state !== "released" || producer.decision !== "release" ||
              !claim.workReceipts.includes(producer.version)) prerequisites.add(id);
        }
        if (prior.decision === "consolidate") refuse();
      }
      const matches = rows.filter(r => conflicts(r.claim, claim) ||
        (r.drifted && r.claim.repositoryId === claim.repositoryId));
      const blockedBy = matches.filter(r => ["active","drift","stopped"].includes(r.state))
        .map(r => r.claim.attempt);
      const prior = matches.findLast(r => r.state === "released" && r.claim.repositoryId === claim.repositoryId);
      if (prior && prior.base !== claim.base) blockedBy.push(prior.claim.attempt);
      for (const resource of claim.contracts) {
        const producer = matches.findLast(r => r.state === "released" && r.decision === "release" &&
          r.claim.contracts.includes(resource));
        if (producer && producer.claim.repositoryId !== claim.repositoryId &&
            !claim.workReceipts.includes(producer.version)) prerequisites.add(producer.claim.attempt);
      }
      for (const id of prerequisites) if (!blockedBy.includes(id)) blockedBy.push(id);
      const now = new Date().toISOString();
      const row = record.parse({ claim, version: randomUUID(), created: now, updated: now,
        state: blockedBy.length ? "blocked" : "active", blockedBy });
      rows.push(row);
      return row;
    });
  }

  report(policy: CoordinationPolicy, worker: string, input: unknown) {
    const evidence = receipt.parse(input);
    return this.update(rows => {
      const row = rows.find(r => r.claim.attempt === evidence.attempt);
      if (!row) refuse();
      checkMapping(policy, worker, row.claim);
      if (evidence.transfer && evidence.state !== "stopped") refuse();
      if (row.priorVersion === evidence.version && row.state === evidence.state) {
        if (!evidence.transfer || isDeepStrictEqual(row.transfer, evidence.transfer)) return row;
        if (row.transfer) refuse();
      } else if (row.version !== evidence.version || !["active","drift"].includes(row.state)) refuse();
      row.transfer = evidence.transfer;
      if (evidence.state === "drift") row.drifted = true;
      if (evidence.transfer && row.drifted) refuse();
      row.state = evidence.state;
      row.head = evidence.head;
      row.updated = new Date().toISOString();
      if (row.state !== "drift") {
        row.priorVersion = evidence.version;
        row.version = randomUUID();
      }
      return row;
    });
  }

  decide(policy: CoordinationPolicy, input: WorkDecision) {
    const decision = workDecision.parse(input);
    return this.update(rows => {
      const row = rows.find(r => r.claim.attempt === decision.attempt);
      if (!row || !mapped(policy, row.claim) || row.version !== decision.version) refuse();
      if (decision.action === "release") {
        if (row.state !== "stopped" || row.transfer || !decision.base) refuse();
        row.state = "released";
        row.base = decision.base;
      } else if (row.state !== "blocked" || row.decision || decision.base) refuse();
      row.decidedBy = policy.authority;
      row.decision = decision.action;
      row.updated = new Date().toISOString();
      row.version = randomUUID();
      return row;
    });
  }
}

export async function reserveWork(policy: CoordinationPolicy, registry: WorkRegistry, client: AgentMeshClient,
    worker: string, claim: WorkClaim) {
  checkMapping(policy, worker, claim);
  const result = worker === policy.authority ? await registry.reserve(policy, worker, claim)
    : await client.callMcp(policy.authority, "paseo", "mesh_reserve_work", { claim });
  if (!isDeepStrictEqual(workClaim.parse(result.claim), claim)) refuse();
  if (result.state === "blocked") throw new MeshError("WORK_CONFLICT", "Review work ownership with the coordinator.");
  if (result.state !== "active") refuse();
  return z.uuid().parse(result.version);
}

export async function reportWork(policy: CoordinationPolicy, registry: WorkRegistry, client: AgentMeshClient,
    claim: WorkClaim, evidence: z.infer<typeof receipt>) {
  const worker = claim.worker;
  checkMapping(policy, worker, claim);
  const result = worker === policy.authority ? await registry.report(policy, worker, evidence)
    : await client.callMcp(policy.authority, "paseo", "mesh_report_work", { evidence });
  if (result.state !== evidence.state || !isDeepStrictEqual(workClaim.parse(result.claim), claim)) refuse();
  z.uuid().parse(result.version);
}
