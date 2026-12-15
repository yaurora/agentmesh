import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MeshError } from "../client/errors.js";

const id = z.string().regex(/^[\w.-]{1,128}$/);
const time = z.int().nonnegative();
const currency = z.string().regex(/^[A-Z]{3}$/);
const interval = z.strictObject({ start: time, end: time }).refine(i => i.end >= i.start);
const task = z.strictObject({
  id, completedAt: time.optional(), waits: z.array(interval).optional(),
  recovery: z.enum(["completed", "failed", "pending", "blocked", "reconnected"]).optional(),
  interventions: z.array(id).optional(), approvals: z.array(id).optional(), denials: z.array(id).optional(),
});
const unique = (rows: { id: string }[]) => rows.length === new Set(rows.map(item => item.id)).size;
const session = z.strictObject({ source: id, sessionId: id, attemptId: id });
const comparison = z.strictObject({ taskType: id, environment: id, policyDigest: z.string().regex(/^[a-f0-9]{64}$/) });
const placement = comparison.extend({ minimum: z.int().positive(), eligible: z.array(id) });
const receipt = z.strictObject({
  id, source: id, sequence: time, sessionId: id.optional(), attemptId: id.optional(),
  basis: z.enum(["billed", "estimated", "unknown"]), currency,
  amount: z.number().nonnegative().optional(), provider: id.optional(), requestedModel: id.optional(),
  servedModel: id.optional(), tokens: z.int().nonnegative().optional(), priceVersion: id.optional(),
});
const change = z.strictObject({
  projectId: id, changeId: id, sequence: z.int().nonnegative(), observedAt: time,
  issueAt: time.optional(), approvedAt: time.optional(), reviewedAt: time.optional(), integratedAt: time.optional(),
  closedAt: time.optional(), accepted: z.boolean().optional(), rework: z.boolean().optional(),
  firstAssessment: z.strictObject({ at: time, passed: z.boolean(), repaired: z.boolean() }).optional(),
  releasedAt: time.optional(), defects: z.array(z.strictObject({ id, at: time, confirmed: z.boolean() })).optional(),
  requirements: z.array(z.strictObject({ id, verified: z.boolean() })).refine(unique).optional(),
  tasks: z.array(task).refine(unique).optional(),
  sessions: z.array(session).optional(), usage: z.array(receipt).optional(), billingComplete: z.boolean().optional(),
  placement: comparison.extend({ workerId: id }).optional(),
});
const query = z.strictObject({ projectId: id, from: time, to: time, windowMs: z.int().positive(), currency })
  .refine(range => range.from < range.to);

export type ChangeOutcome = z.infer<typeof change>;
export type OutcomeQuery = z.infer<typeof query>;

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const count = values.length;
  return count ? (values[Math.floor((count - 1) / 2)]! + values[Math.floor(count / 2)]!) / 2 : null;
}

/** Only the scheduler supplies policy-filtered workers. This result cannot authorize dispatch. */
export function recommendPlacement(changes: ChangeOutcome[], range: OutcomeQuery, input: z.infer<typeof placement>) {
  const options = placement.parse(input);
  const { projectId, from, to } = query.parse(range);
  const history = latest(changes, projectId).filter(c => c.closedAt !== undefined && c.closedAt >= from && c.closedAt < to);
  const choices = [...new Set(options.eligible)].map(workerId => {
    const records = history.filter(c => c.placement?.workerId === workerId);
    const sample = records.filter(({ placement: p }) => p?.taskType === options.taskType &&
      p.environment === options.environment && p.policyDigest === options.policyDigest);
    const { metrics, spend } = measureOutcomes(sample, range);
    const value = (key: string) => metrics.find(m => m.id === key)!;
    const wait = value("wait");
    const comparable = sample.length >= options.minimum && spend.receipts.every(r => r.provider && r.servedModel) &&
      ["acceptance", "rework", "wait", "cost"].every(key => {
        const result = value(key);
        return result.value !== null && !result.missing && result.changeIds.length === sample.length;
      });
    return { workerId, count: sample.length, excluded: records.length - sample.length, comparable,
      acceptance: value("acceptance").value, cost: value("cost").value, rework: value("rework").value,
      meanWaitMs: wait.value === null ? null : wait.value / wait.denominator };
  });
  if (!choices.length || choices.some(c => !c.comparable)) {
    return { recommended: null, reason: "Insufficient comparable evidence.", choices };
  }
  choices.sort((a, b) => b.acceptance! - a.acceptance! || a.rework! - b.rework! ||
    a.cost! - b.cost! || a.meanWaitMs! - b.meanWaitMs! || a.workerId.localeCompare(b.workerId));
  return { recommended: choices[0]!.workerId,
    reason: "First-pass acceptance, then lower rework, cost and mean wait. Plan approval required.", choices };
}

