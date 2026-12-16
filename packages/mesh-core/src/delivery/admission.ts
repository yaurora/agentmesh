import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { teamId, type TeamRun } from "../tasks/runs.js";

const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const money = z.int().nonnegative();
const claim = z.strictObject({
  meshTaskId: teamId, runId: z.union([z.uuid(), z.string().regex(/^session:[\w.-]{1,128}:[\w.-]{1,128}$/)]), taskId: teamId, peerId: teamId, projectId: teamId,
  provider: teamId, baseCommit: commit, maxCostMicrosUSD: money.optional(),
});
const limits = z.strictObject({
  capacity: z.int().nonnegative(), runBudgetMicrosUSD: money.optional(), enforcedMaxMicrosUSD: money.optional(),
});
const settlement = z.strictObject({ terminal: z.literal(true), chargedMicrosUSD: money.optional() });
const reservation = z.strictObject({ claim, runBudgetMicrosUSD: money.optional(), settled: settlement.optional() })
  .refine(row => (row.claim.maxCostMicrosUSD === undefined) === (row.runBudgetMicrosUSD === undefined) &&
    (row.settled?.chargedMicrosUSD === undefined ||
      (row.claim.maxCostMicrosUSD !== undefined && row.settled.chargedMicrosUSD <= row.claim.maxCostMicrosUSD)));
type Reservation = z.infer<typeof reservation>;
export type AdmissionRequest = z.infer<typeof claim>;
export type AdmissionLimits = z.infer<typeof limits>;
type Verify<T> = () => T | undefined | Promise<T | undefined>;

function refuse(reason: string): never {
  throw new MeshError("FORBIDDEN", reason, 403);
}

// One book per daemon, shared by every run. Unknown outcomes hold their reservations.
export class AdmissionBook {
  private pending = Promise.resolve();
  private constructor(private readonly path: string, private rows: Reservation[]) {}

  static async open(dir: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "admission.json");
    const raw = await readFile(path, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const rows = z.array(reservation).parse(JSON.parse(raw));
    if (new Set(rows.map(row => row.claim.meshTaskId)).size !== rows.length) refuse("Duplicate admission record.");
    return new AdmissionBook(path, rows);
  }

  freeSlots(peerId: string, capacity: number) {
    const used = this.rows.filter(row => !row.settled && row.claim.peerId === peerId).length;
    return Math.max(0, capacity - used);
  }

  reservations(runId: string) {
    return structuredClone(this.rows.filter(row => row.claim.runId === runId));
  }

  private update(change: () => Promise<Reservation | undefined>) {
    const write = this.pending.then(async () => {
      const row = await change();
      if (!row) return false;
      const next = this.rows.filter(r => r.claim.meshTaskId !== row.claim.meshTaskId).concat(row);
      const temp = this.path + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        await rename(temp, this.path);
        this.rows = next;
      } finally {
        await rm(temp, { force: true });
      }
      return true;
    });
    this.pending = write.then(() => {}, () => {});
    return write;
  }

  /** The trusted host confirms its total managed capacity inside the reservation lock. */
  async reserve(input: AdmissionRequest, verify: Verify<AdmissionLimits>) {
    const request = claim.parse(input);
    return this.update(async () => {
      const prior = this.rows.find(r => r.claim.meshTaskId === request.meshTaskId);
      if (prior) {
        if (!isDeepStrictEqual(prior.claim, request)) refuse("Reservation scope changed.");
        return;
      }
      const check = limits.safeParse(await verify());
      const active = this.rows.filter(row => !row.settled);
      if (!check.success || active.filter(r => r.claim.peerId === request.peerId).length >= check.data.capacity)
        refuse("Worker capacity unavailable or exhausted.");
      if (active.some(r => r.claim.runId === request.runId && r.claim.taskId === request.taskId))
        refuse("This task already has a reserved attempt.");
      const { runBudgetMicrosUSD, enforcedMaxMicrosUSD } = check.data;
      const maximum = request.maxCostMicrosUSD;
      const run = this.rows.filter(r => r.claim.runId === request.runId);
      if (run.some(row => row.runBudgetMicrosUSD !== runBudgetMicrosUSD))
        refuse("The run budget changed. Review the original limits.");
      if (runBudgetMicrosUSD === undefined && maximum === undefined && enforcedMaxMicrosUSD === undefined)
        return { claim: request };
      if (runBudgetMicrosUSD === undefined || maximum === undefined || enforcedMaxMicrosUSD !== maximum)
        refuse("Require a verified run budget and host-enforced charge ceiling.");
      // Subtract before admission. A missing final bill holds the entire ceiling.
      let remaining = runBudgetMicrosUSD;
      for (const row of run) remaining -= row.settled?.chargedMicrosUSD ?? row.claim.maxCostMicrosUSD!;
      if (maximum > remaining) refuse("Insufficient run budget.");
      return { claim: request, runBudgetMicrosUSD };
    });
  }

  settle(meshTaskId: string, verify: Verify<z.infer<typeof settlement>>) {
    return this.update(async () => {
      const row = this.rows.find(r => r.claim.meshTaskId === meshTaskId);
      if (!row) refuse("Unknown reservation.");
      if (row.settled) return;
      const proof = settlement.safeParse(await verify());
      if (!proof.success) refuse("Confirm the attempt has stopped before releasing its reservation.");
      if (proof.data.chargedMicrosUSD !== undefined &&
          (row.claim.maxCostMicrosUSD === undefined || proof.data.chargedMicrosUSD > row.claim.maxCostMicrosUSD))
        refuse("Charge exceeds the approved budget. Reconcile the bill.");
      return { ...row, settled: proof.data };
    });
  }
}

const impact = z.strictObject({
  projectId: teamId, baseCommit: commit, source: z.enum(["manifest", "interface", "analysis"]),
  dependencies: z.array(z.strictObject({ taskId: teamId, requires: teamId })).max(256),
});

/** Accept only host-authorized reports. Gaps need explicit review before approving a plan. */
export function assessImpact(run: TeamRun, evidence: readonly unknown[]) {
  const tasks = new Map(run.tasks.map(task => [task.id, task]));
  const projects = new Map(run.tasks.map(task => [task.projectId, task.baseCommit]));
  const covered = new Set<string>();
  const restricted = new Set<string>();
  const dependencies: { taskId: string; requires: string; source: string }[] = [];
  if (!Array.isArray(evidence) || evidence.length > 512) refuse("Invalid impact reports.");
  for (const raw of evidence) {
    const parsed = impact.safeParse(raw);
    if (!parsed.success) continue;
    const report = parsed.data;
    if (report.baseCommit !== projects.get(report.projectId)) continue;
    covered.add(report.projectId);
    for (const { taskId, requires } of report.dependencies) {
      const task = tasks.get(taskId);
      if (!task || task.projectId !== report.projectId || !tasks.has(requires)) {
        restricted.add(report.projectId);
        continue;
      }
      if (!task.requires.includes(requires)) refuse("Add the verified prerequisite before approving this plan.");
      dependencies.push({ taskId, requires, source: report.source });
    }
  }
  return { gaps: [...projects.keys()].filter(p => !covered.has(p) || restricted.has(p)), dependencies };
}