function duration(intervals: z.infer<typeof interval>[]) {
  let end = 0, total = 0;
  for (const item of intervals.sort((a, b) => a.start - b.start)) {
    total += Math.max(0, item.end - Math.max(end, item.start));
    end = Math.max(end, item.end);
  }
  return total;
}

// Each snapshot is the owning host's verified projection of a change. Never consume agent reports here.
function latest(changes: ChangeOutcome[], projectId: string) {
  const byId = new Map<string, ChangeOutcome>();
  for (const input of changes) {
    if (input.projectId !== projectId) continue;
    const row = change.parse(input);
    const current = byId.get(row.changeId);
    if (!current || row.sequence > current.sequence) byId.set(row.changeId, row);
    else if (current.sequence === row.sequence && !isDeepStrictEqual(current, row))
      throw new MeshError("INVALID_RESPONSE", "Conflicting change evidence. Refresh the project history.");
  }
  return [...byId.values()];
}

interface Measure {
  id: string;
  name: string;
  unit: string;
  event: string;
  value: number | null;
  numerator: number | null;
  denominator: number;
  missing: number;
  changeIds: string[];
}

function account(rows: ChangeOutcome[], currency: string) {
  const owners = new Map<string, { changeId: string; attemptId: string } | null>();
  const ledger = new Map<string, z.infer<typeof receipt>>();
  const covered = new Set<string>(), missing = new Set<string>();
  let unallocated = 0, estimated = 0, billed = 0, unknown = 0;
  for (const row of rows) {
    if (!row.billingComplete || row.accepted === undefined || !row.sessions?.length) missing.add(row.changeId);
    for (const record of row.sessions ?? []) {
      const key = record.source + ":" + record.sessionId;
      const prior = owners.get(key);
      if (prior === undefined) owners.set(key, { changeId: row.changeId, attemptId: record.attemptId });
      else if (prior?.changeId !== row.changeId || prior.attemptId !== record.attemptId) owners.set(key, null);
    }
    for (const charge of row.usage ?? []) {
      const key = charge.source + ":" + charge.id;
      const prior = ledger.get(key);
      if (!prior || charge.sequence > prior.sequence) ledger.set(key, charge);
      else if (prior.sequence === charge.sequence && !isDeepStrictEqual(prior, charge))
        throw new MeshError("INVALID_RESPONSE", "Usage receipts disagree. Check the billing source.");
    }
  }
  const receipts = [];
  for (const charge of ledger.values()) {
    const key = charge.source + ":" + charge.sessionId;
    const owner = charge.sessionId && owners.get(key);
    if (!owner || owner.attemptId !== charge.attemptId) {
      if (charge.currency === currency && charge.amount !== undefined) unallocated += charge.amount;
      else unknown++;
      continue;
    }
    if (charge.currency !== currency || charge.basis === "unknown" || charge.amount === undefined) {
      missing.add(owner.changeId);
      unknown++;
      continue;
    }
    receipts.push({ ...charge, changeId: owner.changeId });
    if (charge.basis === "estimated") {
      missing.add(owner.changeId);
      estimated += charge.amount;
    } else {
      covered.add(key);
      billed += charge.amount;
    }
  }
  for (const row of rows) {
    if (row.sessions?.some(s => !covered.has(s.source + ":" + s.sessionId))) missing.add(row.changeId);
  }
  return { billed, estimated, unallocated, unknown, receipts, missing: missing.size };
}

export function measureOutcomes(input: ChangeOutcome[], range: OutcomeQuery) {
  const { projectId, from, to, windowMs, currency } = query.parse(range);
  const rows = latest(input, projectId);
  const within = (at?: number): at is number => at !== undefined && at >= from && at < to;
  const metrics: Measure[] = [];
  function add(id: string, name: string, unit: string, event: string, population: ChangeOutcome[],
      numerator: number | null, denominator: number, missing: number,
      value = numerator !== null && denominator ? numerator / denominator : null) {
    metrics.push({ id, name, unit, event, numerator, denominator, missing, value,
      changeIds: [...new Set(population.map(row => row.changeId))] });
  }

  const reviewed = rows.filter(c => within(c.reviewedAt));
  const elapsed = (key: "issueAt" | "approvedAt") => reviewed.flatMap(c =>
    c[key] !== undefined && c.reviewedAt! >= c[key] && (key === "issueAt" || c.issueAt === undefined)
      ? [c.reviewedAt! - c[key]] : []);
  const issueTimes = elapsed("issueAt");
  const openReviews = rows.filter(c => c.reviewedAt === undefined && within(c.issueAt ?? c.approvedAt)).length;
  add("review", "Issue to reviewed PR", "ms median", "reviewed", reviewed.filter(c => c.issueAt !== undefined),
    null, issueTimes.length, openReviews + reviewed.length - issueTimes.length, median(issueTimes));

  const history = rows.filter(c => within(c.observedAt));
  const tasks = rows.flatMap(row => (row.tasks ?? []).map(t => ({ row, t })));
  const waits = tasks.filter(({ row, t }) => within(row.observedAt) && t.waits);
  const waiting = waits.reduce((sum, { t }) => sum + duration(t.waits!), 0);
  add("wait", "Dependency wait", "task ms", "observed", waits.map(item => item.row), waiting, waits.length,
    history.filter(c => !c.tasks).length + tasks.filter(({ row, t }) => within(row.observedAt) && !t.waits).length,
    waits.length ? waiting : null);

  const assessed = rows.filter(c => within(c.firstAssessment?.at));
  add("acceptance", "First-pass acceptance", "ratio", "first assessment", assessed,
    assessed.filter(c => c.firstAssessment!.passed && !c.firstAssessment!.repaired).length, assessed.length,
    history.filter(c => !c.firstAssessment).length);

  const deployed = rows.filter(c => within(c.releasedAt));
  const observed = deployed.filter(c => c.defects && c.releasedAt! + windowMs <= c.observedAt);
  const reports = observed.flatMap(c => c.defects!.filter(d => d.at >= c.releasedAt! && d.at < c.releasedAt! + windowMs));
  const defects = new Set(reports.filter(d => d.confirmed).map(d => d.id));
  add("defects", "Escaped defects", "defects/release", "released", observed, defects.size,
    observed.length, deployed.length - observed.length);

  const completed = tasks.filter(({ t }) => within(t.completedAt));
  const corrections = completed.filter(({ t }) => t.interventions);
  add("interventions", "Human interventions", "actions/task", "task completed", corrections.map(c => c.row),
    corrections.reduce((n, { t }) => n + new Set(t.interventions).size, 0), corrections.length,
    completed.length - corrections.length);

  const interrupted = tasks.filter(({ row, t }) => within(row.observedAt) && t.recovery);
  const settled = interrupted.filter(({ t }) => t.recovery === "completed" || t.recovery === "failed");
  const reconnects = interrupted.filter(({ t }) => t.recovery === "reconnected").length;
  add("recovery", "Recovery success", "ratio", "observed", settled.map(item => item.row),
    settled.filter(({ t }) => t.recovery === "completed" && t.completedAt !== undefined).length,
    settled.length, interrupted.length - settled.length - reconnects);

  const closed = rows.filter(c => within(c.closedAt));
  const spend = account(closed, currency);
  add("cost", "Cost per accepted change", currency, "closed", closed,
    spend.missing || !closed.length ? null : spend.billed, closed.filter(c => c.accepted).length, spend.missing);
  const integrated = rows.filter(c => within(c.integratedAt));
  const evaluated = integrated.filter(c => c.rework !== undefined);
  add("rework", "Rework", "ratio", "integrated", evaluated, evaluated.filter(c => c.rework).length,
    evaluated.length, integrated.length - evaluated.length);
  const plans = history.filter(c => c.requirements?.length);
  const items = plans.flatMap(c => c.requirements!);
  add("coverage", "Requirements with evidence", "ratio", "observed", plans, items.filter(r => r.verified).length,
    items.length, history.length - plans.length);
  return {
    query: { projectId, from, to, windowMs, currency, timezone: "UTC" }, metrics, spend,
    lastObservation: rows.reduce<number | null>((latest, row) => Math.max(latest ?? 0, row.observedAt), null),
    openReviews, approvalToReviewMs: median(elapsed("approvedAt")),
    elapsedWaitMs: waits.length ? duration(waits.flatMap(({ t }) => t.waits!)) : null,
    approvals: completed.reduce((sum, { t }) => sum + new Set(t.approvals).size, 0),
    denials: completed.reduce((sum, { t }) => sum + new Set(t.denials).size, 0),
    reconnects, blockedRecoveries: interrupted.filter(({ t }) => t.recovery === "blocked").length,
    investigations: new Set(reports.filter(d => !d.confirmed && !defects.has(d.id)).map(d => d.id)).size,
  };
}
